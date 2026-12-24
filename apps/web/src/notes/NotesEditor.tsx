import {
  Box,
  Button,
  ButtonBase,
  InputBase,
  Popover,
  Stack,
  Tooltip,
  Typography,
} from '@mui/material';
import { Placeholder } from '@tiptap/extensions';
import { EditorContent, useEditor, useEditorState, type Editor } from '@tiptap/react';
import {
  Bold,
  Code,
  Heading2,
  Heading3,
  Info,
  Italic,
  Link,
  List,
  ListOrdered,
  Redo2,
  Undo2,
  type LucideIcon,
} from 'lucide-react';
import { useEffect, useId, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react';
import { Segmented } from '../components/ui';
import { tokens } from '../theme';
import {
  fromMarkdown,
  notFormattable,
  notesExtensions,
  saysTheSame,
  toLinkAddress,
  toMarkdown,
} from './markdown';
import { notesSx } from './NotesView';

type Mode = 'formatted' | 'markdown';

const MODES: { value: Mode; label: string }[] = [
  { value: 'formatted', label: 'Formatted' },
  { value: 'markdown', label: 'Markdown' },
];
const CTRL = /mac|iphone|ipad/i.test(navigator.platform) ? '⌘' : 'Ctrl+';

const editorExtensions = [
  ...notesExtensions,
  Placeholder.configure({ placeholder: 'What is new, what is fixed, what to watch out for' }),
];

interface Tool {
  icon: LucideIcon;
  label: string;
  active?: boolean;
  disabled?: boolean;
  run: () => void;
}

function ToolButton({ icon: Icon, label, active, disabled, run }: Tool) {
  return (
    <Tooltip title={label} disableInteractive>
      {/* A disabled button gives the tooltip nothing to listen to. */}
      <span>
        <ButtonBase
          aria-label={label}
          aria-pressed={active}
          disabled={disabled}
          // The text keeps its selection.
          onMouseDown={(event) => event.preventDefault()}
          onClick={run}
          sx={{
            width: 30,
            height: 30,
            color: active ? tokens.accent : tokens.textSecondary,
            bgcolor: active ? tokens.accentSoft : 'transparent',
            opacity: disabled ? 0.35 : 1,
            '&:hover': { bgcolor: active ? tokens.accentSoft : tokens.surfaceSunken },
            '&.Mui-focusVisible': { outline: `2px solid ${tokens.accent}`, outlineOffset: -2 },
          }}
        >
          <Icon size={16} />
        </ButtonBase>
      </span>
    </Tooltip>
  );
}

/** Buttons in groups, all of them off in Markdown mode, which has no editor. */
function Toolbar({
  editor,
  disabled,
  onLink,
  children,
}: {
  editor: Editor | null;
  disabled: boolean;
  onLink: () => void;
  children: ReactNode;
}) {
  const on = useEditorState({
    editor,
    selector: ({ editor: current }) => ({
      h2: current?.isActive('heading', { level: 2 }) ?? false,
      h3: current?.isActive('heading', { level: 3 }) ?? false,
      bold: current?.isActive('bold') ?? false,
      italic: current?.isActive('italic') ?? false,
      code: current?.isActive('code') ?? false,
      bullets: current?.isActive('bulletList') ?? false,
      numbers: current?.isActive('orderedList') ?? false,
      link: current?.isActive('link') ?? false,
      undo: current?.can().undo() ?? false,
      redo: current?.can().redo() ?? false,
    }),
  });
  const chain = () => editor?.chain().focus();
  const groups: Tool[][] = [
    [
      {
        icon: Heading2,
        label: 'Heading',
        active: on?.h2,
        run: () => chain()?.toggleHeading({ level: 2 }).run(),
      },
      {
        icon: Heading3,
        label: 'Smaller heading',
        active: on?.h3,
        run: () => chain()?.toggleHeading({ level: 3 }).run(),
      },
    ],
    [
      {
        icon: Bold,
        label: `Bold (${CTRL}B)`,
        active: on?.bold,
        run: () => chain()?.toggleBold().run(),
      },
      {
        icon: Italic,
        label: `Italic (${CTRL}I)`,
        active: on?.italic,
        run: () => chain()?.toggleItalic().run(),
      },
      {
        icon: Code,
        label: `Code (${CTRL}E)`,
        active: on?.code,
        run: () => chain()?.toggleCode().run(),
      },
    ],
    [
      {
        icon: List,
        label: 'Bulleted list',
        active: on?.bullets,
        run: () => chain()?.toggleBulletList().run(),
      },
      {
        icon: ListOrdered,
        label: 'Numbered list',
        active: on?.numbers,
        run: () => chain()?.toggleOrderedList().run(),
      },
    ],
    [{ icon: Link, label: `Link (${CTRL}K)`, active: on?.link, run: onLink }],
    [
      {
        icon: Undo2,
        label: `Undo (${CTRL}Z)`,
        disabled: !on?.undo,
        run: () => chain()?.undo().run(),
      },
      { icon: Redo2, label: 'Redo', disabled: !on?.redo, run: () => chain()?.redo().run() },
    ],
  ];
  return (
    <Stack
      direction="row"
      sx={{
        alignItems: 'center',
        flexWrap: 'wrap',
        minHeight: 44,
        px: 1,
        bgcolor: tokens.surfaceHeader,
        borderBottom: `1px solid ${tokens.border}`,
      }}
    >
      <Stack direction="row" role="toolbar" aria-label="Formatting" sx={{ alignItems: 'center' }}>
        {groups.map((group, index) => (
          <Stack
            key={group[0]?.label}
            direction="row"
            spacing={0.25}
            sx={
              index > 0
                ? { ml: 0.75, pl: 0.75, borderLeft: `1px solid ${tokens.borderStrong}` }
                : undefined
            }
          >
            {group.map((tool) => (
              <ToolButton key={tool.label} {...tool} disabled={disabled || tool.disabled} />
            ))}
          </Stack>
        ))}
      </Stack>
      <Box sx={{ flexGrow: 1 }} />
      {children}
    </Stack>
  );
}

interface LinkDraft {
  top: number;
  left: number;
  address: string;
}

/** Ctrl+K or ⌘K, also where that key types another letter, as `л` in Ukrainian. */
const isLinkShortcut = (event: KeyboardEvent): boolean =>
  (event.ctrlKey || event.metaKey) &&
  (/^[a-z]$/i.test(event.key) ? event.key.toLowerCase() === 'k' : event.code === 'KeyK');

/**
 * Instead of `autoFocus`: until a dialog or popover counts as open, it or the
 * one behind it takes the focus away again.
 */
function useFocusOnOpen<T extends HTMLElement>(
  target: RefObject<T | null>,
  then?: (element: T) => void,
) {
  const after = useRef(then);
  useEffect(() => {
    const next = requestAnimationFrame(() => {
      if (!target.current) return;
      target.current.focus();
      after.current?.(target.current);
    });
    return () => cancelAnimationFrame(next);
  }, [target]);
}

function LinkForm({
  initial,
  onApply,
}: {
  initial: string;
  /** Gets a checked address, or `null` to remove the link. */
  onApply: (address: string | null, typed: string) => void;
}) {
  const [address, setAddress] = useState(initial);
  const [refused, setRefused] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  useFocusOnOpen(input, (field) => field.select());
  const apply = () => {
    const checked = toLinkAddress(address);
    if (checked === null && address.trim() !== '') {
      setRefused(true);
    } else {
      onApply(checked, address.trim());
    }
  };
  return (
    <>
      <Stack
        direction="row"
        spacing={1}
        component="form"
        onSubmit={(event) => {
          event.preventDefault();
          apply();
        }}
        sx={{ alignItems: 'center', pl: 1.25, pr: 0.75, py: 0.75 }}
      >
        <InputBase
          inputRef={input}
          fullWidth
          value={address}
          placeholder="https://"
          error={refused}
          inputProps={{ 'aria-label': 'Link address', 'aria-invalid': refused }}
          onChange={(event) => {
            setAddress(event.target.value);
            setRefused(false);
          }}
          sx={{ fontFamily: tokens.fontData, fontSize: 12 }}
        />
        <Button type="submit" size="small" variant="contained">
          Apply
        </Button>
      </Stack>
      {refused && (
        <Typography role="alert" sx={{ px: 1.25, pb: 1, fontSize: 11, color: tokens.danger }}>
          Enter a web address (https or http) or an email address.
        </Typography>
      )}
    </>
  );
}

const frame = (invalid: boolean, short: boolean) => ({
  display: 'flex',
  flexDirection: 'column',
  height: short ? 'min(250px, 35vh)' : 'min(360px, 50vh)',
  bgcolor: tokens.surface,
  border: `1px solid ${invalid ? tokens.danger : tokens.borderStrong}`,
  '&:focus-within': { borderColor: invalid ? tokens.danger : tokens.accent },
});

function FormattedEditor({
  markdown,
  onChange,
  labelId,
  invalid,
  short,
  readOnly,
  switcher,
}: {
  /** Read once, when the editor opens. */
  markdown: string;
  /** `exact` says whether the Markdown says the same as the editor shows. */
  onChange: (markdown: string, exact: boolean) => void;
  labelId: string;
  invalid: boolean;
  short: boolean;
  readOnly: boolean;
  switcher: ReactNode;
}) {
  const [link, setLink] = useState<LinkDraft | null>(null);
  const openLink = useRef<() => void>(() => undefined);
  const editor = useEditor({
    extensions: editorExtensions,
    content: fromMarkdown(markdown),
    autofocus: 'end',
    shouldRerenderOnTransaction: false,
    editorProps: {
      attributes: { role: 'textbox', 'aria-multiline': 'true', 'aria-labelledby': labelId },
      handleKeyDown: (_view, event) => {
        if (!isLinkShortcut(event)) return false;
        event.preventDefault();
        openLink.current();
        return true;
      },
    },
    onUpdate: ({ editor: current }) => {
      const document = current.getJSON();
      const written = toMarkdown(document);
      onChange(written, saysTheSame(document, written));
    },
  });
  useEffect(() => {
    editor.setEditable(!readOnly, false);
  }, [editor, readOnly]);
  openLink.current = () => {
    const place = editor.view.coordsAtPos(editor.state.selection.to);
    const { href } = editor.getAttributes('link');
    setLink({
      top: place.bottom,
      left: place.left,
      address: typeof href === 'string' ? href : '',
    });
  };
  const applyLink = (address: string | null, typed: string) => {
    setLink(null);
    const chain = editor.chain().focus();
    if (editor.isActive('link')) chain.extendMarkRange('link');
    if (address === null) {
      chain.unsetLink().run();
    } else if (editor.state.selection.empty && !editor.isActive('link')) {
      const mark = { type: 'link', attrs: { href: address } };
      chain
        .insertContent({ type: 'text', text: typed, marks: [mark] })
        .unsetMark('link')
        .run();
    } else {
      chain.setLink({ href: address }).run();
    }
  };
  return (
    <Box sx={frame(invalid, short)}>
      <Toolbar editor={editor} disabled={readOnly} onLink={() => openLink.current()}>
        {switcher}
      </Toolbar>
      <Box
        component={EditorContent}
        editor={editor}
        sx={{
          flexGrow: 1,
          minHeight: 0,
          overflowY: 'auto',
          display: 'flex',
          flexDirection: 'column',
          '& .ProseMirror': { ...notesSx, flexGrow: 1, px: 2.25, py: 2, outline: 'none' },
          '& .is-editor-empty:first-of-type::before': {
            content: 'attr(data-placeholder)',
            color: tokens.textTertiary,
            float: 'left',
            height: 0,
            pointerEvents: 'none',
          },
        }}
      />
      {link && (
        <Popover
          open
          onClose={() => {
            setLink(null);
            editor.commands.focus();
          }}
          anchorReference="anchorPosition"
          anchorPosition={{ top: link.top + 6, left: link.left }}
          slotProps={{ paper: { sx: { width: 380, border: `1px solid ${tokens.borderStrong}` } } }}
        >
          <LinkForm initial={link.address} onApply={applyLink} />
        </Popover>
      )}
    </Box>
  );
}

function MarkdownSource({
  value,
  onChange,
  labelId,
  invalid,
  short,
  readOnly,
  switcher,
}: {
  value: string;
  onChange: (markdown: string) => void;
  labelId: string;
  invalid: boolean;
  short: boolean;
  readOnly: boolean;
  switcher: ReactNode;
}) {
  const area = useRef<HTMLTextAreaElement>(null);
  // At the end, like the formatted editor.
  useFocusOnOpen(area, (field) => field.setSelectionRange(field.value.length, field.value.length));
  return (
    <Box sx={frame(invalid, short)}>
      <Toolbar editor={null} disabled onLink={() => undefined}>
        {switcher}
      </Toolbar>
      <Box
        component="textarea"
        ref={area}
        aria-labelledby={labelId}
        aria-invalid={invalid}
        readOnly={readOnly}
        value={value}
        onChange={(event) => onChange(event.currentTarget.value)}
        sx={{
          flexGrow: 1,
          resize: 'none',
          border: 0,
          outline: 'none',
          px: 2.25,
          py: 2,
          bgcolor: 'transparent',
          color: tokens.ink,
          fontFamily: tokens.fontData,
          fontSize: 12,
          lineHeight: 1.6,
        }}
      />
    </Box>
  );
}

/**
 * Edits release notes as formatted text or as their Markdown source. Notes
 * that the formatted editor cannot keep stay in Markdown mode, so that saving
 * never drops a part of them.
 */
export function NotesEditor({
  label,
  value,
  onChange,
  invalid = false,
  short = false,
  readOnly = false,
}: {
  label: string;
  value: string;
  onChange: (markdown: string) => void;
  invalid?: boolean;
  /** Leaves room for something else in the dialog. */
  short?: boolean;
  readOnly?: boolean;
}) {
  const labelId = useId();
  const [mode, setMode] = useState<Mode>(() => (notFormattable(value) ? 'markdown' : 'formatted'));
  const [exact, setExact] = useState(true);
  const problem = useMemo(
    () => (mode === 'markdown' ? notFormattable(value) : null),
    [mode, value],
  );
  const notice =
    problem !== null
      ? `These notes contain ${problem}, which can only be edited as Markdown.`
      : mode === 'formatted' && !exact
        ? 'Some of this cannot be written exactly in Markdown. Switch to Markdown to see what will be saved.'
        : null;
  const switcher = (
    <Segmented
      label="Editing mode"
      options={MODES.map((option) => ({
        ...option,
        disabled: readOnly || (option.value === 'formatted' && problem !== null),
      }))}
      value={mode}
      onChange={(next) => {
        setMode(next);
        setExact(true);
      }}
    />
  );
  return (
    <Stack spacing={0.75}>
      {notice !== null && (
        <Stack
          direction="row"
          spacing={1.25}
          role="status"
          sx={{ px: 1.5, py: 1.25, mb: 0.75, bgcolor: tokens.warningSoft, color: '#6B4500' }}
        >
          <Info size={16} color={tokens.warning} style={{ flexShrink: 0 }} />
          <Typography sx={{ fontSize: 12, lineHeight: 1.45 }}>{notice}</Typography>
        </Stack>
      )}
      <Typography id={labelId} sx={{ fontSize: 12, fontWeight: 500, color: tokens.textSecondary }}>
        {label}
      </Typography>
      {mode === 'formatted' ? (
        <FormattedEditor
          markdown={value}
          onChange={(markdown, isExact) => {
            onChange(markdown);
            setExact(isExact);
          }}
          labelId={labelId}
          invalid={invalid}
          short={short}
          readOnly={readOnly}
          switcher={switcher}
        />
      ) : (
        <MarkdownSource
          value={value}
          onChange={onChange}
          labelId={labelId}
          invalid={invalid}
          short={short}
          readOnly={readOnly}
          switcher={switcher}
        />
      )}
    </Stack>
  );
}
