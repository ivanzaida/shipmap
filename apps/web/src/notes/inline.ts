import type { Mark, Node } from '@tiptap/pm/model';

/**
 * Writes the text of one paragraph or heading as Markdown.
 *
 * `prosemirror-markdown` puts spaces next to marks that Markdown would not
 * recognize, as in **C++**17. Here such a neighbor is written as a character
 * reference (`&#49;`) instead, which every reader shows as the character.
 */

const EMPHASIS = ['bold', 'italic', 'strike'] as const;
type Emphasis = (typeof EMPHASIS)[number];

const LINE_BREAK = '\\\n';

type Token =
  | { kind: 'text'; text: string }
  /** Links, code and line breaks: written as they are. */
  | { kind: 'raw'; text: string }
  | { kind: 'delimiter'; text: string; opens: boolean };

const isSpace = (char: string): boolean => char === '' || /\s/.test(char);
const isPunctuation = (char: string): boolean => /[\p{P}\p{S}]/u.test(char);
/** Readers disagree whether symbols such as `©` count as punctuation. */
const isSurelyPunctuation = (char: string): boolean => /[!-/:-@[-`{-~]|\p{P}/u.test(char);
const isWord = (char: string): boolean => !isSpace(char) && !isSurelyPunctuation(char);

const reference = (char: string): string => `&#${char.codePointAt(0)};`;
const firstOf = (text: string): string => String.fromCodePoint(text.codePointAt(0) ?? 32);
const lastOf = (text: string): string => Array.from(text.slice(-2)).at(-1) ?? '';

function escapeText(text: string): string {
  return (
    text
      .replace(/[\\`*_~[\]]/g, (char, at: number) => {
        const inWord =
          char === '_' && /\w/.test(text[at - 1] ?? '') && /\w/.test(text[at + 1] ?? '');
        return inWord ? char : `\\${char}`;
      })
      // What HTML and character references begin with.
      .replace(/<(?=[a-z/!?])|&(?=#?\w+;)/gi, '\\$&')
  );
}

/** What would begin a list, heading, quote, table or line at the start of a line. */
function escapeLineStart(line: string): string {
  if (/^[|:=-][\s|:=-]*$/.test(line)) return `\\${line}`;
  return line
    .replace(/^(?:#{1,6}(?=\s|$)|[-+](?=\s|$)|[>|])/, '\\$&')
    .replace(/^(\d{1,9})([.)])(?=\s|$)/, '$1\\$2');
}

function writeCode(text: string): string {
  const longest = Math.max(0, ...(text.match(/`+/g) ?? []).map((ticks) => ticks.length));
  const ticks = '`'.repeat(longest + 1);
  const padded = /^`|`$|^ .*[^ ].* $/.test(text) ? ` ${text} ` : text;
  return ticks + padded + ticks;
}

const linkOf = (node: Node | null): Mark | null =>
  node?.marks.find((mark) => mark.type.name === 'link') ?? null;

const has = (node: Node | null, name: string): boolean =>
  node?.marks.some((mark) => mark.type.name === name) ?? false;

const linkEnd = ({ attrs }: Mark): string => {
  const title = attrs.title ? ` "${String(attrs.title).replace(/["\\]/g, '\\$&')}"` : '';
  return `](${String(attrs.href).replace(/[()\\]/g, '\\$&')}${title})`;
};

/** What is around a piece of text. A line break keeps what goes on after it. */
interface Around {
  link: Mark | null;
  on: Emphasis[];
}

function around(nodes: readonly Node[], index: number): Around {
  const node = nodes[index];
  if (!node) return { link: null, on: [] };
  if (node.isText) return { link: linkOf(node), on: EMPHASIS.filter((name) => has(node, name)) };
  const nearest = (step: 1 | -1): Node | null => {
    let at = index + step;
    while (nodes[at] && !nodes[at]?.isText) at += step;
    return nodes[at] ?? null;
  };
  const [before, after] = [nearest(-1), nearest(1)];
  return {
    link: sameLink(linkOf(before), linkOf(after)) ? linkOf(before) : null,
    on: EMPHASIS.filter((name) => has(before, name) && has(after, name)),
  };
}

const sameLink = (a: Mark | null, b: Mark | null): boolean =>
  a === b || (a !== null && b !== null && a.eq(b));

/** A link whose text is its address, which is written as `<https://…>`. */
function isBareLink(nodes: readonly Node[], index: number): boolean {
  const node = nodes[index];
  const link = linkOf(node ?? null);
  return (
    link !== null &&
    node?.marks.length === 1 &&
    node.text === link.attrs.href &&
    !link.attrs.title &&
    !sameLink(link, linkOf(nodes[index - 1] ?? null)) &&
    !sameLink(link, linkOf(nodes[index + 1] ?? null))
  );
}

function tokensOf(nodes: readonly Node[], italic: '*' | '_'): Token[] {
  const sign: Record<Emphasis, string> = { bold: '**', italic, strike: '~~' };
  const all = nodes.map((_, index) => around(nodes, index));
  const tokens: Token[] = [];
  const open: Emphasis[] = [];
  let link: Mark | null = null;

  /** Takes spaces and line breaks off the end; no mark may close after one. */
  const takeBlanks = (): Token[] => {
    const blanks: Token[] = [];
    for (let last = tokens.at(-1); last; last = tokens.at(-1)) {
      if (last.kind === 'raw' && last.text === LINE_BREAK) {
        blanks.unshift(last);
      } else if (last.kind === 'text') {
        const kept = last.text.trimEnd();
        const spaces = last.text.slice(kept.length);
        if (spaces) blanks.unshift({ kind: 'text', text: spaces });
        last.text = kept;
        if (kept) break;
      } else {
        break;
      }
      tokens.pop();
    }
    return blanks;
  };
  const closeDownTo = (keep: number) => {
    if (open.length <= keep) return;
    const blanks = takeBlanks();
    while (open.length > keep) {
      const name = open.pop();
      if (name) tokens.push({ kind: 'delimiter', text: sign[name], opens: false });
    }
    tokens.push(...blanks);
  };
  /** Over how many pieces of text the mark goes on. */
  const length = (name: Emphasis, from: number): number => {
    let to = from;
    while (all[to]?.on.includes(name)) to += 1;
    return to - from;
  };

  for (const [index, node] of nodes.entries()) {
    const bare = isBareLink(nodes, index);
    const wanted: Around = bare ? { link: null, on: [] } : (all[index] ?? { link: null, on: [] });
    if (!sameLink(link, wanted.link)) {
      closeDownTo(0);
      if (link) tokens.push({ kind: 'raw', text: linkEnd(link) });
      if (wanted.link) tokens.push({ kind: 'raw', text: '[' });
      link = wanted.link;
    }
    const ending = open.findIndex((name) => !wanted.on.includes(name));
    if (ending >= 0) closeDownTo(ending);
    const text = node.text ?? '';
    // Nothing may open before a space. The one that goes on longest is opened
    // first, and so closed last.
    const added = (/\S/.test(text) ? wanted.on : [])
      .filter((name) => !open.includes(name))
      .sort((a, b) => length(b, index) - length(a, index));
    const isPlain = node.isText && !bare && !has(node, 'code');
    const spaces = isPlain && added.length > 0 ? (/^\s+/.exec(text)?.[0] ?? '') : '';
    if (spaces) tokens.push({ kind: 'text', text: spaces });
    for (const name of added) {
      tokens.push({ kind: 'delimiter', text: sign[name], opens: true });
      open.push(name);
    }
    if (!node.isText) tokens.push({ kind: 'raw', text: LINE_BREAK });
    else if (bare) tokens.push({ kind: 'raw', text: `<${text}>` });
    else if (!isPlain) tokens.push({ kind: 'raw', text: writeCode(text) });
    else tokens.push({ kind: 'text', text: escapeText(text.slice(spaces.length)) });
  }
  closeDownTo(0);
  if (link) tokens.push({ kind: 'raw', text: linkEnd(link) });
  return tokens;
}

/** Makes every delimiter one that Markdown recognizes, see the top. */
function separateMarks(tokens: Token[]): void {
  for (let at = 0; at < tokens.length;) {
    const first = tokens[at];
    if (first?.kind !== 'delimiter') {
      at += 1;
      continue;
    }
    const char = first.text[0];
    let end = at;
    let opens = false;
    let closes = false;
    for (; end < tokens.length; end += 1) {
      const token = tokens[end];
      if (token?.kind !== 'delimiter' || token.text[0] !== char) break;
      if (token.opens) opens = true;
      else closes = true;
    }
    const before = tokens[at - 1];
    const after = tokens[end];
    const previous = before ? lastOf(before.text) : '';
    const next = after ? firstOf(after.text) : '';
    const inside = char === '_';
    if (opens && before?.kind === 'text' && isWord(previous) && (inside || isPunctuation(next))) {
      before.text = before.text.slice(0, -previous.length) + reference(previous);
    }
    if (closes && after?.kind === 'text' && isWord(next) && (inside || isPunctuation(previous))) {
      after.text = reference(next) + after.text.slice(next.length);
    }
    at = end;
  }
}

/** Escapes what counts only at the start or end of a line, or before a link. */
function finishLines(tokens: Token[], heading: boolean): void {
  tokens.forEach((token, index) => {
    if (token.kind !== 'text') return;
    const before = tokens[index - 1];
    const after = tokens[index + 1];
    const starts = !before || before.text.endsWith('\n');
    const ends = !after || after.text.endsWith('\n');
    if (starts && !heading) token.text = escapeLineStart(token.text);
    // Ordinary spaces are gone by now; others would be stripped here.
    if (starts) token.text = token.text.replace(/^\s/, reference);
    if (ends) token.text = token.text.replace(/\s$/, reference);
    if (ends && heading) {
      // Hashes at the end of a heading would not count as text.
      let hashes = token.text.length;
      while (token.text[hashes - 1] === '#') hashes -= 1;
      if (hashes < token.text.length && isSpace(token.text[hashes - 1] ?? '')) {
        token.text = `${token.text.slice(0, hashes)}\\${token.text.slice(hashes)}`;
      }
    }
    if (after?.text === '[' && token.text.endsWith('!'))
      token.text = `${token.text.slice(0, -1)}\\!`;
  });
}

/**
 * The content of a paragraph or heading. `italic` is the sign for italics:
 * `_` helps where `*` would run into the stars of bold text.
 */
export function writeInline(parent: Node, italic: '*' | '_'): string {
  const tokens = tokensOf(parent.children, italic);
  separateMarks(tokens);
  finishLines(tokens, parent.type.name === 'heading');
  return tokens.map((token) => token.text).join('');
}
