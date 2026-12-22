/**
 * Which storage paths /api/files will pass to the storage client.
 *
 * storage-js puts the path into the request URL as it is, without encoding it,
 * and sends it with the service role. The URL parser then acts on anything
 * special in it: `%2e%2e` is a parent directory exactly as `..` is, `?` starts
 * a query and `#` cuts the path short. So a list of forbidden pieces is the
 * wrong tool. The path must be one this application could have written:
 * `<channel>/<file name>`, in characters that mean only themselves in a URL.
 */

const CHANNEL_NAME_RE = /^[a-z0-9][a-z0-9-]{1,99}$/;
const FILE_NAME_RE = /^[A-Za-z0-9._-]{1,400}$/;

/** `<channel>/<file name>`, as both upload routes write it. */
export function isStorageFilePath(path: string): boolean {
  const segments = path.split('/');
  if (segments.length !== 2) return false;
  const [channel, file] = segments;
  return CHANNEL_NAME_RE.test(channel) && FILE_NAME_RE.test(file) && file !== '.' && file !== '..';
}

/** A folder is a channel name. */
export function isStorageFolder(folder: string): boolean {
  return CHANNEL_NAME_RE.test(folder);
}
