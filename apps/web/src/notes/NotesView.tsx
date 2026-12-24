import { Box } from '@mui/material';
import type { Token } from 'markdown-it';
import { createElement, type ReactNode } from 'react';
import { tokens } from '../theme';
import { isTooDeep, notesMarkdown } from './markdown';

/** How notes look, in the editor too. */
export const notesSx = {
  fontSize: 13,
  lineHeight: 1.5,
  color: tokens.ink,
  overflowWrap: 'anywhere',
  '& > :first-of-type': { mt: 0 },
  '& > :last-child': { mb: 0 },
  '& h1, & h2, & h3, & h4, & h5, & h6': { fontWeight: 600, lineHeight: 1.4, mt: 2, mb: 0.75 },
  '& h1': { fontSize: 18 },
  '& h2': { fontSize: 16 },
  '& h3': { fontSize: 14 },
  '& h4, & h5, & h6': { fontSize: 13 },
  '& p': { my: 1 },
  '& ul, & ol': { my: 1, pl: 2.75 },
  '& li': { my: 0.5 },
  '& li::marker': { color: tokens.textTertiary },
  '& li > p': { my: 0 },
  '& a': { color: tokens.accent },
  '& code': { fontFamily: tokens.fontData, fontSize: 12, bgcolor: tokens.surfaceSunken, px: 0.5 },
  '& pre': { m: 0, my: 1, p: 1.5, bgcolor: tokens.surfaceSunken, overflowX: 'auto' },
  '& pre code': { p: 0, bgcolor: 'transparent' },
  '& blockquote': {
    m: 0,
    my: 1,
    pl: 1.5,
    borderLeft: `2px solid ${tokens.borderStrong}`,
    color: tokens.textSecondary,
  },
  '& hr': { border: 0, borderTop: `1px solid ${tokens.border}`, my: 2 },
  '& table': { borderCollapse: 'collapse', my: 1 },
  '& th, & td': { border: `1px solid ${tokens.border}`, px: 1, py: 0.5, textAlign: 'left' },
} as const;

/** The React element for one Markdown element, with only the attributes it needs. */
function element(token: Token, key: number, children: ReactNode[]): ReactNode {
  if (token.hidden) return children;
  const props =
    token.tag === 'a'
      ? {
          href: token.attrGet('href') ?? undefined,
          title: token.attrGet('title') ?? undefined,
          target: '_blank',
          rel: 'noopener noreferrer nofollow',
        }
      : token.tag === 'ol'
        ? { start: Number(token.attrGet('start') ?? 1) }
        : {};
  return createElement(token.tag, { ...props, key }, ...children);
}

function leaf(token: Token, key: number): ReactNode {
  switch (token.type) {
    case 'inline':
      return elements(token.children ?? []);
    case 'code_inline':
      return <code key={key}>{token.content}</code>;
    case 'fence':
    case 'code_block':
      return (
        <pre key={key}>
          <code>{token.content}</code>
        </pre>
      );
    case 'softbreak':
      return ' ';
    case 'hardbreak':
      return <br key={key} />;
    case 'hr':
      return <hr key={key} />;
    case 'image':
      // Loading it would tell another server who reads the notes.
      return `[image: ${token.content || String(token.attrGet('src'))}]`;
    default:
      return token.content;
  }
}

/** Elements made by React and never from HTML text, so notes cannot add any. */
function elements(all: Token[]): ReactNode[] {
  const root: ReactNode[] = [];
  const open: { token: Token; parent: ReactNode[] }[] = [];
  let current = root;
  all.forEach((token, key) => {
    if (token.nesting === 1) {
      open.push({ token, parent: current });
      current = [];
    } else if (token.nesting === -1) {
      const start = open.pop();
      if (!start) return;
      start.parent.push(element(start.token, key, current));
      current = start.parent;
    } else {
      current.push(leaf(token, key));
    }
  });
  return root;
}

export function renderNotes(markdown: string): ReactNode[] {
  const parsed = notesMarkdown.parse(markdown, {});
  // What is nested too deeply would be missing, and nobody would know.
  if (isTooDeep(parsed)) return [<pre key="source">{markdown}</pre>];
  return elements(parsed);
}

/** Release notes as formatted text. HTML in them is shown as it is written. */
export function NotesView({ markdown }: { markdown: string }) {
  return <Box sx={notesSx}>{renderNotes(markdown)}</Box>;
}
