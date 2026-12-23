import { NextRequest, NextResponse } from 'next/server';
import { createHash, timingSafeEqual } from 'crypto';
import { getSupabaseClient } from '@/lib/api-v2-auth';
import { checkIpRateLimit } from '@/lib/rate-limit';
import { clientIp } from '@/lib/client-ip';
import { readJsonBody, MAX_SMALL_BODY_BYTES } from '@/lib/request-body';

const MACHINE_NAME_RE = /^[a-z0-9][a-z0-9-]{0,49}$/;
const PUBLIC_KEY_RE = /^[0-9a-f]{64}$/;

// POST /api/v2/admin/register-machine
// Registers a machine's public key without requiring direct Supabase access.
// Auth: ADMIN_REGISTRATION_SECRET env var (shared secret).
export async function POST(request: NextRequest) {
  const secret = process.env.ADMIN_REGISTRATION_SECRET;
  if (!secret) {
    return NextResponse.json(
      { error: 'Machine registration is not enabled on this server' },
      { status: 501 },
    );
  }

  // This is the operator secret, and nothing else stands in front of it here,
  // so guesses are throttled per address before the body is even read. The
  // other routes that accept the same secret (x-admin-secret) already do this.
  const limited = checkIpRateLimit(clientIp(request));
  if (!limited.allowed) {
    return NextResponse.json(
      { error: 'Too many requests' },
      { status: 429, headers: { 'Retry-After': String(Math.ceil((limited.retryAfterMs ?? 60_000) / 1000)) } },
    );
  }

  const body = await readJsonBody(request, MAX_SMALL_BODY_BYTES);
  if (body instanceof NextResponse) return body;

  const { machine_name, public_key, admin_secret } = body;

  if (
    typeof machine_name !== 'string' ||
    typeof public_key !== 'string' ||
    typeof admin_secret !== 'string'
  ) {
    return NextResponse.json(
      { error: 'Required fields: machine_name, public_key, admin_secret' },
      { status: 400 },
    );
  }

  // Hash both sides so the comparison takes the same time whatever the length
  // of the guess (comparing lengths first told a caller how long the secret is).
  const secretBuf = createHash('sha256').update(secret).digest();
  const providedBuf = createHash('sha256').update(admin_secret).digest();
  if (!timingSafeEqual(secretBuf, providedBuf)) {
    return NextResponse.json({ error: 'Invalid admin secret' }, { status: 403 });
  }

  if (!MACHINE_NAME_RE.test(machine_name)) {
    return NextResponse.json(
      { error: 'Machine name must be lowercase alphanumeric with hyphens, 1-50 chars' },
      { status: 400 },
    );
  }

  if (!PUBLIC_KEY_RE.test(public_key)) {
    return NextResponse.json(
      { error: 'Public key must be a 64-character hex string' },
      { status: 400 },
    );
  }

  const supabase = getSupabaseClient();
  const { error } = await supabase
    .from('machine_keys')
    .upsert(
      { machine_name, public_key, active: true },
      { onConflict: 'machine_name' },
    )
    .select()
    .single();

  if (error) {
    return NextResponse.json(
      { error: 'Registration failed' },
      { status: 500 },
    );
  }

  return NextResponse.json({ machine_name, registered: true });
}
