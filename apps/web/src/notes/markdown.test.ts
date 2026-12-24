import type { JSONContent } from '@tiptap/core';
import createMarkdownIt from 'markdown-it';
import { describe, expect, it } from 'vitest';
import {
  fromMarkdown,
  isLinkAddress,
  notFormattable,
  notesMarkdown,
  saysTheSame,
  toLinkAddress,
  toMarkdown,
} from './markdown';

const throughTheEditor = (markdown: string) => toMarkdown(fromMarkdown(markdown));
const paragraph = (text: string) => ({ type: 'paragraph', content: [{ type: 'text', text }] });

describe('notes in the formatted editor', () => {
  it.each([
    [
      'the usual',
      "## What's new\n\n- **Faster** start\n- Темна тема\n\n## Fixed\n\n- Export of `a.txt`",
    ],
    ['headings of every level', '# 1.4.0\n\nText\n\n### Third\n\n###### Sixth'],
    [
      'nested and numbered lists',
      '1. one\n2. two\n   - inner\n     1. deep\n   - other\n3. three\n\n- a\n  - b',
    ],
    ['a list that starts at 9', '9.  nine\n10. ten'],
    ['marks', '*it* and **bold** and ***both*** and ~~old~~ and `code`'],
    ['marks in numbered lists', '1. **bold** and `code` and 2 \\* 3'],
    ['bold and linked code', '**`a_b`** and [`c`](https://example.com)'],
    ['links', 'See [the guide](https://example.com/a?b=1&c=2) or [us](mailto:a@example.com)'],
    ['a bare address', 'See <https://example.com/a_b>'],
    ['a quote, code and a line', '> quoted\n\n```rust\nfn main() {}\n```\n\n---\n\nend'],
    ['a line break', 'one\\\ntwo'],
    ['two lists in a row', '- a\n\n\n* b\n\n1. c\n\n\n1) d'],
    ['hashes in headings', '## C# and \\#'],
    ['file names and domains', 'README.md, example.com and snake_case'],
  ])('keeps %s exactly', (_, markdown) => {
    expect(notFormattable(markdown)).toBeNull();
    expect(throughTheEditor(markdown)).toBe(markdown);
  });

  it.each([
    ['other list marks and Windows line ends', '* a\r\n* b\r\n', '- a\n- b'],
    ['blank lines between items', '- a\n\n- b', '- a\n- b'],
    ['wrapped lines', 'one\ntwo', 'one two'],
    ['reference links', '[g][1]\n\n[1]: https://example.com', '[g](https://example.com)'],
    ['addresses without brackets', 'https://example.com', '<https://example.com>'],
    ['special characters', '&copy; a < b & c, 2 * 3', '© a < b & c, 2 \\* 3'],
  ])('writes %s differently with the same look', (_, markdown, written) => {
    expect(notFormattable(markdown)).toBeNull();
    expect(throughTheEditor(markdown)).toBe(written);
  });

  it.each([
    ['a table', 'Text\n\n| a | b |\n| - | - |\n| 1 | 2 |'],
    ['an image', 'Look: ![shot](https://example.com/a.png)'],
    ['HTML', 'Hello <b>bold</b>'],
    ['HTML', '<details>\nmore\n</details>'],
    ['a task list', '- [ ] todo\n- [x] done'],
    ['a footnote', 'Text[^1]\n\n[^1]: note'],
    ['text between single tildes', 'An ~old~ word'],
    ['an address that no link uses', 'Text\n\n[tracker]: https://example.com'],
    ['too many levels of lists or quotes', `${'> '.repeat(120)}deep`],
    // The address would become text.
    ['formatting that the editor does not know', '[r](/relative)'],
  ])('refuses %s, which it would drop or change', (what, markdown) => {
    expect(notFormattable(markdown)).toBe(what);
  });

  it('takes empty notes', () => {
    expect(notFormattable('')).toBeNull();
    expect(throughTheEditor('')).toBe('');
  });

  it.each([
    '- not a list',
    '    not code',
    '&copy; stays',
    '1.',
    '+',
    '+ neither',
    '* nor this',
    '1. not a number',
    '12) nor this',
    '# not a heading',
    '--- ',
    '***',
    '===',
    '> not a quote',
    '| a | b |',
    '~~~',
    '<b>not bold</b>',
    '[not](link) and ![no](image)',
    'a \\ b `c',
    '1.5 stays',
    '#hash stays',
    '-5 stays',
  ])('writes the plain text %j so that it stays plain', (text) => {
    const written = toMarkdown({ type: 'doc', content: [paragraph(text), paragraph('next')] });
    // Read as an application would, where HTML may count.
    expect(createMarkdownIt({ html: true }).render(written)).toBe(
      `<p>${notesMarkdown.utils.escapeHtml(text.trim())}</p>\n<p>next</p>\n`,
    );
    expect(fromMarkdown(written).content).toEqual([paragraph(text.trim()), paragraph('next')]);
  });

  it('leaves empty lines out', () => {
    const empty = { type: 'paragraph' };
    expect(toMarkdown({ type: 'doc', content: [empty] })).toBe('');
    expect(
      toMarkdown({
        type: 'doc',
        content: [empty, paragraph('a'), empty, empty, paragraph('b'), empty],
      }),
    ).toBe('a\n\nb');
  });
});

/** What an application shows for a document made in the editor. */
describe('applications read what the editor showed', () => {
  const t = (text: string, ...marks: string[]): JSONContent => ({
    type: 'text',
    text,
    marks: marks.map((type) => ({ type })),
  });
  const p = (...content: JSONContent[]): JSONContent => ({ type: 'paragraph', content });
  const li = (...content: JSONContent[]): JSONContent => ({ type: 'listItem', content });
  const ul = (...content: JSONContent[]): JSONContent => ({ type: 'bulletList', content });
  const ol = (start: number, ...content: JSONContent[]): JSONContent => ({
    type: 'orderedList',
    attrs: { start },
    content,
  });
  const code: JSONContent = { type: 'codeBlock', content: [t('npm i')] };
  const br = { type: 'hardBreak' };

  it.each([
    [
      'an empty item below another',
      [ul(li(p(t('a')), ul(li(p())))), p(t('b'))],
      '<ul><li>a</li></ul><p>b</p>',
    ],
    ['an empty numbered item', [ul(li(p(t('a')), ol(1, li(p()))))], '<ul><li>a</li></ul>'],
    [
      'code first in an item',
      [ul(li(p(), code), li(p(t('b'))))],
      '<ul><li><pre><code>npm i</code></pre></li><li>b</li></ul>',
    ],
    ['a line in an item', [ul(li(p(), { type: 'horizontalRule' }))], '<ul><li><hr></li></ul>'],
    [
      'a mark that ends before a letter',
      [p(t('C++', 'bold'), t('17'))],
      '<p><strong>C++</strong>17</p>',
    ],
    [
      'a mark that begins after a letter',
      [p(t('print'), t('()', 'bold'))],
      '<p>print<strong>()</strong></p>',
    ],
    [
      'marks in languages without spaces',
      [p(t('「設定」', 'bold'), t('を'))],
      '<p><strong>「設定」</strong>を</p>',
    ],
    [
      'two marks inside a word',
      [p(t('un'), t('do', 'bold', 'strike'))],
      '<p>un<strong><s>do</s></strong></p>',
    ],
    [
      'marks that overlap',
      [p(t('a', 'bold'), t('b', 'bold', 'italic'), t('c', 'italic'))],
      '<p><strong>a<em>b</em></strong><em>c</em></p>',
    ],
    ['spaces in a mark', [p(t('a ', 'bold'), t('b'))], '<p><strong>a</strong> b</p>'],
    [
      'an exclamation mark before a link',
      [
        p(t('Hi!'), {
          type: 'text',
          text: 'x',
          marks: [{ type: 'link', attrs: { href: 'https://e.com' } }],
        }),
      ],
      '<p>Hi!<a href="https://e.com">x</a></p>',
    ],
    ['a break at the end', [p(t('a'), br, t(' '))], '<p>a</p>'],
    ['what looks like a table', [p(t('a | b'), br, t(':-- | --:'))], '<p>a | b<br>:-- | --:</p>'],
    ['a space that does not break', [p(t('\u00a0a'))], '<p>\u00a0a</p>'],
  ])('%s', (_, content, html) => {
    const markdown = toMarkdown({ type: 'doc', content });
    expect(createMarkdownIt({ html: true }).render(markdown).replace(/\n/g, '')).toBe(html);
    expect(saysTheSame({ type: 'doc', content }, markdown)).toBe(true);
  });

  it('keeps the number of a list below text', () => {
    const markdown = toMarkdown({
      type: 'doc',
      content: [ul(li(p(t('a')), ol(3, li(p(t('b'))))))],
    });
    expect(markdown).toBe('- a\n\n  3. b');
  });

  it('notices what cannot be written', () => {
    // Markdown has no list numbers of ten digits.
    const document = { type: 'doc', content: [ol(1234567890, li(p(t('a'))))] };
    expect(saysTheSame(document, toMarkdown(document))).toBe(false);
  });

  it.each([
    ['hashes', `## ${'#'.repeat(20_000)}x`],
    ['open brackets', '[^'.repeat(10_000)],
    ['marks', '**a***b*'.repeat(2_500)],
    ['backticks', '` `` '.repeat(4_000)],
    ['spaces', `a${' '.repeat(20_000)}b`],
  ])('is quick with 20,000 characters of %s', (_, markdown) => {
    // Some 50 ms on a desktop; quadratic work takes half a second and more.
    // The best of a few tries, because a busy computer makes any single one slow.
    let best = Infinity;
    for (let tries = 0; tries < 5 && best >= 400; tries += 1) {
      const started = performance.now();
      const document = fromMarkdown(markdown);
      saysTheSame(document, toMarkdown(document));
      notFormattable(markdown);
      best = Math.min(best, performance.now() - started);
    }
    expect(best).toBeLessThan(400);
  });
});

describe('link addresses', () => {
  it.each(['https://example.com', 'http://localhost:3000/x', 'mailto:a@example.com'])(
    'accepts %s',
    (address) => {
      expect(isLinkAddress(address)).toBe(true);
      expect(toLinkAddress(` ${address} `)).toBe(address);
    },
  );

  it.each([
    ['example.com/a?b=1', 'https://example.com/a?b=1'],
    ['example.com:8080', 'https://example.com:8080'],
    ['a@example.com', 'mailto:a@example.com'],
    ['https://example.com/Release notes.pdf', 'https://example.com/Release%20notes.pdf'],
    ['example.com/"x"?q=<a>', 'https://example.com/%22x%22?q=%3Ca%3E'],
    ['https://приклад.укр/новини', 'https://приклад.укр/новини'],
  ])('completes %s', (typed, address) => {
    expect(toLinkAddress(typed)).toBe(address);
  });

  it.each([
    'javascript:alert(1)',
    'JavaScript:alert(1)//.com',
    'data:text/html,x',
    'file:///etc/passwd',
    'vbscript:x',
    '/relative',
    '//example.com',
    'https://',
    'two words.com',
    'https://two words.com/x',
    'word',
    '',
  ])('refuses %j', (address) => {
    expect(isLinkAddress(address)).toBe(false);
    expect(toLinkAddress(address)).toBeNull();
  });
});
