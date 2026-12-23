import { describe, expect, it } from 'vitest';
import { inlineMarkupRe } from '@/lib/inline-markdown';

const groups = (text: string) => [...text.matchAll(inlineMarkupRe())].map((m) => [...m].slice(1).filter((g) => g !== undefined));

describe('inlineMarkupRe', () => {
  it('finds links, wiki-links, bold and italic', () => {
    expect(groups('see [the docs](https://x.test/a) and [[global/slug#part|alias]], **bold** *it*'))
      .toEqual([['the docs', 'https://x.test/a'], ['global/slug', 'alias'], ['bold'], ['it']]);
  });

  it('takes the innermost bracket as the link text', () => {
    expect(groups('[note [1](https://x.test)')).toEqual([['1', 'https://x.test']]);
  });

  // 14.7 s, 4.2 s and so on before; a limit far above the few milliseconds
  // these take now, so that a slow machine does not fail it.
  it.each(['[', '[a](', '[[', '[a', '*', '**a', '[[a|', '[[a#', '[a](h'])('takes 100,000 characters of %j without freezing', (unit) => {
    const text = unit.repeat(Math.ceil(100_000 / unit.length));
    const start = performance.now();
    groups(text);
    expect(performance.now() - start).toBeLessThan(1500);
  });
});
