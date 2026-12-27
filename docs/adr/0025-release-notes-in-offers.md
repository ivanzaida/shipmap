# ADR 0025: Release notes in update offers

- **Status:** Accepted
- **Date:** 2026-12-24
- **Refines:** ADR 0009 (manifest v1), ADR 0010 (client trust)

## Context

Publishers can attach notes to a release (up to 20,000 characters, fixed once it
is published), and Shipmap stored them. No client got them, so an application that
wanted to say what an update changes had to fetch the text from elsewhere.

## Decision

- **An update offer carries the notes of the offered release** as `notes`, in
  the answer to `/v1/client/updates/check` only. An empty string means that
  there are none. Older SDKs ignore the field.
- **The SDK returns them unchanged** with `UpdateOffer::notes()`, or `None` for
  empty notes and for servers that do not send any. It neither parses nor
  renders them. Markdown is a convention, not a rule the server checks.
- **They are not signed.** Manifest v1 has a fixed set of fields that older
  clients verify strictly, so notes cannot be added to it. The SDK says so, and
  asks applications to show the text without HTML, scripts or remote images
  and to decide nothing by it.
- **The CLI reads them from a file:**
  `shipmap release create --notes-file CHANGES.md`, next to `--notes "text"`.
- **An edit can name the notes it started from** with `expectedNotesSha256`,
  which every release carries as `notesSha256`. When others were saved since, the
  API overwrites nothing and answers 409 `notes_changed` with what is saved now.
  The field is optional, because callers written before do not send it. The
  dashboard always sends it, shows both texts and asks which one stays.
- **The dashboard edits a draft's notes as formatted text** (Tiptap) and stores
  Markdown. Notes that the editor cannot keep, such as a table, an image or
  HTML, open as Markdown source instead. This is decided by comparing: the
  notes have to say the same after going through the editor. The other way
  round, what the editor writes is read back and compared on every change, and
  the dialog says so when Markdown cannot express it. Only what nobody sees is
  dropped silently: empty lines and items, and spaces at the ends of lines.
- **Unsaved text stays in the tab.** The dashboard keeps it in `sessionStorage`
  on every change and opens it again after a new sign-in or a reload. Only the
  account that wrote it gets it back; Sign out, another account and closing the
  tab remove it.
- **Shipmap writes the Markdown itself** (`apps/web/src/notes`), with
  `markdown-it` and `prosemirror-markdown` for reading and for the blocks.
  Tiptap's own Markdown support lost marks in numbered lists, and
  `prosemirror-markdown` puts spaces next to marks, as in `**C++** 17`.
- **Notes are shown with React elements** made from the parsed Markdown, never
  from HTML. Images are not loaded, and only `https`, `http` and `mailto`
  addresses become links.

## Consequences

- A compromised server can put a misleading text next to an update. It still
  cannot change the update, its version or its origin.
- Without `expectedNotesSha256`, two people who edit the notes of one draft at
  the same time overwrite each other: the last one to save wins. That concerns
  scripts that call the API; the CLI sets notes only when it creates a release.
- Notes are public to every installation that is offered the release. That
  includes notes written before this change, when nobody outside the
  organization could read them.
- An answer with an offer grows by the size of the notes. The largest still fits
  the SDK's default `max_response_size` of 1 MiB several times over; a host that
  set a much smaller limit has to leave room for them.
- Offers include an unsigned UTC `publishedAt` and an unsigned `history` of
  versions, publication times and notes. The offered release comes first,
  followed in descending SemVer order by approved, published releases above
  the installed version on the same application and channel with a finalized
  artifact for the same platform, architecture and package type. Withdrawn and
  revoked releases are excluded. Empty notes remain empty.
- The server drops the oldest entries first to keep at most 50 entries and
  fit the complete JSON response within 1 MiB. `historyTruncated` signals
  omissions. Clients with smaller limits may still reject the response.
  History never authorizes installation or changes signed head checks.

## Alternatives considered

- **A signed digest of the notes in a manifest v2:** the right place if notes
  ever carry decisions. Rejected for now: every client would need a new SDK
  before a publisher could use it.
- **A separate request for the notes:** it needs a second route and its own
  authorization to save a few kilobytes on answers that contain an offer.
- **Rendering Markdown in the SDK:** it has no UI and must not choose one.
