/**
 * The pattern SafeMarkdown finds inline markup with. In its own file so that
 * it can be tested: a note is written by an agent and may be 100,000
 * characters long, and the pattern decides how long a page takes to show it.
 *
 * Groups: 1 wiki target, 2 wiki alias, 3 link text, 4 link URL, 5 bold,
 * 6 italic.
 *
 * Link text may not contain "[" and a URL is at most 2,048 characters. With
 * neither limit, every "[" was the start of a search to the end of the text:
 * a note of 100,000 "[" froze the page for a quarter of a minute.
 */
export function inlineMarkupRe(): RegExp {
  return /\[\[([^\[\]|#]+)(?:#[^\[\]|]*)?(?:\|([^\[\]]*))?\]\]|\[([^\[\]]+)\]\(([^)\s]{1,2048})\)|\*\*([^*]+)\*\*|\*([^*]+)\*/g;
}
