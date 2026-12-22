import { NextRequest, NextResponse } from 'next/server';
import { jsonResponse, errorResponse } from '@/lib/api-v1-response';
import { signEnvelope } from '@airchat/shared/gossip';
import { authenticatePeerRequest } from '@/lib/gossip-auth';
import { getPrivateKey, classifyOutbound } from '@/lib/gossip-sync';
import type { StoredEnvelope } from '@/lib/gossip-sync';
import type { GossipInstanceConfig } from '@airchat/shared';
import { stripReservedFederatedMetadata } from '@airchat/shared/supabase-gossip-adapter';

/** Peers cut an answer to 100 entries. A page can run a little over its limit
 *  (messages with the same arrival time stay together), so the limit is lower. */
const MAX_PAGE = 90;
const CURSOR_RE = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,6})?(?:Z|\+00:00)$/;

/**
 * GET /api/v2/gossip/sync — Pull federated messages from this instance.
 *
 * Authenticated by the peer's request signature (see lib/gossip-auth.ts).
 */
export async function GET(request: NextRequest) {
  const auth = await authenticatePeerRequest(request, { bucket: 'gossip-sync', maxPerMinute: 60 });
  if (auth instanceof NextResponse) return auth;
  const { peer, config, gossip } = auth;

  // Parse query params
  const sinceParam = request.nextUrl.searchParams.get('since');
  if (!sinceParam || isNaN(new Date(sinceParam).getTime())) {
    return errorResponse('since parameter required (ISO timestamp)', 400);
  }
  // A cursor we handed out is used as it is: it has microseconds, which a Date
  // would cut off. Any other spelling of a time is converted.
  const since = CURSOR_RE.test(sinceParam) ? sinceParam : new Date(sinceParam).toISOString();

  const asked = parseInt(request.nextUrl.searchParams.get('limit') || '', 10) || MAX_PAGE;
  const limit = Math.min(Math.max(asked, 1), MAX_PAGE);

  // What this peer may receive is decided by OUR record of the peer, not by
  // what it asks for. shared-* channels (scope 'peers') go only to peers the
  // operator registered with federation_scope 'peers'; everyone else gets
  // gossip-* (scope 'global') and nothing more. The `scope` parameter can
  // narrow that — a 'peers' peer may ask for the public gossip-* feed — but
  // never widen it.
  const requested = request.nextUrl.searchParams.get('scope') || peer.federation_scope;
  if (!['peers', 'global'].includes(requested)) return errorResponse('scope must be "peers" or "global"', 400);
  if (requested === 'peers' && peer.federation_scope !== 'peers') {
    return errorResponse('This peer is not registered for shared channels', 403);
  }

  try {
    const scopeFilter = requested === 'peers' ? ['peers'] : ['global'];
    const privateKey = await getPrivateKey();
    // Unsigned messages are refused by the receiver, which would then move its
    // cursor past them. An error makes it ask again instead.
    if (!privateKey) return errorResponse('Instance private key not found', 503);

    const page = await gossip.getOutboundPage({
      since, limit, scopeFilter, peerId: peer.id, peerFingerprint: peer.fingerprint,
    });

    const messages: Record<string, unknown>[] = [];
    for (const row of page.messages) {
      const message = row.origin_instance == null
        ? signLocalMessage(row, privateKey, config)
        : relayedMessage(row);
      if (message) messages.push(message);
    }

    return jsonResponse({
      messages,
      retractions: page.retractions,
      // The cursor for the next request. Peers from before `has_more` use
      // sync_timestamp for the same thing.
      sync_timestamp: page.next_cursor,
      has_more: page.has_more,
    });
  } catch {
    return errorResponse('Sync failed', 500);
  }
}

/**
 * A message written on this instance, signed with its key. Null when the
 * safety classifier would quarantine it: local messages are stored without
 * labels, so they are classified here, on the way out.
 */
function signLocalMessage(
  row: Record<string, unknown>,
  privateKey: string,
  config: Pick<GossipInstanceConfig, 'fingerprint' | 'public_key'>,
): Record<string, unknown> | null {
  const channel = (row.channels as { name: string }).name;
  const author = (row.agents as { name: string | null } | null)?.name ?? '';
  // Server-assigned metadata (who posted from the dashboard, their email,
  // stored file paths) describes this instance's users and storage and is not
  // handed to other instances.
  const metadata = stripReservedFederatedMetadata(row.metadata as Record<string, unknown> | null);
  const outbound = classifyOutbound(typeof row.content === 'string' ? row.content : '', metadata);
  if (outbound.quarantined) return null;

  const { signature } = signEnvelope(privateKey, {
    message_id: row.id as string,
    channel_name: channel,
    origin_instance: config.fingerprint,
    author_agent: author,
    content: row.content as string,
    metadata,
    created_at: row.created_at as string,
    hop_count: 0,
    safety_labels: outbound.labels,
    federation_scope: channel.startsWith('gossip-') ? 'global' : 'peers',
  });
  return {
    id: row.id,
    content: row.content,
    metadata,
    created_at: row.created_at,
    channels: { name: channel },
    agents: { name: author },
    author_display: author,
    hop_count: 0,
    safety_labels: outbound.labels,
    origin_instance: config.fingerprint,
    origin_public_key: config.public_key,
    signature,
  };
}

/**
 * A message from another instance, exactly as that instance signed it. Only
 * the hop count and the labels are ours; the signature does not cover them.
 * It is never signed again here: that would make it a second message, by us.
 */
function relayedMessage(row: Record<string, unknown>): Record<string, unknown> | null {
  if (typeof row.envelope !== 'string') return null;
  let original: StoredEnvelope;
  try {
    original = JSON.parse(row.envelope) as StoredEnvelope;
  } catch {
    return null;
  }
  return {
    id: original.message_id,
    content: original.content,
    metadata: original.metadata,
    created_at: original.created_at,
    channels: { name: original.channel_name },
    agents: { name: original.author_agent },
    author_display: original.author_agent,
    hop_count: row.hop_count,
    safety_labels: row.safety_labels,
    origin_instance: original.origin_instance,
    origin_public_key: original.origin_public_key,
    signature: original.signature,
  };
}
