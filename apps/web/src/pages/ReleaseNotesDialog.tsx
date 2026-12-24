import {
  Box,
  Button,
  Dialog,
  DialogActions,
  DialogContent,
  Stack,
  Typography,
} from '@mui/material';
import {
  MAX_RELEASE_NOTES_LENGTH,
  NotesChangedDetailsSchema,
  ReleaseSchema,
  type NotesChangedDetails,
  type Release,
} from '@shipmap/contracts';
import { useQueryClient } from '@tanstack/react-query';
import { Check, CircleAlert, Copy, History, Lock, Users, type LucideIcon } from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';
import { ApiRequestError, api } from '../api/client';
import { useApiMutation } from '../components/mutation';
import { useToast } from '../components/toast';
import { Mono, formatCount } from '../components/ui';
import { NotesEditor } from '../notes/NotesEditor';
import { NotesView } from '../notes/NotesView';
import { dropUnsaved, keepUnsaved, type UnsavedNotes } from '../notes/unsaved';
import { tokens } from '../theme';

const formatMoment = (value: string): string =>
  new Date(value).toLocaleString(undefined, {
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  });

/** 14:32, with the day when it was not today. */
function formatSince(value: string): string {
  const moment = new Date(value);
  return moment.toDateString() === new Date().toDateString()
    ? moment.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })
    : formatMoment(value);
}

/** The notes someone else saved meanwhile, when that is why a save was refused. */
function changedNotes(error: unknown): NotesChangedDetails | null {
  if (!(error instanceof ApiRequestError) || error.code !== 'notes_changed') return null;
  const details = NotesChangedDetailsSchema.safeParse(error.details);
  return details.success ? details.data : null;
}

/** `navigator.clipboard` exists only over HTTPS and on localhost. */
async function copyText(text: string, near: HTMLElement): Promise<boolean> {
  if (navigator.clipboard) {
    return navigator.clipboard.writeText(text).then(
      () => true,
      () => false,
    );
  }
  const area = document.createElement('textarea');
  area.value = text;
  area.style.position = 'fixed';
  area.style.opacity = '0';
  // Inside the dialog, which keeps the focus to itself.
  near.after(area);
  area.select();
  const copied = document.execCommand('copy');
  area.remove();
  near.focus();
  return copied;
}

function CopyTextButton({ label, text }: { label: string; text: string }) {
  const [result, setResult] = useState<'copied' | 'failed' | null>(null);
  useEffect(() => {
    if (result === null) return undefined;
    const timer = setTimeout(() => setResult(null), 1500);
    return () => clearTimeout(timer);
  }, [result]);
  return (
    <Button
      variant="outlined"
      startIcon={result === 'copied' ? <Check /> : <Copy />}
      onClick={(event) => {
        void copyText(text, event.currentTarget).then((copied) =>
          setResult(copied ? 'copied' : 'failed'),
        );
      }}
    >
      {result === 'copied' ? 'Copied' : result === 'failed' ? 'Not copied' : label}
    </Button>
  );
}

function Notice({
  tone,
  icon: Icon,
  children,
}: {
  tone: 'warning' | 'danger';
  icon: LucideIcon;
  children: ReactNode;
}) {
  return (
    <Stack
      direction="row"
      spacing={1.25}
      role="alert"
      sx={{
        px: 1.75,
        py: 1.5,
        bgcolor: tone === 'warning' ? tokens.warningSoft : tokens.dangerSoft,
        color: tone === 'warning' ? '#6B4500' : '#7A211B',
      }}
    >
      <Icon size={16} color={tokens[tone]} style={{ flexShrink: 0 }} />
      <Typography sx={{ fontSize: 12, lineHeight: 1.45 }}>{children}</Typography>
    </Stack>
  );
}

function Shown({ markdown, maxHeight = '50vh' }: { markdown: string; maxHeight?: string }) {
  return (
    <Box
      // Reachable with the keyboard, because long notes scroll.
      tabIndex={0}
      sx={{
        border: `1px solid ${tokens.border}`,
        px: 2.5,
        py: 2.25,
        maxHeight,
        overflowY: 'auto',
      }}
    >
      {markdown.trim() === '' ? (
        <Typography sx={{ color: tokens.textTertiary }}>No notes</Typography>
      ) : (
        <NotesView markdown={markdown} />
      )}
    </Box>
  );
}

function Header({ release, summary }: { release: Release; summary: string }) {
  return (
    <Stack spacing={0.75} sx={{ px: 3.5, pt: 3, pb: 2 }}>
      <Typography id="release-notes-title" sx={{ fontSize: 18, fontWeight: 600 }}>
        Notes of {release.version}
      </Typography>
      <Typography sx={{ fontSize: 12, color: tokens.textSecondary }}>{summary}</Typography>
    </Stack>
  );
}

const Help = ({ children }: { children: ReactNode }) => (
  <Typography sx={{ fontSize: 11, lineHeight: 1.45, color: tokens.textTertiary }}>
    {children}
  </Typography>
);

function ViewNotes({ release, onClose }: { release: Release; onClose: () => void }) {
  return (
    <>
      <Header
        release={release}
        summary={
          release.publishedAt
            ? `Published ${formatMoment(release.publishedAt)} · the notes of a published release cannot be changed`
            : 'Draft'
        }
      />
      <DialogContent sx={{ pt: 0 }}>
        <Stack spacing={0.75}>
          <Shown markdown={release.notes} />
          <Help>
            Applications get the same text as Markdown with the update offer and decide how to show
            it.
          </Help>
        </Stack>
      </DialogContent>
      <DialogActions>
        <CopyTextButton label="Copy Markdown" text={release.notes} />
        <Button variant="outlined" onClick={onClose}>
          Close
        </Button>
      </DialogActions>
    </>
  );
}

/** The buttons, or in their place the question before unsaved text is lost. */
function Actions({
  asking,
  question,
  keep,
  onKeep,
  onDiscard,
  children,
}: {
  asking: boolean;
  question: string;
  /** The button that keeps the dialog open. */
  keep: string;
  onKeep: () => void;
  onDiscard: () => void;
  children: ReactNode;
}) {
  return (
    <DialogActions>
      {asking ? (
        <>
          <Typography role="alert" sx={{ flexGrow: 1, fontWeight: 500 }}>
            {question}
          </Typography>
          <Button variant="outlined" autoFocus onClick={onKeep}>
            {keep}
          </Button>
          <Button variant="contained" color="error" onClick={onDiscard}>
            Discard
          </Button>
        </>
      ) : (
        children
      )}
    </DialogActions>
  );
}

function EditNotes({
  release,
  unsaved,
  userId,
  onClose,
  onCancel,
  onChanged,
  asking,
  onKeep,
}: {
  release: Release;
  unsaved?: UnsavedNotes;
  userId: string;
  onClose: () => void;
  /** Closes the dialog, or asks first when there are unsaved changes. */
  onCancel: () => void;
  onChanged: (changed: boolean) => void;
  asking: boolean;
  /** The answer that keeps the dialog open. */
  onKeep: () => void;
}) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const [text, setText] = useState(unsaved?.notes ?? release.notes);
  /** The notes the text started from. */
  const [base] = useState(unsaved?.baseSha256 ?? release.notesSha256);
  /** What is saved now, as far as this dialog knows. Saving replaces that and nothing else. */
  const [current, setCurrent] = useState<NotesChangedDetails>(release);
  const conflict = current.notesSha256 !== base;
  const changed = text !== current.notes;
  const save = useApiMutation(
    (notes: string) =>
      api.patch(
        `/v1/releases/${release.id}`,
        { notes, expectedNotesSha256: current.notesSha256 },
        ReleaseSchema,
      ),
    [['releases', release.applicationId]],
    (saved) => {
      toast(`Notes of ${saved.version} ${saved.notes ? 'saved' : 'removed'}`);
      // Not what was written since, in a dialog opened after this one.
      dropUnsaved(saved.id, saved.notes);
      // Opened again before the list is loaded anew, the dialog must not show,
      // and then save, the text from before.
      queryClient.setQueryData<{ items: Release[] }>(
        ['releases', release.applicationId],
        (page) =>
          page && { ...page, items: page.items.map((r) => (r.id === saved.id ? saved : r)) },
      );
    },
  );
  useEffect(() => {
    if (!changed) return undefined;
    const ask = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener('beforeunload', ask);
    return () => window.removeEventListener('beforeunload', ask);
  }, [changed]);
  const tooMany = text.length - MAX_RELEASE_NOTES_LENGTH;
  const change = (notes: string) => {
    setText(notes);
    onChanged(notes !== current.notes);
    if (notes === current.notes) {
      dropUnsaved(release.id);
    } else {
      keepUnsaved({
        userId,
        applicationId: release.applicationId,
        releaseId: release.id,
        notes,
        baseSha256: base,
        writtenAt: new Date().toISOString(),
      });
    }
  };

  if (
    release.status !== 'draft' ||
    (save.error instanceof ApiRequestError && save.error.code === 'release_not_draft')
  ) {
    return (
      <>
        <Header release={release} summary="Published" />
        <DialogContent sx={{ pt: 0 }}>
          <Stack spacing={1.5}>
            <Notice tone="warning" icon={Lock}>
              {release.version} was published meanwhile, so its notes can no longer be changed. Your
              text was not saved.
            </Notice>
            <Box
              component="textarea"
              readOnly
              aria-label="Your text as Markdown"
              value={text}
              sx={{
                height: 'min(300px, 40vh)',
                resize: 'none',
                border: `1px solid ${tokens.border}`,
                px: 2.25,
                py: 2,
                color: tokens.ink,
                fontFamily: tokens.fontData,
                fontSize: 12,
                lineHeight: 1.6,
              }}
            />
          </Stack>
        </DialogContent>
        <Actions
          asking={asking}
          question="Close without your text?"
          keep="Go back"
          onKeep={onKeep}
          onDiscard={onClose}
        >
          <CopyTextButton label="Copy my text" text={text} />
          <Button variant="outlined" onClick={onClose}>
            Close
          </Button>
        </Actions>
      </>
    );
  }

  return (
    <>
      <Header
        release={release}
        summary="Draft · can be changed until your pipeline publishes the release"
      />
      <DialogContent sx={{ pt: 0 }}>
        <Stack spacing={0.75}>
          {save.error && !changedNotes(save.error) && (
            <Box sx={{ pb: 0.75 }}>
              <Notice tone="danger" icon={CircleAlert}>
                The notes were not saved: {save.error.message}. Your text is still here.
              </Notice>
            </Box>
          )}
          {unsaved && !conflict && (
            <Box sx={{ pb: 0.75 }}>
              <Notice tone="warning" icon={History}>
                This is your text from {formatSince(unsaved.writtenAt)}. It has not been saved yet.
              </Notice>
            </Box>
          )}
          {conflict && (
            // New for screen readers too when the notes change once more.
            <Stack key={current.notesSha256} spacing={0.75} sx={{ pb: 1.25 }}>
              <Box sx={{ pb: 1.25 }}>
                <Notice tone="warning" icon={Users}>
                  Someone else saved other notes while you were writing. Nothing has been
                  overwritten. Take over what you need, then choose which text stays.
                </Notice>
              </Box>
              <Typography sx={{ fontSize: 12, fontWeight: 500, color: tokens.textSecondary }}>
                Saved now
              </Typography>
              <Shown markdown={current.notes} maxHeight="min(160px, 22vh)" />
            </Stack>
          )}
          <NotesEditor
            label={conflict ? 'Your text' : 'What changed'}
            value={text}
            onChange={change}
            invalid={tooMany > 0}
            short={conflict}
            // What is typed now would not be in what is being saved.
            readOnly={save.isPending}
          />
          <Stack direction="row" spacing={3} sx={{ justifyContent: 'space-between' }}>
            {tooMany > 0 ? (
              <Typography role="alert" sx={{ fontSize: 11, color: tokens.danger }}>
                {formatCount(tooMany)} {tooMany === 1 ? 'character' : 'characters'} too many,
                counted as Markdown.
              </Typography>
            ) : (
              <Help>
                Applications get this text with the update offer. Everyone who is offered the update
                can read it.
              </Help>
            )}
            <Mono size={11} color={tooMany > 0 ? tokens.danger : tokens.textTertiary}>
              {formatCount(text.length)} / {formatCount(MAX_RELEASE_NOTES_LENGTH)}
            </Mono>
          </Stack>
        </Stack>
      </DialogContent>
      <Actions
        asking={asking}
        question={
          save.isPending
            ? 'Still saving. Close without knowing whether it worked?'
            : 'Discard your changes?'
        }
        keep={save.isPending ? 'Wait' : 'Keep editing'}
        onKeep={onKeep}
        onDiscard={onClose}
      >
        <Button variant="outlined" onClick={onCancel}>
          {conflict ? 'Keep the saved notes' : 'Cancel'}
        </Button>
        <Button
          variant="contained"
          disabled={!changed || tooMany > 0 || save.isPending}
          // Given here and not above, it is not called for a dialog that was
          // closed meanwhile, which could be another one by now.
          onClick={() =>
            save.mutate(text, {
              onSuccess: onClose,
              onError: (error) => setCurrent((known) => changedNotes(error) ?? known),
            })
          }
        >
          {save.isPending ? 'Saving…' : conflict ? 'Replace with my text' : 'Save notes'}
        </Button>
      </Actions>
    </>
  );
}

/**
 * The notes of a release: an editor for a draft, formatted text otherwise.
 * `release` is the one the dialog was opened with, so a refetch behind it
 * takes nothing from what is being written. With `unsaved`, it goes on with
 * text that was kept when the page went away.
 */
export default function ReleaseNotesDialog({
  release,
  unsaved,
  userId,
  canEdit,
  onClose,
}: {
  release: Release;
  unsaved?: UnsavedNotes;
  userId: string;
  canEdit: boolean;
  onClose: () => void;
}) {
  const [changed, setChanged] = useState(unsaved !== undefined);
  const [asking, setAsking] = useState(false);
  const editing = canEdit && (release.status === 'draft' || unsaved !== undefined);
  const close = () => {
    // Saved, or given up on purpose. When the page goes away, the text stays.
    if (editing) dropUnsaved(release.id);
    onClose();
  };
  const cancel = () => (changed ? setAsking(true) : close());
  return (
    <Dialog
      open
      onClose={cancel}
      maxWidth={false}
      aria-labelledby="release-notes-title"
      slotProps={{ paper: { sx: { width: 720 } } }}
    >
      {editing ? (
        <EditNotes
          release={release}
          unsaved={unsaved}
          userId={userId}
          onClose={close}
          onCancel={cancel}
          onChanged={setChanged}
          asking={asking}
          onKeep={() => setAsking(false)}
        />
      ) : (
        <ViewNotes release={release} onClose={close} />
      )}
    </Dialog>
  );
}
