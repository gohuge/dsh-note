# Markdown notes for DeepSeek Harness

[English](README.md) | [中文](README.zh.md)

A notes panel for the DeepSeek Harness (DSH) Web GUI. It lives in the right Sidebar: a **folder tree with search** on the left, and **one continuous editing surface** on the right — the shape Typora uses, not a stack of independent text boxes.

The stored document is always Markdown. Typing `# ` makes a heading, `- ` a list, `> ` a quote, `**x**` bold, `` `x` `` inline code; the markers are consumed as you type and the text underneath stays Markdown.

Notes are **not** grouped per Workspace — the folder tree classifies them — and a table gets a toolbar for adding and removing rows and columns.

Selecting across paragraphs, deleting a range, merging paragraphs with Backspace and undo are all the browser's own behaviour inside that surface — because nothing re-renders it while you type; the DOM is serialized back to Markdown and stored.

![A narrowed conversation on the left, the continuous note surface on the right](docs/preview.svg)

## Using it

1. Expand the right Sidebar → the **Notes** card. The Sidebar then shows the notes page: **a folder tree on the left, the editing surface on the right** (the conversation is pushed to the left; if the Sidebar was collapsed, opening notes expands it first).
2. **The tree**: folders nest to any depth and notes live in them (or at the top level). `⋯` at the end of a row holds that row's actions — new note here, new subfolder, rename, move to the top level, delete. Click a folder (or its caret) to fold it. **Drag** any row onto a folder to move it, or onto the empty area to move it to the top level. The number beside a folder counts the notes below it, subfolders included. **Deleting a folder never deletes writing**: its notes and subfolders move up to its parent.
3. **Search**: the field at the top of the tree filters every note by **body and title**, case-insensitively. A hit shows the folder it lives in (e.g. `Work / Deep`), and clicking it opens the note. `Esc` or `×` clears the field.
4. **Opening a note places the caret** — including an empty note — so you can type immediately. **Click anywhere** (including the empty space below the text) and write. Arrow keys, `Shift`+arrows, drag selection across paragraphs, `Ctrl/Cmd+A`, `Backspace`/`Delete` and `Ctrl/Cmd+Z` are native.
5. Markdown markers, converted as you finish typing them:
   - at the start of a line, `# ` to `###### ` → heading; `- ` / `* ` / `+ ` → bulleted list; `1. ` (or `1)`) → numbered list; `> ` → quote
   - `**bold**` → bold; `*italic*` → italic; `` `code` `` → inline code
6. `Enter` inside a list continues it; `Enter` on an empty item ends the list and returns to a paragraph.
7. **Right-click format menu** (the Typora-style one): bold, italic, inline code, link, heading 1–3, paragraph, bulleted list, numbered list, quote, code block, **table**, divider, clear formatting. A command applies to the current selection and returns you to the text.
   Shortcuts: `Ctrl/Cmd+B` bold, `+I` italic, `+K` link (opens a field, `Enter` confirms), `` +` `` inline code.
8. **Tables**: pick **Table** in the menu to insert a 2×2 table. **Once the caret is inside a table, a toolbar appears above it**: `+ Row`, `+ Column`, `− Row`, `− Column`, `Delete table`. Adding a row or column follows the cell the caret is in (adding a row from the header puts it at the top of the body). `Tab` / `Shift+Tab` walk the cells, and cells accept bold, inline code and links. A table always keeps a header: removing the last body row promotes the next one. In **Source** it is an ordinary pipe table (`| a | b |`), and column alignment written as `:---` / `:---:` / `---:` survives a round trip.
9. `Esc` closes the menu or leaves the surface; the **Live / Source** switch at the top shows the whole note as Markdown.
10. Deleting a note (the button turns into *Confirm delete*) continues with the most recently edited note; the arrow on the right collapses the notes; clicking the conversation collapses it too.

## Where the data lives

Only in **this browser's localStorage**: `dsh-notes/v2`, holding `{ version, folders, notes }` — both are flat arrays, and `parentId` / `folderId` carry the hierarchy. Display state (which note is open, which folders are folded, live or source) lives in `dsh-notes/ui/v2`.

**Notes are no longer grouped per Workspace**: every Workspace in this browser shares one notebook, and folders classify it.

Nothing is sent to the model, nothing is written to Workspace files, and nothing syncs to another device.

- **The previous version migrates itself**: if `dsh-notes/v1` (the per-Workspace layout) is still there, the first start flattens all of its notes into the top level and writes `v2`; the old key is kept for rollback.
- **Storage is always Markdown.** The editing surface is presentation; every input serializes the DOM back to Markdown (`domToMarkdown`) before storing, so **Source** shows exactly what is stored.
- A second tab of the same browser is followed through the `storage` event; while the surface is focused it is never overwritten (what you are typing wins).
- If a write fails (private mode, quota), the note falls back to an in-page copy and the footer says it will not survive a reload.

## How it works

- The surface is one `contenteditable`, and **React never renders its children**: each note mounts once, `markdownToHtml` writes `innerHTML`, and from then on the DOM belongs to the browser — typing only serializes DOM → Markdown. That is why selection, cross-paragraph deletion and undo stay native. (An earlier version let React own those children; every keystroke reconciled the DOM and the caret was lost.)
- On each `input` the marker rules run at the caret (a line-start marker becomes `h1..h6`/`ul`/`ol`/`blockquote`; a closed inline marker becomes `strong`/`em`/`code`), then the whole DOM is serialized back to Markdown.
- Paragraph boundaries are blank lines: two block elements serialize to `a\n\nb`, so `Enter` produces a real paragraph.
- Input-method composition skips the rules; paste takes `text/plain` only, so foreign HTML cannot enter the document; HTML is escaped and links are restricted to `http(s)`, `mailto`, `/` and `#`.
- The menu's commands use `execCommand` (`bold`, `italic`, `formatBlock`, `insertUnorderedList`, `insertHorizontalRule`, `insertHTML`, …), so they join the native undo stack; the DOM is serialized immediately afterwards. Menu items call `preventDefault` on `mousedown` so clicking one does not drop the text selection.
- The table toolbar does **not** use `execCommand`: it edits the DOM directly (adding and removing `td`/`th`, creating rows) and then serializes, because adding a column has to reach the same cell in every row, which a command-style API cannot express.
- Moves in the tree are cycle-checked: a folder cannot be dropped into itself or into one of its descendants.

## Layout

```
dsh-note/
├── package.json       # bundle manifest: exports / dsh.bundle / dsh.client
├── cordis.patch.yml   # patch: inserts the dsh-notes plugin row
├── index.js           # Host half (empty apply, registers no tools)
├── client.js          # Client half: tree, search, note page, DOM⇄Markdown, table commands, storage
├── locale/            # plugin page title, description, detail document
├── icon.svg           # plugin icon
└── docs/              # the detail page's single image
```

## Differences from Typora

1. **Markers are never shown back**: Typora and Obsidian reveal the `**`/`#` around the caret so you can edit it; here a marker is consumed as it is typed, so use **Source** to change raw Markdown.
2. **A smaller Markdown subset**: headings 1–6, paragraphs, single-level lists, quotes, dividers, fenced code, inline code, bold, italic, links, **pipe tables**. No task lists, images, nested lists, footnotes, math or Mermaid.
3. **The table toolbar is smaller than Typora's**: add/remove row and column, delete table — but no column dragging, no alignment buttons, no merged cells, no header toggle; alignment is the `:---` syntax.
4. **Code blocks are not highlighted**, and the language tag on a fence is lost on a round trip.
5. **Fewer editing aids**: only lists continue automatically; no Tab indent/outdent (Tab walks table cells), `Ctrl+K` opens a link field, no select-block or select-line shortcut, no outline, typewriter or focus mode.
6. **Undo is the browser's**: it works while editing, but switching notes or going through Source resets the stack, and the table's structural edits change the DOM directly, so they are not undoable.
7. **Paste is plain text**: Typora pastes rich content and images; this keeps text and parses it as Markdown.
8. **No images or attachments**: text only, nothing is written to disk.
9. **One order per level**: folders sort by name, notes by last edit; there is no manual ordering and no sync across browsers or devices.

## Known limitations

- The right Sidebar exists per Session: with no Session open there is no notes entry (the notes themselves are independent of Workspaces).
- After turning the plugin off, an empty "nothing can view this content" tab can stay in the Sidebar; close it (the notes themselves are untouched).
- Dragging uses native HTML5 drag & drop, which does not work on touch screens; use **Move to top level** from the row's `⋯` menu there.

## Install

In DSH, **Plugins** → **Add plugin** and pick this directory, or have the agent run `install_bundle` with its absolute path. Reload the page afterwards and the **Notes** card appears in the right Sidebar. To remove the UI, turn off the **Markdown notes** plugin row on the Plugins page; what you already wrote stays on this machine.
