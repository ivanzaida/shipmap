import { getSchema, type JSONContent } from '@tiptap/core';
import { Code } from '@tiptap/extension-code';
import { Node as DocumentNode } from '@tiptap/pm/model';
import StarterKit from '@tiptap/starter-kit';
import createMarkdownIt, {
  type Env,
  type MarkdownIt,
  type Token as MarkdownToken,
} from 'markdown-it';
import { MarkdownParser, MarkdownSerializer } from 'prosemirror-markdown';
import { writeInline } from './inline';
import { tidy } from './tidy';

/**
 * Release notes are stored and sent to applications as Markdown (ADR 0025).
 * This module turns them into what the formatted editor edits and back, and
 * says when that would lose something.
 */

/**
 * The only addresses a link in release notes may have. Spaces, quotes, angle
 * brackets and backslashes would end or change the link in Markdown.
 */
export function isLinkAddress(address: string): boolean {
  return /^(https?:\/\/[^\s/<>"\\][^\s<>"\\]*|mailto:[^\s@<>"\\]+@[^\s@<>"\\]+)$/i.test(address);
}

/** What a person typed as an address, completed and encoded, or `null`. */
export function toLinkAddress(typed: string): string | null {
  const address = typed.trim();
  if (/^[^\s@/:]+@[^\s@/:]+\.[^\s@/:]+$/.test(address)) return checked(`mailto:${address}`);
  if (/^(https?:|mailto:)/i.test(address)) return checked(address);
  return /^[^\s@/:]+\.[^\s@/:]+(:\d+)?([/?#]|$)/.test(address)
    ? checked(`https://${address}`)
    : null;
}

/** Encodes what an address must not contain, but not in the host. */
function checked(address: string): string | null {
  const host = /^[a-z]+:(?:\/\/[^/?#]*)?/i.exec(address)?.[0] ?? '';
  const rest = address.slice(host.length).replace(/[\s<>"\\]/g, encodeURIComponent);
  return isLinkAddress(host + rest) ? host + rest : null;
}

export const notesExtensions = [
  StarterKit.configure({
    code: false,
    // Markdown has no underline, and a trailing empty line is not content.
    underline: false,
    trailingNode: false,
    link: {
      openOnClick: false,
      defaultProtocol: 'https',
      isAllowedUri: isLinkAddress,
      shouldAutoLink: isLinkAddress,
      HTMLAttributes: { rel: 'noopener noreferrer nofollow', target: '_blank' },
    },
  }),
  // Bold or linked code is common in notes; Tiptap allows neither. The low
  // priority makes code the innermost mark, which Markdown needs.
  Code.extend({ excludes: 'code', priority: 1 }),
];

const schema = getSchema(notesExtensions);

/** Levels of lists and quotes that are read; what is deeper is left out. */
const MAX_DEPTH = 100;

/** Complete addresses become links; `README.md` or `example.com` do not. */
function markdownIt(options: { html: boolean }): MarkdownIt {
  const markdown = createMarkdownIt({ ...options, linkify: true, maxNesting: MAX_DEPTH });
  markdown.linkify.set({ fuzzyLink: false, fuzzyEmail: false, fuzzyIP: false });
  return markdown;
}

/** Reads notes for this dashboard: HTML is text, and so are other links. */
export const notesMarkdown = markdownIt({ html: false });
notesMarkdown.validateLink = isLinkAddress;

/** Reads notes as an application may do it, to see what would change there. */
const otherReader = markdownIt({ html: true });

const readWith = (markdown: MarkdownIt) =>
  new MarkdownParser(schema, markdown, {
    paragraph: { block: 'paragraph' },
    heading: { block: 'heading', getAttrs: (token) => ({ level: Number(token.tag.slice(1)) }) },
    bullet_list: { block: 'bulletList' },
    ordered_list: {
      block: 'orderedList',
      getAttrs: (token) => ({ start: Number(token.attrGet('start') ?? 1) }),
    },
    list_item: { block: 'listItem' },
    blockquote: { block: 'blockquote' },
    code_block: { block: 'codeBlock', noCloseToken: true },
    fence: {
      block: 'codeBlock',
      getAttrs: (token) => ({ language: token.info.trim() || null }),
      noCloseToken: true,
    },
    hr: { node: 'horizontalRule' },
    hardbreak: { node: 'hardBreak' },
    em: { mark: 'italic' },
    strong: { mark: 'bold' },
    s: { mark: 'strike' },
    link: {
      mark: 'link',
      getAttrs: (token) => ({ href: token.attrGet('href'), title: token.attrGet('title') }),
    },
    code_inline: { mark: 'code', noCloseToken: true },
  });
const parser = readWith(notesMarkdown);
const otherParser = readWith(otherReader);

/**
 * Whether every second list in a row of lists of one kind. It gets another
 * mark, or Markdown would read them as one list.
 */
function followsSameList(parent: DocumentNode, index: number): boolean {
  let before = index;
  while (before > 0 && parent.child(before - 1).type === parent.child(index).type) before -= 1;
  return (index - before) % 2 === 1;
}

const isEmptyParagraph = (node: DocumentNode): boolean =>
  node.type.name === 'paragraph' && node.childCount === 0;

/** Text in the first way that is read as it is meant. */
function writeText(node: DocumentNode): string {
  const usual = writeInline(node, '*');
  if (!/[*]{3}/.test(usual)) return usual;
  const wanted = JSON.stringify(essence(node.toJSON() as JSONContent));
  const reads = (text: string) => {
    const heading = node.type.name === 'heading' ? `${'#'.repeat(Number(node.attrs.level))} ` : '';
    return JSON.stringify(
      essence(parser.parse(heading + text).firstChild?.toJSON() as JSONContent),
    );
  };
  if (reads(usual) === wanted) return usual;
  const other = writeInline(node, '_');
  return reads(other) === wanted ? other : usual;
}

const serializer = new MarkdownSerializer(
  {
    paragraph: (state, node) => {
      state.text(writeText(node), false);
      state.closeBlock(node);
    },
    heading: (state, node) => {
      state.write(`${'#'.repeat(Number(node.attrs.level))} ${writeText(node)}`);
      state.closeBlock(node);
    },
    bulletList: (state, node, parent, index) => {
      const mark = followsSameList(parent, index) ? '* ' : '- ';
      state.renderList(node, '  ', () => mark);
    },
    orderedList: (state, node, parent, index) => {
      const mark = followsSameList(parent, index) ? ')' : '.';
      const start = Number(node.attrs.start ?? 1);
      const width = String(start + node.childCount - 1).length + 2;
      // Right below text, only a list that begins with 1 is read as one.
      if (start !== 1 && index > 0) state.write();
      state.renderList(node, ' '.repeat(width), (i) => `${start + i}${mark} `.padEnd(width));
    },
    listItem: (state, node) =>
      node.forEach((child, _offset, index) => {
        // An item may begin with code or another list, but not with nothing.
        const skipped = index === 0 && node.childCount > 1 && isEmptyParagraph(child);
        if (!skipped) state.render(child, node, index);
      }),
    blockquote: (state, node) => state.wrapBlock('> ', null, node, () => state.renderContent(node)),
    codeBlock: (state, node) => {
      const longest = Math.max(2, ...(node.textContent.match(/`+/g) ?? []).map((t) => t.length));
      const fence = '`'.repeat(longest + 1);
      state.write(`${fence}${String(node.attrs.language ?? '').replace(/[`\r\n]/g, '')}\n`);
      state.text(node.textContent, false);
      state.write('\n');
      state.write(fence);
      state.closeBlock(node);
    },
    horizontalRule: (state, node, parent) => {
      // `- ---` would be a line and not a list item with one.
      state.write(parent.type.name === 'listItem' ? '___' : '---');
      state.closeBlock(node);
    },
  },
  {},
);

/** The document as Markdown, without what is not content there (see `tidy`). */
export function toMarkdown(document: JSONContent): string {
  const content = tidy(document);
  if (!content) return '';
  return serializer
    .serialize(DocumentNode.fromJSON(schema, content), { tightLists: true })
    .replace(/^\n+|\n+$/g, '');
}

export function fromMarkdown(markdown: string): JSONContent {
  return parser.parse(markdown).toJSON() as JSONContent;
}

/**
 * What a document says, without how it was written: text with its marks in any
 * order, and the structure around it. Spaces count as unmarked, as nobody sees
 * whether they are bold. An address that is shown as it is counts as text,
 * because readers make links of those anyway.
 */
function essence(node: JSONContent): unknown {
  const { type, attrs, content = [] } = node;
  const parts: unknown[] = [];
  let run = { text: '', marks: '' };
  const add = (text: string, marks: string[]) => {
    const key = marks.sort().join('\n');
    if (parts.at(-1) === run && run.marks === key) {
      run.text += text;
    } else {
      run = { text, marks: key };
      parts.push(run);
    }
  };
  for (const child of content) {
    if (child.type !== 'text') {
      parts.push(essence(child));
      continue;
    }
    const text = child.text ?? '';
    const names = (child.marks ?? []).map((mark) => mark.type);
    const link = child.marks?.find((mark) => mark.type === 'link')?.attrs;
    const href = notesMarkdown.normalizeLink(String(link?.href ?? ''));
    const shown = !link || href === notesMarkdown.normalizeLink(text);
    const linked = shown ? [] : [`link ${href} ${String(link.title ?? '')}`];
    const emphasis = names.filter((name) => name !== 'link');
    if (emphasis.length === 0 || names.includes('code')) {
      add(text, [...linked, ...emphasis]);
    } else {
      for (const piece of text.match(/\s+|\S+/g) ?? []) {
        add(piece, /\S/.test(piece) ? [...linked, ...emphasis] : linked);
      }
    }
  }
  const start = type === 'orderedList' ? Number(attrs?.start ?? 1) : null;
  return [type, attrs?.level ?? start ?? attrs?.language ?? null, parts];
}

/**
 * Whether the Markdown written for a document says the same. It should; this
 * is for what nobody thought of, so that it is seen before it is saved.
 */
export function saysTheSame(document: JSONContent, markdown: string): boolean {
  const content = tidy(document);
  if (!content) return markdown === '';
  try {
    return JSON.stringify(essence(content)) === JSON.stringify(essence(fromMarkdown(markdown)));
  } catch {
    return false;
  }
}

/** Markdown readers stop at some depth and leave the rest out. */
export const isTooDeep = (tokens: MarkdownToken[]): boolean =>
  tokens.some((token) => token.level >= MAX_DEPTH - 1);

/** Text without code and escaped characters, which mean only themselves. */
const prose = (token: MarkdownToken): string =>
  token.type === 'inline'
    ? token.content.replace(/\\[\s\S]|(?<!`)(`+)(?!`)[\s\S]*?[^`]\1(?!`)/g, ' ')
    : '';

/**
 * What in these notes the formatted editor cannot keep, or `null`. Whatever
 * is not known by name is found by comparing: the notes must say the same
 * after going through the editor, also to readers other than this dashboard.
 */
export function notFormattable(markdown: string): string | null {
  const env: Env = {};
  const blocks = otherReader.parse(markdown, env);
  const inline = blocks.flatMap((token) => token.children ?? []);
  const has = (...types: string[]) => [...blocks, ...inline].some((t) => types.includes(t.type));
  const taskList = blocks.some(
    (token, index) =>
      /^\[[ x]\]\s/i.test(token.type === 'inline' ? token.content : '') &&
      blocks[index - 2]?.type === 'list_item_open',
  );
  const linked = new Set(inline.map((token) => token.attrGet('href')));
  if (has('table_open')) return 'a table';
  if (has('image')) return 'an image';
  if (has('html_block', 'html_inline')) return 'HTML';
  if (taskList) return 'a task list';
  if (blocks.some((token) => /\[\^[^[\]\s]+\]/.test(prose(token)))) return 'a footnote';
  if (Object.values(env.references ?? {}).some(({ href }) => !linked.has(href))) {
    return 'an address that no link uses';
  }
  if (isTooDeep(blocks)) return 'too many levels of lists or quotes';
  // Some readers strike out ~this~ too.
  const single = /(?:^|[^~])~(?![~\s])[^~]*[^~\s]~(?!~)/;
  if (blocks.some((token) => single.test(prose(token)))) return 'text between single tildes';
  try {
    const written = toMarkdown(fromMarkdown(markdown));
    const say = (text: string) =>
      JSON.stringify(essence(otherParser.parse(text).toJSON() as JSONContent));
    if (say(written) === say(markdown)) return null;
  } catch {
    // Not a document the editor can hold.
  }
  return 'formatting that the editor does not know';
}
