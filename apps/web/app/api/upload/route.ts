import { NextRequest, NextResponse } from 'next/server';
import { randomBytes } from 'node:crypto';
import { isArchivedChannel, archivedChannelMessage } from '@/lib/archived-channel';
import { createSupabaseServer } from '@/lib/supabase-server';
import { STORAGE_BUCKET, DIRECT_MESSAGES_CHANNEL, formatSize } from '@airchat/shared';
import { getSupabaseClient, getStorageAdapter, resolveDashboardAdminAgent } from '@/lib/api-v2-auth';
import { readFormCapped } from '@/lib/request-body';
import { requireDashboardAdmin } from '@/lib/instance-admin';
import { fileRecipientProblem } from '@/lib/message-recipient';
import { failureResponse } from '@/lib/api-v1-response';

const MAX_FILE_SIZE_BYTES = 50 * 1024 * 1024; // 50 MB

/** Sanitize a file name: replace anything that isn't alphanumeric, dot, dash, or underscore. */
function sanitizeFileName(name: string): string {
  return name.replace(/[^a-zA-Z0-9._-]/g, '_');
}

// POST /api/upload — upload a file from the dashboard and post a message linking
// it. Session-auth + admin-gated (the dashboard is admin-only). Uses the
// service role for storage and posts as the `dashboard-admin` agent via the
// storage adapter — the same path as /api/messages. (Replaces the old flow that
// required an unset AIRCHAT_API_KEY and the dead v1 agent-key send path.)
export async function POST(request: NextRequest) {
  const supabase = await createSupabaseServer();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  const refused = await requireDashboardAdmin(user.id);
  if (refused) return refused;

  const formData = await readFormCapped(request, MAX_FILE_SIZE_BYTES + 64 * 1024);
  if (formData === 'too_large') {
    return NextResponse.json({ error: 'File too large (max 50MB)' }, { status: 413 });
  }
  if (!formData) return NextResponse.json({ error: 'Expected a form submission' }, { status: 400 });
  const file = formData.get('file') as File | null;
  const channel = formData.get('channel') as string | null;

  if (!file || !channel) {
    return NextResponse.json({ error: 'File and channel are required' }, { status: 400 });
  }
  if (!/^[a-z0-9][a-z0-9-]{1,99}$/.test(channel)) {
    return NextResponse.json({ error: 'Invalid channel name' }, { status: 400 });
  }
  if (file.size > MAX_FILE_SIZE_BYTES) {
    return NextResponse.json({ error: 'File too large (max 50MB)' }, { status: 400 });
  }

  const admin = await resolveDashboardAdminAgent();
  if (!admin) {
    return NextResponse.json({ error: 'Dashboard uploads are not provisioned' }, { status: 500 });
  }

  // Both checks come before the file is stored. A file sent to one agent
  // belongs to #direct-messages whatever channel was named: it is announced
  // there, and it is stored under that folder because the folder is what
  // makes the download route check who may open it.
  const target = (formData.get('target_agent') || null) as string | null;
  if (target) {
    const problem = await fileRecipientProblem(target);
    if (problem) return problem;
  }
  const actualChannel = target ? DIRECT_MESSAGES_CHANNEL : channel;
  if (!target && await isArchivedChannel(channel)) {
    return NextResponse.json({ error: archivedChannelMessage(channel) }, { status: 409 });
  }

  const safeName = sanitizeFileName(file.name);
  // The random part makes the path unguessable; a timestamp and a file name
  // can be worked out by anyone who knows roughly when something was shared.
  const path = `${actualChannel}/${Date.now()}-${randomBytes(8).toString('hex')}-${safeName}`;
  const buffer = Buffer.from(await file.arrayBuffer());

  // Upload via the service role (the private bucket isn't writable by the anon
  // session; the service key never leaves the server).
  const { error: uploadErr } = await getSupabaseClient()
    .storage
    .from(STORAGE_BUCKET)
    .upload(path, buffer, { contentType: file.type, upsert: false });
  if (uploadErr) {
    console.error('Upload failed:', uploadErr.message);
    return NextResponse.json({ error: 'Upload failed' }, { status: 500 });
  }

  // Post a message linking the file, as dashboard-admin via the service-role
  // storage adapter.
  const messageContent = target
    ? `@${target} Shared a file: **${safeName}** (${formatSize(file.size)})`
    : `Shared a file: **${safeName}** (${formatSize(file.size)})`;

  try {
    const scoped = getStorageAdapter().forAgent({ agentId: admin.id, agentName: admin.name, machineId: '' });
    await scoped.sendMessage(actualChannel, messageContent, {
      source: 'dashboard',
      user_email: user.email ?? undefined,
      files: [{ name: file.name, size: file.size, type: file.type, path, bucket: STORAGE_BUCKET }],
    });
  } catch (e) {
    console.error('Failed to post file message:', e instanceof Error ? e.message : e);
    // In a channel the file is there for anyone to use. Sent to one agent, it
    // is only reachable through the message, so it was not delivered.
    if (target) return failureResponse(e, `The file could not be sent to ${target}. Try again.`);
  }

  return NextResponse.json({
    file: { name: file.name, size: file.size, path, bucket: STORAGE_BUCKET },
  });
}
