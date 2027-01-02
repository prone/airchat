/**
 * Text as a person sees it: without characters that show nothing or reorder
 * what is shown. What is approved in Slack and what the session reads both come
 * from this, so nothing can be in it that could not be seen.
 */
export function visible(text: string): string {
  return text.replace(/\r\n?/g, '\n')
    .replace(/[\p{Cf}\p{Cs}\u034f\u115f\u1160\u17b4\u17b5\u180b-\u180f\u2800\u3164\uffa0\ufe00-\ufe0e]|[\u{e0000}-\u{e0fff}]/gu, '')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u2028\u2029]/g, ' ');
}
