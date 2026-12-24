import type { JSONContent } from '@tiptap/core';

/**
 * Prepares a document of the editor for Markdown: leaves out what is not
 * content there, i.e. empty lines, items and boxes and spaces at the ends of
 * lines, and takes spaces out of the ends of bold text and the like.
 */

const EMPHASIS = new Set(['bold', 'italic', 'strike']);

type Marks = NonNullable<JSONContent['marks']>;
interface Run {
  text: string;
  marks: Marks;
}

const isCode = (run: Run): boolean => run.marks.some((mark) => mark.type === 'code');

/** `/ +$/` would take quadratic time where a text has many spaces inside. */
function withoutEndSpaces(text: string): string {
  let end = text.length;
  while (text[end - 1] === ' ') end -= 1;
  return text.slice(0, end);
}

/** The parts of one line, split where the characters' marks change. */
function tidyLine(runs: Run[]): Run[] {
  const line = runs
    .map((run) => ({ ...run, text: run.text.replace(/[\t\n\r]+/g, ' ') }))
    .filter((run) => run.text !== '');
  // Code keeps its spaces.
  for (let first = line[0]; first && !isCode(first); first = line[0]) {
    first.text = first.text.replace(/^ +/, '');
    if (first.text !== '') break;
    line.shift();
  }
  for (let last = line.at(-1); last && !isCode(last); last = line.at(-1)) {
    last.text = withoutEndSpaces(last.text);
    if (last.text !== '') break;
    line.pop();
  }
  return line;
}

/** Spaces at the ends of a mark are not marked: Markdown cannot say that they are. */
function unmarkSpaces(line: Run[]): Run[] {
  const pieces = line.flatMap((run) =>
    isCode(run)
      ? [run]
      : (run.text.match(/^\s+|\s+$|\S(?:.*\S)?/gsu) ?? []).map((text) => ({ ...run, text })),
  );
  const blank = (run: Run | undefined) => run !== undefined && !isCode(run) && !/\S/.test(run.text);
  const marked = (run: Run | undefined, type: string) =>
    run?.marks.some((mark) => mark.type === type) ?? false;
  for (const type of EMPHASIS) {
    for (let from = 0; from < pieces.length; from += 1) {
      if (!marked(pieces[from], type)) continue;
      let to = from;
      while (marked(pieces[to + 1], type)) to += 1;
      const unmark = (at: number) => {
        const piece = pieces[at];
        if (piece) piece.marks = piece.marks.filter((mark) => mark.type !== type);
      };
      for (let at = from; at <= to && blank(pieces[at]); at += 1) unmark(at);
      for (let at = to; at >= from && blank(pieces[at]); at -= 1) unmark(at);
      from = to;
    }
  }
  return pieces;
}

const tidyMarks = (marks: Marks): Marks =>
  marks.map((mark) =>
    mark.type === 'link' && typeof mark.attrs?.title === 'string'
      ? {
          ...mark,
          attrs: { ...mark.attrs, title: mark.attrs.title.replace(/\s+/g, ' ').trim() || null },
        }
      : mark,
  );

function tidyInline(content: JSONContent[], breaks: boolean): JSONContent[] {
  const lines: Run[][] = [[]];
  for (const node of content) {
    if (node.type === 'text') {
      lines.at(-1)?.push({ text: node.text ?? '', marks: tidyMarks(node.marks ?? []) });
    } else if (breaks) {
      lines.push([]);
    } else {
      lines.at(-1)?.push({ text: ' ', marks: [] });
    }
  }
  const tidied = lines.map((line) => unmarkSpaces(tidyLine(line)));
  while (tidied[0]?.length === 0) tidied.shift();
  while (tidied.at(-1)?.length === 0) tidied.pop();
  return tidied.flatMap((line, index) => [
    ...(index > 0 ? [{ type: 'hardBreak' }] : []),
    ...line.map((run) => ({ type: 'text', ...run })),
  ]);
}

/** The node without what is not content, or `null` when nothing is left. */
export function tidy(node: JSONContent): JSONContent | null {
  const children = node.content ?? [];
  switch (node.type) {
    case 'paragraph':
    case 'heading': {
      const content = tidyInline(children, node.type === 'paragraph');
      return content.length > 0 ? { ...node, content } : null;
    }
    case 'codeBlock':
      return children.length > 0 ? node : null;
    case 'horizontalRule':
      return node;
    default: {
      const content = children.map(tidy).filter((child) => child !== null);
      if (content.length === 0) return null;
      // The editor's items begin with a paragraph, if only an empty one.
      const needsParagraph = node.type === 'listItem' && content[0]?.type !== 'paragraph';
      return { ...node, content: needsParagraph ? [{ type: 'paragraph' }, ...content] : content };
    }
  }
}
