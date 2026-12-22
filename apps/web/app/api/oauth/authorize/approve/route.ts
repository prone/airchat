/**
 * Consent approval — issues the authorization code.
 *
 * Separated from the authorize endpoint so granting is a POST: a GET that
 * grants access can be triggered by any page that makes the browser navigate,
 * so consent has to be an action the user takes deliberately.
 *
 * Being a POST is not by itself the CSRF defence — a POST is forgeable too.
 * Three things protect this endpoint, and it is worth naming them because two
 * are easy to remove by accident:
 *
 *   1. An explicit Origin check (below).
 *   2. `@supabase/ssr` sets its session cookie SameSite=Lax, so a cross-site
 *      POST carries no session and getUser() returns null. A library default,
 *      not a decision made here.
 *   3. Admin-only: the consenting user must be in admin_users.
 */

import { NextRequest, NextResponse } from 'next/server';
import { createSupabaseServer } from '@/lib/supabase-server';
import { getSupabaseClient, isDashboardAdmin } from '@/lib/api-v2-auth';
import { CONNECTOR_AGENT_SUFFIX } from '@airchat/shared';
import {
  randomToken,
  sha256,
  oauthError,
  oauthUnavailable,
  connectorAgentNameFor,
  AUTHORIZATION_CODE_TTL_MS,
} from '@/lib/oauth-server';
import { validateAuthorizeRequest } from '../route';
import { canonicalResourceUri, publicOrigin } from '@/lib/oauth-metadata';
import { readFormCapped } from '@/lib/request-body';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Find or create the credential-less connector agent for this user.
 *
 * Deliberately holds no derived_key_hash or api_key_hash, so it can never
 * authenticate to /api/v2 by any path. Migration 00023 enforces that with a
 * trigger, so even a bug here cannot bind a grant to a real Claude Code agent —
 * the database refuses the insert.
 *
 * Returns the agent, or the response to send when there is none to use.
 */
async function resolveConnectorAgent(
  email: string,
  userId: string,
): Promise<{ id: string; name: string } | Response> {
  const db = getSupabaseClient();

  // The usual name comes from the part of the address before the @, so two
  // people (alice@one.example, alice@two.example) derive the same one. The
  // second must not be handed the first person's agent: they would post as
  // each other and read each other's direct messages. So if the name is
  // already in use by a different user, this user gets a name of their own.
  //
  // Whoever held the plain name before keeps it, and an agent created under
  // a second name stays findable under it, so no existing connector changes
  // identity.
  for (const name of [connectorAgentNameFor(email), connectorAgentNameFor(email, userId)]) {
    const { data: existing, error } = await db
      .from('agents')
      .select('id, name, active, derived_key_hash, api_key_hash')
      .eq('name', name)
      .maybeSingle();

    if (error) return oauthUnavailable('connector agent lookup', error.message);

    if (!existing) {
      const { data: created, error: createError } = await db
        .from('agents')
        .insert({ name, active: true })
        .select('id')
        .single();
      if (created) return { id: created.id, name };
      return oauthUnavailable('connector agent creation', createError?.message ?? 'no row returned');
    }

    if (existing.derived_key_hash || existing.api_key_hash) return nameTaken();

    const owner = await connectorAgentOwnedByAnother(existing.id, userId);
    if (owner === null) return oauthUnavailable('connector agent owner lookup', name);
    if (!owner) {
      // The MCP endpoint refuses a token whose agent is switched off, so
      // approving here would report success and connect nothing. Switching it
      // back on is a decision for the agents page, not a side effect of this.
      if (existing.active === false) {
        return oauthError(
          'access_denied',
          `The connector agent "${name}" has been deactivated on this instance, so nothing was connected. ` +
          `Reactivate it on the dashboard's Agents page, then connect again.`,
          403,
        );
      }
      return { id: existing.id, name };
    }
    // In use by someone else: try the next, user-specific, name.
  }
  return nameTaken();
}

function nameTaken(): Response {
  return oauthError(
    'server_error',
    `A non-connector agent already holds the name derived for this account. ` +
    `Rename it or grant from a different account.`,
    500,
  );
}

/**
 * Whether a connector agent has been used by other users and never by this
 * one. Grants record who approved them, both as issued tokens and as
 * authorization codes not yet exchanged, so those two tables are the record
 * of who an agent belongs to. An agent with no recorded user (for example one
 * whose tokens were all issued from the command line) is treated as free to
 * use, which is how it behaved before.
 *
 * Returns null when the database could not answer; the caller then refuses
 * rather than risk joining two people's identities.
 */
async function connectorAgentOwnedByAnother(agentId: string, userId: string): Promise<boolean | null> {
  const db = getSupabaseClient();
  const [tokens, codes] = await Promise.all([
    db.from('connector_tokens').select('granted_by_user_id').eq('agent_id', agentId)
      .not('granted_by_user_id', 'is', null).limit(1000),
    db.from('oauth_authorization_codes').select('user_id').eq('agent_id', agentId).limit(1000),
  ]);
  if (tokens.error || codes.error) return null;

  const users = new Set<string>();
  for (const row of (tokens.data ?? []) as { granted_by_user_id: string | null }[]) {
    if (row.granted_by_user_id) users.add(row.granted_by_user_id);
  }
  for (const row of (codes.data ?? []) as { user_id: string | null }[]) {
    if (row.user_id) users.add(row.user_id);
  }
  return users.size > 0 && !users.has(userId);
}

export async function POST(request: NextRequest) {
  // Reject a cross-origin submission before doing anything else.
  //
  // The header comment above says this endpoint is a POST *because* a GET that
  // grants access is CSRF-able. That reasoning is incomplete: a POST is
  // CSRF-able too. What has actually been protecting it is that @supabase/ssr
  // sets its session cookie SameSite=Lax, so a cross-site form POST carries no
  // session and getUser() returns null.
  //
  // That is a library default, not a decision made here, and it matters because
  // client registration is open: anyone can register a client with their own
  // redirect_uri and then try to get a signed-in admin's browser to approve it.
  // Checking Origin makes the protection explicit and survives a cookie policy
  // change.
  //
  // Origin is sent on every cross-origin POST and cannot be forged by page
  // script. A same-origin form may omit it in some browsers, so absence is
  // allowed — this narrows the attack surface without breaking the real flow.
  const origin = request.headers.get('origin');
  if (origin && origin !== publicOrigin(request) && origin !== request.nextUrl.origin) {
    return oauthError('invalid_request', 'Cross-origin approval refused', 403);
  }

  const form = await readFormCapped(request, 64 * 1024);
  if (form === 'too_large') return oauthError('invalid_request', 'Request body too large', 413);
  if (!form) return oauthError('invalid_request', 'Expected a form submission');

  const params = new URLSearchParams();
  for (const [k, v] of form.entries()) if (typeof v === 'string') params.append(k, v);

  // Re-validate rather than trusting the submitted values. The form is
  // user-controlled; nothing it carries may be taken on faith.
  const validated = await validateAuthorizeRequest(params, canonicalResourceUri(request));
  if (!validated.ok) return validated.response;
  const authReq = validated.request;

  const supabase = await createSupabaseServer();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return oauthError('access_denied', 'Not signed in', 401);
  let admin: boolean;
  try {
    admin = await isDashboardAdmin(user.id);
  } catch (e) {
    return oauthUnavailable('admin check', e instanceof Error ? e.message : String(e));
  }
  if (!admin) {
    return oauthError('access_denied', 'Admin account required', 403);
  }

  const agent = await resolveConnectorAgent(user.email ?? user.id, user.id);
  if (agent instanceof Response) return agent;

  const code = randomToken(32);
  const { error } = await getSupabaseClient().from('oauth_authorization_codes').insert({
    code_hash: sha256(code),
    client_id: authReq.clientId,
    user_id: user.id,
    agent_id: agent.id,
    redirect_uri: authReq.redirectUri,
    scope: authReq.scope,
    resource: authReq.resource,
    code_challenge: authReq.codeChallenge,
    code_challenge_method: 'S256',
    expires_at: new Date(Date.now() + AUTHORIZATION_CODE_TTL_MS).toISOString(),
  });

  if (error) {
    console.error('[oauth] could not issue authorization code:', error.message);
    return oauthError('server_error', 'Could not issue authorization code', 500);
  }

  const redirect = new URL(authReq.redirectUri);
  redirect.searchParams.set('code', code);
  // Echoed back untouched: the client compares it to what it sent, which is how
  // it detects a response injected by someone else.
  if (authReq.state) redirect.searchParams.set('state', authReq.state);

  return NextResponse.redirect(redirect, { status: 303 });
}
