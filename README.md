# Markdown notes for DeepSeek Harness

[English](README.md) | [中文](README.zh.md)

A notes panel for the DeepSeek Harness (DSH) Web GUI. It lives in the right Sidebar: a directory of the current Workspace's notes on the left, and **one continuous editing surface** on the right — the shape Typora uses, not a stack of independent text boxes.

The stored document is always Markdown. Typing `# ` makes a heading, `- ` a list, `> ` a quote, `**x**` bold, `` `x` `` inline code; the markers are consumed as you type and the text underneath stays Markdown.

Selecting across paragraphs, deleting a range, merging paragraphs with Backspace and undo are all the browser's own behaviour inside that surface — because nothing re-renders it while you type; the DOM is serialized back to Markdown and stored.

![A narrowed conversation on the left, the continuous note surface on the right](docs/preview.svg)

## Using it

1. Expand the right Sidebar → the **Notes** card → the notes list → open or create a note. The Sidebar then shows the note page (the conversation is pushed to the left; if the Sidebar was collapsed, opening a note expands it first).
2. **The note page's left side is the directory**: every note of this Workspace, click one to switch, the current one is highlighted. `+` at its top creates a note, **All notes** at its bottom returns to the list page. The directory collapses from the button left of the title, and that choice is remembered. **Opening a note places the caret** — including an empty note — so you can start typing immediately.
3. **Click anywhere** (including the empty space below the text) and write. Arrow keys, `Shift`+arrows, drag selection across paragraphs, `Ctrl/Cmd+A`, `Backspace`/`Delete` and `Ctrl/Cmd+Z` are native.
4. Markdown markers, converted as you finish typing them:
   - at the start of a line, `# ` to `###### ` → heading; `- ` / `* ` / `+ ` → bulleted list; `1. ` (or `1)`) → numbered list; `> ` → quote
   - `**bold**` → bold; `*italic*` → italic; `` `code` `` → inline code
5. `Enter` inside a list continues it; `Enter` on an empty item ends the list and returns to a paragraph.
6. **Right-click format menu** (the Typora-style one): bold, italic, inline code, link, heading 1–3, paragraph, bulleted list, numbered list, quote, code block, **table**, divider, clear formatting. A command applies to the current selection and returns you to the text.
   Shortcuts: `Ctrl/Cmd+B` bold, `+I` italic, `+K` link (opens a field, `Enter` confirms), `` +` `` inline code.
7. **Tables**: pick **Table** in the menu to insert a 2×2 table; `Tab` / `Shift+Tab` walk its cells; cells accept bold, inline code and links. In **Source** it is an ordinary pipe table (`| a | b |`), and column alignment written as `:---` / `:---:` / `---:` survives a round trip.
8. `Esc` closes the menu or leaves the surface; the **Live / Source** switch at the top shows the whole note as Markdown.
9. Deleting (the button turns into *Confirm delete*) continues with the next note; the arrow on the right collapses the note; clicking the conversation collapses it too.

## Where the data lives

Only in **this browser's localStorage**: the text under `dsh-notes/v1` (bucketed per Workspace id), the open note under `dsh-notes/open/v1`.

Nothing is sent to the model, nothing is written to Workspace files, and nothing syncs to another device.

- **Storage is always Markdown.** The editing surface is presentation; every input serializes the DOM back to Markdown (`domToMarkdown`) before storing, so **Source** shows exactly what is stored.
- A second tab of the same browser is followed through the `storage` event; while the surface is focused it is never overwritten (what you are typing wins).
- If a write fails (private mode, quota), the note falls back to an in-page copy and the footer says it will not survive a reload.

## How it works

- The surface is one `contenteditable`, and **React never renders its children**: each note mounts once, `markdownToHtml` writes `innerHTML`, and from then on the DOM belongs to the browser — typing only serializes DOM → Markdown. That is why selection, cross-paragraph deletion and undo stay native. (An earlier version let React own those children; every keystroke reconciled the DOM and the caret was lost.)
- On each `input` the marker rules run at the caret (a line-start marker becomes `h1..h6`/`ul`/`ol`/`blockquote`; a closed inline marker becomes `strong`/`em`/`code`), then the whole DOM is serialized back to Markdown.
- Paragraph boundaries are blank lines: two block elements serialize to `a\n\nb`, so `Enter` produces a real paragraph.
- Input-method composition skips the rules; paste takes `text/plain` only, so foreign HTML cannot enter the document; HTML is escaped and links are restricted to `http(s)`, `mailto`, `/` and `#`.
- The menu's commands use `execCommand` (`bold`, `italic`, `formatBlock`, `insertUnorderedList`, `insertHorizontalRule`, `insertHTML`, …), so they join the native undo stack; the DOM is serialized immediately afterwards. Menu items call `preventDefault` on `mousedown` so clicking one does not drop the text selection.

## Layout

```
dsh-note/
├── package.json       # bundle manifest: exports / dsh.bundle / dsh.client
├── cordis.patch.yml   # patch: inserts the dsh-notes plugin row
├── index.js           # Host half (empty apply, registers no tools)
├── client.js          # Client half: list page, note page, DOM⇄Markdown, storage, dictionaries
├── locale/            # plugin page title, description, detail document
├── icon.svg           # plugin icon
└── docs/              # the detail page's single image
```

## Differences from Typora

1. **Markers are never shown back**: Typora and Obsidian reveal the `**`/`#` around the caret so you can edit it; here a marker is consumed as it is typed, so use **Source** to change raw Markdown.
2. **A smaller Markdown subset**: headings 1–6, paragraphs, single-level lists, quotes, dividers, fenced code, inline code, bold, italic, links, **pipe tables**. No task lists, images, nested lists, footnotes, math or Mermaid.
3. **Tables are pipe tables**: no table toolbar (no add/remove row or column, no column dragging, no alignment buttons); alignment is the `:---` syntax, and `Tab` walks the cells.
4. **Code blocks are not highlighted**, and the language tag on a fence is lost on a round trip.
5. **Fewer editing aids**: only lists continue automatically; no Tab indent/outdent (Tab walks table cells), `Ctrl+K` opens a link field, no select-block or select-line shortcut, no outline, typewriter or focus mode.
6. **Undo is the browser's**: it works while editing, but switching notes or going through Source resets the stack.
7. **Paste is plain text**: Typora pastes rich content and images; this keeps text and parses it as Markdown.
8. **No images or attachments**: text only, nothing is written to disk.

## Known limitations

- The right Sidebar exists per Session: with no Session open there is no notes entry.
- After turning the plugin off, an empty "nothing can view this content" tab can stay in the Sidebar; close it (the notes themselves are untouched).

## Install

In DSH, **Plugins** → **Add plugin** and pick this directory, or have the agent run `install_bundle` with its absolute path. Reload the page afterwards and the **Notes** card appears in the right Sidebar. To remove the UI, turn off the **Markdown notes** plugin row on the Plugins page; what you already wrote stays on this machine.
