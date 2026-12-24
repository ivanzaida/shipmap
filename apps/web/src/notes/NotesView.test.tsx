import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { renderNotes } from './NotesView';

const html = (markdown: string) => renderToStaticMarkup(<>{renderNotes(markdown)}</>);
const LINK = 'target="_blank" rel="noopener noreferrer nofollow"';

describe('formatted notes', () => {
  it('shows headings, lists, marks, code and links', () => {
    expect(html("## What's new\n\n- **Faster** start\n- `a_b`\n\n3. three\n   - *in*")).toBe(
      '<h2>What&#x27;s new</h2><ul><li><strong>Faster</strong> start</li>' +
        '<li><code>a_b</code></li></ul><ol start="3"><li>three<ul><li><em>in</em></li></ul></li></ol>',
    );
    expect(html('[guide](https://example.com/?a=1&b=2 "T") ~~x~~')).toBe(
      `<p><a href="https://example.com/?a=1&amp;b=2" title="T" ${LINK}>guide</a> <s>x</s></p>`,
    );
    expect(html('one\ntwo\\\nthree\n\n---\n\n```js\na < b\n```')).toBe(
      '<p>one two<br/>three</p><hr/><pre><code>a &lt; b\n</code></pre>',
    );
  });

  it('shows a table, which the editor cannot edit', () => {
    expect(html('| a | b |\n| - | - |\n| 1 | **2** |')).toBe(
      '<table><thead><tr><th>a</th><th>b</th></tr></thead>' +
        '<tbody><tr><td>1</td><td><strong>2</strong></td></tr></tbody></table>',
    );
  });

  it('shows HTML as text', () => {
    const shown = html(
      '<script>alert(1)</script>\n\nHi <img src=x onerror=alert(1)> <b>b</b>\n\n<iframe src="//x"></iframe>',
    );
    expect(shown).not.toMatch(/<(script|img|b|iframe)/);
    expect(shown).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(shown).toContain('&lt;img src=x onerror=alert(1)&gt;');
  });

  it('hides nothing that is nested too deeply', () => {
    expect(html(`${'> '.repeat(150)}hidden?`)).toContain('hidden?');
  });

  it('loads no images', () => {
    expect(html('![a shot](https://tracker.example/p.png) ![](https://x.example/q.png)')).toBe(
      '<p>[image: a shot] [image: https://x.example/q.png]</p>',
    );
  });

  it.each([
    'javascript:alert(1)',
    'JavaScript&#58;alert(1)',
    'data:text/html;base64,PHNjcmlwdD4=',
    'vbscript:x',
    'file:///etc/passwd',
    '//evil.example',
    '/v1/auth/logout',
  ])('makes no link to %s', (address) => {
    for (const markdown of [`[x](${address})`, `<${address}>`, `[x][1]\n\n[1]: ${address}`]) {
      expect(html(markdown)).not.toContain('<a');
    }
  });

  it('keeps an attribute from ending early', () => {
    const shown = html('[x](https://example.com/"onmouseover="alert(1))');
    expect(shown).not.toMatch(/<[^>]*\sonmouseover/);
  });
});
