import { NextResponse } from 'next/server';
import { errorResponse } from '@/lib/api-v1-response';

/**
 * Reading a request body with a limit on its size.
 *
 * `request.json()` and `request.formData()` hold the whole body in memory
 * before a route can look at it, so without a limit one request can be as
 * large as the sender likes. The limit is on the bytes that arrive, not on
 * the Content-Length header, which a sender may leave out or get wrong.
 */

/**
 * For routes that carry a message or a task. The longest legal message is
 * 32,000 characters, which is at most 192 KB when every one of them is
 * written as a \uXXXX escape.
 */
export const MAX_JSON_BODY_BYTES = 512 * 1024;
/** For notes: 100,000 characters (600 KB fully escaped) plus the properties. */
export const MAX_NOTE_BODY_BYTES = 1024 * 1024;
/** For routes whose body is a handful of short fields. */
export const MAX_SMALL_BODY_BYTES = 64 * 1024;

/** The body, or null once it passes `maxBytes`. It is never held whole past that. */
export async function readBytesCapped(request: Request, maxBytes: number): Promise<Buffer<ArrayBuffer> | null> {
  const declared = Number(request.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) return null;
  const reader = request.body?.getReader();
  if (!reader) return Buffer.alloc(0);
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

/** The body as text, or null once it passes `maxBytes`. */
export async function readTextCapped(request: Request, maxBytes: number): Promise<string | null> {
  return (await readBytesCapped(request, maxBytes))?.toString('utf-8') ?? null;
}

type JsonObjectBody =
  | { ok: true; body: Record<string, unknown> }
  | { ok: false; reason: 'too_large' | 'not_json' | 'not_object' };

/** The body as a JSON object, or why it is not one. */
export async function parseJsonObject(request: Request, maxBytes: number): Promise<JsonObjectBody> {
  let body: unknown;
  try {
    const text = await readTextCapped(request, maxBytes);
    if (text === null) return { ok: false, reason: 'too_large' };
    body = JSON.parse(text);
  } catch {
    return { ok: false, reason: 'not_json' };
  }
  return typeof body === 'object' && body !== null && !Array.isArray(body)
    ? { ok: true, body: body as Record<string, unknown> }
    : { ok: false, reason: 'not_object' };
}

/**
 * The body as a JSON object, or the response to send back: 413 when it is
 * larger than `maxBytes`, 400 when it is not a JSON object.
 *
 * The caller names the type it expects, but nothing here checks the fields:
 * every one of them is whatever the sender wrote.
 */
export async function readJsonBody<T extends object = Record<string, unknown>>(
  request: Request,
  maxBytes: number = MAX_JSON_BODY_BYTES,
): Promise<T | NextResponse> {
  const parsed = await parseJsonObject(request, maxBytes);
  if (parsed.ok) return parsed.body as T;
  switch (parsed.reason) {
    case 'too_large':
      return errorResponse(`Request body too large (max ${Math.floor(maxBytes / 1024)} KB)`, 413);
    case 'not_json':
      return errorResponse('Invalid JSON body', 400);
    case 'not_object':
      return errorResponse('Body must be a JSON object', 400);
  }
}

/** The submitted form, 'too_large', or null when the body is not a form. */
export async function readFormCapped(request: Request, maxBytes: number): Promise<FormData | 'too_large' | null> {
  try {
    const bytes = await readBytesCapped(request, maxBytes);
    if (bytes === null) return 'too_large';
    return await new Response(bytes, {
      headers: { 'content-type': request.headers.get('content-type') ?? '' },
    }).formData();
  } catch {
    return null;
  }
}
