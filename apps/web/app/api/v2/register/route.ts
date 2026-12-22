import { NextRequest, NextResponse } from 'next/server';
import { verifyRegistration } from '@airchat/shared/crypto';
import { validateCard, RESERVED_AGENT_NAMES, isDatabaseUnavailableError } from '@airchat/shared';
import { getStorageAdapter, forgetCachedAgent } from '@/lib/api-v2-auth';
import { checkRateLimit } from '@/lib/rate-limit';
import { clientIp } from '@/lib/client-ip';
import { readJsonBody, MAX_SMALL_BODY_BYTES } from '@/lib/request-body';
import { failureResponse } from '@/lib/api-v1-response';

// ── Constants ───────────────────────────────────────────────────────────────

const IP_REG_RATE_LIMIT = { windowMs: 60_000, maxRequests: 10 };
const MACHINE_RATE_LIMIT = { windowMs: 60_000, maxRequests: 5 };
const MAX_AGENTS_PER_MACHINE = 500;
const TIMESTAMP_WINDOW_MS = 60_000; // 60 seconds
const NONCE_TTL_MS = 60_000;

// ── Nonce tracking (in-memory, resets on process restart) ───────────────────

const seenNonces = new Map<string, number>(); // nonce -> expiry timestamp
let lastNonceCleanup = Date.now();

function isNonceSeen(nonce: string): boolean {
  cleanupNonces();
  return seenNonces.has(nonce);
}

function recordNonce(nonce: string): void {
  seenNonces.set(nonce, Date.now() + NONCE_TTL_MS);
}

function cleanupNonces(): void {
  const now = Date.now();
  if (now - lastNonceCleanup < 30_000) return;
  lastNonceCleanup = now;
  for (const [nonce, expiry] of seenNonces) {
    if (expiry < now) seenNonces.delete(nonce);
  }
}

// ── Helpers ─────────────────────────────────────────────────────────────────

/** Generic 403 — identical for machine-not-found and bad-signature to prevent enumeration. */
const FORBIDDEN_RESPONSE = { error: 'Registration failed' };

function getIp(request: NextRequest): string {
  return clientIp(request);
}

// ── POST /api/v2/register ───────────────────────────────────────────────────

export async function POST(request: NextRequest) {
  const ip = getIp(request);

  // 1. IP rate limit (10 registrations/min)
  const ipResult = checkRateLimit(
    `v2-register-ip:${ip}`,
    IP_REG_RATE_LIMIT.windowMs,
    IP_REG_RATE_LIMIT.maxRequests
  );
  if (!ipResult.allowed) {
    return NextResponse.json(
      { error: 'Rate limit exceeded. Try again later.' },
      {
        status: 429,
        headers: { 'Retry-After': String(Math.ceil((ipResult.retryAfterMs || 1000) / 1000)) },
      }
    );
  }

  // 2. Parse body
  const body = await readJsonBody(request, MAX_SMALL_BODY_BYTES);
  if (body instanceof NextResponse) return body;

  const { machine_name, agent_name, derived_key_hash, timestamp, nonce, signature, card } = body;

  // Optional capability card. Validated up front so a bad card is a 400
  // before any crypto work; it rides OUTSIDE the signed payload and is only
  // stored after the machine signature verifies.
  let validatedCard: Record<string, unknown> | null = null;
  if (card !== undefined && card !== null) {
    const cardResult = validateCard(card);
    if (!cardResult.ok) {
      return NextResponse.json({ error: `Invalid card: ${cardResult.error}` }, { status: 400 });
    }
    validatedCard = cardResult.card as Record<string, unknown>;
  }

  // 3. Validate all fields present and are strings
  if (
    typeof machine_name !== 'string' ||
    typeof agent_name !== 'string' ||
    typeof derived_key_hash !== 'string' ||
    typeof timestamp !== 'string' ||
    typeof nonce !== 'string' ||
    typeof signature !== 'string'
  ) {
    return NextResponse.json(
      {
        error:
          'Missing or invalid fields: machine_name, agent_name, derived_key_hash, timestamp, nonce, signature must all be strings',
      },
      { status: 400 }
    );
  }

  // The server's own agents (dashboard-admin, janitor, summarizer) are not
  // registrable. Refused before any database work, and whether or not the row
  // exists yet, so the name cannot be taken first on a new instance.
  if (RESERVED_AGENT_NAMES.includes(agent_name.toLowerCase())) {
    return NextResponse.json({ error: 'Agent name is reserved' }, { status: 409 });
  }

  // 4. Timestamp within 60 seconds
  const tsMs = new Date(timestamp).getTime();
  if (isNaN(tsMs) || Math.abs(Date.now() - tsMs) > TIMESTAMP_WINDOW_MS) {
    return NextResponse.json(FORBIDDEN_RESPONSE, { status: 403 });
  }

  // 5. Nonce replay check
  if (isNonceSeen(nonce)) {
    return NextResponse.json({ error: 'Duplicate nonce' }, { status: 409 });
  }
  recordNonce(nonce);

  // 6. Look up machine by name
  const adapter = getStorageAdapter();
  let machine;
  try {
    machine = await adapter.findMachineByPublicKey(machine_name);
  } catch (e) {
    // Not a 403: that tells a machine its key is not accepted here.
    return failureResponse(e, 'Registration failed');
  }
  if (!machine || !machine.public_key) {
    // Generic 403 — don't leak machine existence
    return NextResponse.json(FORBIDDEN_RESPONSE, { status: 403 });
  }

  // 7-8. Verify Ed25519 signature
  const payload = { machine_name, agent_name, derived_key_hash, timestamp, nonce };

  let signatureValid: boolean;
  try {
    signatureValid = verifyRegistration(machine.public_key, payload, signature);
  } catch {
    signatureValid = false;
  }

  if (!signatureValid) {
    // Identical 403 — same as machine not found
    return NextResponse.json(FORBIDDEN_RESPONSE, { status: 403 });
  }

  // Per-machine rate limit (5 registrations/min). Counted only now that the
  // signature has verified: the machine name is a public value, so counting
  // unsigned requests let anyone use up a machine's allowance and lock its
  // real owner out of registering. Requests that fail before this point are
  // bounded by the per-address limit at the top.
  const machineRateResult = checkRateLimit(
    `v2-register-machine:${machine_name}`,
    MACHINE_RATE_LIMIT.windowMs,
    MACHINE_RATE_LIMIT.maxRequests
  );
  if (!machineRateResult.allowed) {
    return NextResponse.json(
      { error: 'Rate limit exceeded. Try again later.' },
      {
        status: 429,
        headers: {
          'Retry-After': String(Math.ceil((machineRateResult.retryAfterMs || 1000) / 1000)),
        },
      }
    );
  }

  // 9. Check agent name ownership (hijacking prevention)
  //    Handled inside adapter.registerAgent() — throws 'CONFLICT:...' if
  //    the agent name is owned by a different machine.

  // 10. Check per-machine agent cap (500)
  try {
    const agentCount = await adapter.countAgentsByMachine(machine.id);
    if (agentCount >= MAX_AGENTS_PER_MACHINE) {
      // Allow re-registration of existing agents even at cap
      const existingAgent = await adapter.findAgentByName(agent_name as string);
      if (!existingAgent || existingAgent.machine_id !== machine.id) {
        return NextResponse.json(
          { error: 'Agent limit exceeded for this machine' },
          { status: 429 }
        );
      }
    }
  } catch (e) {
    if (isDatabaseUnavailableError(e)) return failureResponse(e, 'Registration failed');
    // If count check fails, continue — registerAgent will enforce constraints
  }

  // 11. Register (upsert) agent
  try {
    const agent = await adapter.registerAgent(agent_name, machine.id, derived_key_hash, validatedCard);
    // Registration replaces the agent's key (and may replace its card). Drop
    // the cached lookup so the previous key stops working now, not when its
    // 30-second cache entry runs out.
    forgetCachedAgent(agent.id);
    return NextResponse.json({
      agent_id: agent.id,
      agent_name: agent.name,
    });
  } catch (err: any) {
    if (isDatabaseUnavailableError(err)) return failureResponse(err, 'Registration failed');
    const message = err?.message || '';
    if (message.includes('CONFLICT')) {
      return NextResponse.json(
        { error: 'Agent name is owned by a different machine' },
        { status: 409 }
      );
    }
    // A deactivated agent is refused rather than silently reactivated. Saying
    // so plainly is not a leak: reaching this point required a valid signature
    // from the machine that owns the name. The alternative — a 200 followed by
    // a 401 on the next call — is what made this look like a broken client
    // rather than a disabled agent.
    if (message.includes('DEACTIVATED')) {
      return NextResponse.json(
        {
          error:
            'This agent has been deactivated. Re-enable it from the dashboard before registering again.',
        },
        { status: 403 }
      );
    }
    console.error('[register] Registration failed:', err);
    return NextResponse.json({ error: 'Registration failed' }, { status: 500 });
  }
}
