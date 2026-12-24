import type { JSONContent } from '@tiptap/core';
import { expect, it } from 'vitest';
import { fromMarkdown, notFormattable, saysTheSame, toMarkdown } from './markdown';

/** Mulberry32, so that every run tries the same documents. */
function randomFrom(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
}

const PIECES = (
  'new Темна 17 C++ () . , ! : ; - + = # ## * ** _ ~ ~~ ` `` | > < & \\ [ ] ( ) " \' © € 「設」 ' +
  'a_b _x_ 2*3 1. 1) --- === :-- [t] [x](y) ![i](j) [x]: <b> </p> <!--x--> &amp; &#49; C:\\dir a@b.c'
).split(' ');

/** A document that can be made in the editor by typing, buttons and pasting. */
function randomDocument(random: () => number): JSONContent {
  const chance = (p: number) => random() < p;
  const upTo = (n: number) => 1 + Math.floor(random() * n);
  const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)] as T;
  const times = <T>(n: number, make: () => T): T[] => Array.from({ length: n }, make);
  // Mostly without spaces, so that marks end next to anything.
  const words = () => {
    const joined = times(upTo(3), () => pick(PIECES)).join(pick(['', '', ' ']));
    return `${chance(0.15) ? pick([' ', '  ', '\u00a0']) : ''}${joined}${chance(0.15) ? pick([' ', '\u00a0']) : ''}`;
  };
  const marks = (): JSONContent['marks'] => {
    const href = pick(['https://example.com/a_b?c=(d)', 'mailto:a@b.c']);
    const link = chance(0.12) ? [{ type: 'link', attrs: { href, title: null } }] : [];
    const others = ['bold', 'italic', 'strike', 'code'].filter(() => chance(0.25));
    return [...link, ...others.map((type) => ({ type }))];
  };
  const text = (): JSONContent[] =>
    times(Math.floor(random() * 5), () =>
      chance(0.1) ? { type: 'hardBreak' } : { type: 'text', text: words(), marks: marks() },
    );
  const paragraph = (): JSONContent => ({ type: 'paragraph', content: text() });
  const code = (): JSONContent => ({
    type: 'codeBlock',
    content: [{ type: 'text', text: pick(['a\n\n  b', '```', '# x\n', '<b>', '- a']) }],
  });
  const heading = (): JSONContent => ({
    type: 'heading',
    attrs: { level: upTo(6) },
    content: text(),
  });
  const list = (depth: number): JSONContent => {
    const type = pick(['bulletList', 'orderedList']);
    return {
      type,
      ...(type === 'orderedList' ? { attrs: { start: pick([1, 1, 0, 3, 9, 99]) } } : {}),
      content: times(upTo(3), () => ({
        type: 'listItem',
        content: [paragraph(), ...times(Math.floor(random() * 2.4), () => block(depth - 1))],
      })),
    };
  };
  const block = (depth: number): JSONContent => {
    const kinds = [paragraph, paragraph, heading, code, () => ({ type: 'horizontalRule' })];
    if (depth <= 0) return pick(kinds)();
    const quote = () => ({ type: 'blockquote', content: times(upTo(2), () => block(depth - 1)) });
    return pick([...kinds, quote, () => list(depth), () => list(depth)])();
  };
  return { type: 'doc', content: times(upTo(4), () => block(3)) };
}

it('keeps whatever is made in the editor', () => {
  const random = randomFrom(1);
  for (let i = 0; i < 1500; i += 1) {
    const document = randomDocument(random);
    const markdown = toMarkdown(document);
    expect(saysTheSame(document, markdown), JSON.stringify(markdown)).toBe(true);
    // Opening it again must not end in Markdown mode, nor may an application
    // that allows HTML find any.
    expect(notFormattable(markdown), JSON.stringify(markdown)).toBeNull();
    // Nor does it change when it is saved again.
    expect(saysTheSame(document, toMarkdown(fromMarkdown(markdown)))).toBe(true);
  }
});
