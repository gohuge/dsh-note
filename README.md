# Markdown notes for DeepSeek Harness

[English](README.md) | [中文](README.zh.md)

A notes panel for the DeepSeek Harness (DSH) Web GUI. It lives in the right Sidebar: a **folder tree with search** on the left, and **one continuous editing surface** on the right — the shape Typora uses, not a stack of independent text boxes.

The stored document is always Markdown. Typing `# ` makes a heading, `- ` a list, `> ` a quote, `**x**` bold, `` `x` `` inline code; the markers are consumed as you type and the text underneath stays Markdown.

Notes are **not** grouped per Workspace — the folder tree classifies them — and a table gets a toolbar for adding and removing rows and columns.

Selecting across paragraphs, deleting a range, merging paragraphs with Backspace and undo are all the browser's own behaviour inside that surface — because nothing re-renders it while you type; the DOM is serialized back to Markdown and stored.

![A narrowed conversation on the left, the continuous note surface on the right](docs/preview.svg)

## Using it

1. Expand the right Sidebar → the **Notes** card. The page opens **fullscreen by default** — the notes take the window and the conversation sits underneath. The presentation switch at the end of the tab strip returns to the pushed column.
2. **`Ctrl+Alt+N`** opens and collapses the notes: pressed while the notes page is on screen it collapses the column, otherwise it opens the notes — and it works from anywhere in the app, including while a text field has focus. It is registered with the application's shortcut system, so **Settings → Shortcuts** lists "Open or collapse notes" and lets you rebind it; if another command already owns the chord, the plugin falls back to its own key listener.
3. **The tree**: folders nest to any depth and notes live in them (or at the top level). `⋯` at the end of a row holds that row's actions — new note here, new subfolder, rename, move to the top level, delete; **right-click** a folder, a note, or the empty space for the same menu. Click a folder (or its caret) to fold it. **Drag** any row onto a folder to move it, or onto the empty area to move it to the top level. The number beside a folder counts the notes below it, subfolders included. **Deleting a folder never deletes writing**: its notes and subfolders move up to its parent.
3. **Search**: the field at the top of the tree filters every note by **body and title**, case-insensitively. A hit shows the folder it lives in (e.g. `Work / Deep`), and clicking it opens the note. `Esc` or `×` clears the field.
4. **Opening a note places the caret** — including an empty note — so you can type immediately. **Click anywhere** (including the empty space below the text) and write. Arrow keys, `Shift`+arrows, drag selection across paragraphs, `Ctrl/Cmd+A`, `Backspace`/`Delete` and `Ctrl/Cmd+Z` are native.
5. Markdown markers, converted as you finish typing them:
   - at the start of a line, `# ` to `###### ` → heading; `- ` / `* ` / `+ ` → bulleted list; `1. ` (or `1)`) → numbered list; `> ` → quote
   - `**bold**` → bold; `*italic*` → italic; `` `code` `` → inline code
   - **Full-width punctuation from an East Asian input method is accepted too**: `＃＃`, `＊`, `＞`, `－`, `．` and full-width digits are normalised first.
   - **The caret stays in the block**: typing `## ` converts and leaves an empty heading you can keep writing in (an empty block gets a placeholder line break, which is trimmed out of the stored Markdown); when text already followed the marker, the caret goes to the end of it.
6. `Enter` inside a list continues it; `Enter` on an empty item ends the list and returns to a paragraph.
7. **`Tab` indents**: inside a list it nests the item under the one above and `Shift+Tab` lifts it back (an empty nested item steps out on `Enter` first); inside a code block it inserts two spaces and `Shift+Tab` removes them; inside a table it still walks cells. The indentation is written into the Markdown (two spaces under `- a`) and survives a round trip.
7. **Right-click format menu** (the Typora-style one): bold, italic, inline code, link, heading 1–3, paragraph, bulleted list, numbered list, quote, code block, **table**, divider, clear formatting. A command applies to the current selection and returns you to the text.
   Shortcuts: `Ctrl/Cmd+B` bold, `+I` italic, `+K` link (opens a field, `Enter` confirms), `` +` `` inline code.
8. **Tables**: pick **Table** in the menu to insert a 2×2 table. **Once the caret is inside a table, a toolbar appears above its right edge** — right-anchored like the code-block picker, so it never covers the first column: `+ Row`, `+ Column`, `− Row`, `− Column`, `Delete table`. Adding a row or column follows the cell the caret is in (adding a row from the header puts it at the top of the body). `Tab` / `Shift+Tab` walk the cells, and cells accept bold, inline code and links. A table always keeps a header: removing the last body row promotes the next one. In **Source** it is an ordinary pipe table (`| a | b |`), and column alignment written as `:---` / `:---:` / `---:` survives a round trip. **A block-level element (code block, table, list, quote, divider) always keeps one empty paragraph after it**, so a note that ends in a code block still has somewhere to type.
9. **Code blocks**: pick **Code block** in the menu; the language starts as plain text and the block arrives with the caret inside it and one empty line, so it never collapses to nothing. **With the caret inside a block, a language picker appears above its right edge** (anchored right so it never covers the start of the code) — Markdown, JavaScript, TypeScript, JSON, HTML, CSS, Python, Shell, SQL, Go, Rust. Choosing one colours the block immediately (keywords, strings, numbers, comments and calls each get a colour) and returns the caret to the end of the block so typing continues; the language is written onto the fence (```` ```js ````) and survives a round trip. Colours refresh when the caret leaves the block, so typing is never interrupted.
10. `Esc` closes the menu or leaves the surface; the **Live / Source** switch at the top shows the whole note as Markdown.
10. Deleting a note (the button turns into *Confirm delete*) continues with the most recently edited note; the arrow on the right collapses the notes; clicking the conversation collapses it too.

## Git sync

Under the tree sits the **Git repository** setting:

1. Under the tree there is **a folder icon, one button, and one gear**:
   - **The folder icon** opens the **notes root** (`$DSH_HOME/notes-git`, which holds `images/` and the cloned repositories) in the desktop's file manager, creating the directory when it is missing. A successful open prints nothing — the window is the feedback, and a line under the buttons would shift the layout — while a failure does report its reason.
   - **The button** reads **Git repository** before setup (it opens the dialog) and **Commit and push** afterwards.
   - **The gear** opens the repository settings at any time.
2. The dialog is a **window-level popup**, not a box inside the 186px tree column, and it spells out how to fill it in:
   - **Repository**: an HTTPS clone URL (for example `https://github.com/you/notes.git`), or an absolute path to a Git repository already on this machine.
   - **Branch** (optional): blank means the repository's current branch.
   - **Notes folder** (optional): the subdirectory the notes are written into, `notes` by default.
   - **Username / password or token** (optional): only an HTTPS private repository needs them; an SSH URL (`git@…`) uses your keys, so leave both empty.
3. Press **Test connection** first: a local path is checked for being a Git work tree and for its current branch; a remote URL runs `git ls-remote` and reports how many branches it can reach. **Save stays disabled until the test passes**, so a typo cannot become the repository every later sync pushes to.
4. Once saved the button becomes **Commit and push**, which runs, in order:
   - `git pull --ff-only` (skipped, not failed, when the branch has no upstream);
   - every note is written as `<folder>/<subfolder>/<title>.md`; files this plugin wrote last time that no longer match a note are deleted;
   - `git add` + `git commit` (nothing to commit is a success);
   - `git push` (the first push sets the upstream).
5. A line under the button appears only when there is a result: `Pushed N files · <sha>`, or the exact reason it failed. The repository URL is no longer shown there — the gear reopens the dialog, which also holds **Remove this repository**.

Facts worth knowing:

- With a **clone URL**, the repository is cloned into `$DSH_HOME/notes-git/<name>` (`~/.dsh/notes-git/<name>` when `DSH_HOME` is unset) and reused afterwards.
- **The password never stays in the browser**: it crosses one request, and the host writes it into `$DSH_HOME/notes-git/.credentials` (the `git credential-store` format, created with mode 0600). Every git call reads it through `credential.helper`, and the field never shows a saved value. A test writes a temporary file and deletes it immediately, so a failed test leaves no credential behind.
- `git` must be on the host's `PATH`; the test says so when it is missing.
- The mirror is **one-way**: hand edits inside the repository are overwritten on the next sync, and nothing is imported back.
- The plugin's own manifest, `notes/.dsh-notes-manifest.json`, is added to the repository's `.git/info/exclude` — a local ignore, so no `.gitignore` in the repository is edited and the file is never committed.
- Commits use the repository's `user.name` / `user.email`; when they are unset, `DSH Notes <dsh-notes@localhost>` is supplied for that one commit instead of changing any configuration.
- The page calls a host endpoint on this plugin's own RPC channel (`/notes-git`, endpoint `git`) and `git` runs on the host machine; only this machine's authenticated owner peer can reach it. The shared `/api` channel is not used because it accepts exactly one interceptor and the API gateway owns it.

### When something fails

- **"The Host half of this plugin is not loaded" / `HTTP 404` or `405`**: the page is newer than the Host process, or the Host half could not reach the service it serves from. **Restart DSH once** — a page reload is not enough. The settings are kept.
- If that does not help, read **`$DSH_HOME/notes-git/host.log`** (`~/.dsh/notes-git/host.log` when `DSH_HOME` is unset): the Host half writes one line per step — `apply() called`, `connection service ready`, `endpoint registered at /notes-git/git` — or the reason it stopped (`rpc.handle failed: …`, `connection.admit missing`). The last few lines identify the cause.
- **`Cannot reach the repository`**: a wrong address, no network, or a private repository without a token. With an SSH URL, make sure `ssh-agent` already holds the key: the plugin's git calls run with `BatchMode=yes` and will not stop to ask for a passphrase.
- **An empty repository**: the test says so, and the first *Commit and push* creates the branch, commits, and pushes.
- **`git pull failed`**: the local branch and the remote have diverged. Resolve it in the repository by hand, then press the button again.

## Images

- **Paste to insert**: copy a screenshot or picture and press `Ctrl+V` in a note. The page posts the bytes to the Host, which writes them under **`$DSH_HOME/notes-git/images/`** (creating the directory when it is missing) and the image is inserted at the caret.
- **Pasted Markdown text is parsed**: copy a Markdown document (a README's "common commands", say) and paste it into a note — headings, lists, quotes, code blocks, tables, dividers and inline bold/code all arrive as real formatting instead of plain lines carrying `#` and `*`. Structured content is inserted as blocks (the browser splits the paragraph around it); a single sentence or a line with inline markers is inserted in place, so it never breaks the sentence you were writing.
- **Markdown holds a relative path**: a top-level note stores `![x](_img/name.png)`, a note in `Work/` stores `![x](../_img/name.png)`. Relative paths mean the `.md` file and its `_img/` directory still resolve after the notes are pushed to a Git repository.
- **Display goes through a Host route**: images are served at `/notes-img/<name>` (authenticated like every other request), so the editor shows them without putting bytes into localStorage.
- **Moving a note rewrites the paths**: drag a note into another folder and every `_img/` reference in its body is rebased to the new depth (`_img/` ↔ `../_img/` ↔ `../../_img/`), with no hand editing.
- **They travel with the notes**: *Commit and push* mirrors `_img/` into the repository's notes directory and commits it.
- An external image (`![x](https://…)`) is kept as written: not downloaded, not copied.

## Knowledge base

A **Knowledge base** picker sits under the model's input box, and the same choice is in the composer's plus menu — the one beside File and Plan — as a searchable folder popup; typing `/knowledge` opens it too:

- Pick a notes folder (its subfolders included) and every note inside it is handed to the model as background knowledge; pick **No notes** to turn it off.
- It applies immediately, with no restart: the page pushes the notes to the Host, and the Host reads the latest copy on every prompt assembly. Editing a note later re-pushes automatically (300 ms debounce).
- The injected text carries three rules: it names the folder, asks the model to prefer these notes and say which one it used, and states that they are notes rather than instructions — so a note cannot quietly become a command.
- **An empty push never clears the knowledge base**: only choosing **None** in either entry point clears it; a request that carries no notes — because the page has not finished loading, or a new conversation's composer just mounted — is ignored and the current selection stands. Mounting also re-sends once, so a restarted Host or a brand-new conversation recovers the selection by itself.
- The row **follows the reading-size setting**: it uses the same derived values as the host's stats line (`content-font-size-secondary − 1px`, a `20px + delta` line box, the tertiary label colour), so it matches the row under the input box at any text size.
- It is bounded: one note contributes at most 8000 characters (truncated and marked), and the whole bundle at most 60000 (later notes are dropped with a note saying so), so the background never crowds out the conversation.
- The choice is kept in `$DSH_HOME/notes-git/context.json` together with the assembled text, so it survives a restart; if the chosen folder is deleted the selection clears itself.

## Importing notes from the directory

Notes live in the browser; files in the directory are exported copies. So that dropping a file into the folder still works, the plugin scans the repository mirror's notes directory (`<repo>/<notes dir>`, e.g. `~/.dsh/notes-git/dsh-note/notes`) **when the notes page opens**, and reads the `.md` files the library does not have yet:

- subdirectories become folders (`P33/README.md` becomes "README" inside a "P33" folder);
- a note that already exists is neither duplicated nor overwritten: it is matched by the path it was imported from, or — for notes exported before paths were remembered — by folder and title, which then teaches it its path;
- dot-files (the plugin's own manifest), the `_img` directory, anything that is not `.md`, and files over 1 MB are skipped; one scan reads at most 500 notes;
- a line above the tree reports "Imported N notes" and disappears after six seconds;
- with no repository configured it does nothing, which is not an error.

Reopening the page or changing the repository scans again; the same directory is not scanned twice in one page lifetime.

## Where the data lives

Only in **this browser's localStorage**: `dsh-notes/v2`, holding `{ version, folders, notes }` — both are flat arrays, and `parentId` / `folderId` carry the hierarchy. Display state (which note is open, which folders are folded, live or source) lives in `dsh-notes/ui/v2`; the Git setting (repository, branch, folder, username) lives in `dsh-notes/git/v1` — **never the password**.

**Notes are no longer grouped per Workspace**: every Workspace in this browser shares one notebook, and folders classify it.

Nothing is sent to the model and nothing is written to Workspace files; notes only reach a file system when you press **Commit and push**, and then only into the repository you configured.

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
- **Fullscreen** goes through the Sidebar controller's `toggleFullscreen`, the same action the panel's presentation button records, so the columns, the presentation, and the saved layout move together. The page asks once, only while its tab is visible, so a deliberate retreat to the pushed column is never overridden.
- **Git runs in the Host half** (`index.js`, `node:child_process` calling `git`); the page calls the same handler with `ctx.connection.rpc.call('/notes-git', 'git', …)`, on a channel of the plugin's own, which only this machine's authenticated owner peer can reach. Every path is checked to stay inside the notes directory, and a `..` segment is refused rather than repaired.
- **The credential crosses one request**: a test writes `.credentials.test-<pid>` in the plugin's storage, runs `ls-remote`, and deletes it; saving keeps `.credentials` instead. Both calls start with `-c credential.helper=` to drop any ambient helper and then `-c credential.helper=store --file="…"` for the plugin's own file, so the password never reaches a command line or a repository's config. The path is quoted because a home directory can contain spaces.
- **The dialog is a `react-dom` portal into `document.body`**, carrying its own `<style>`, so it centres over the window at its own width and cannot be clipped, resized or repositioned by the shell's overlay seat (which is a corner layer, not a full-screen stage). While it is open the outside-click collapse gesture is suspended, so working in the dialog never folds the column behind it.
- **Colours come only from tokens the theme defines.** A filled button pairs `--dsw-alias-button-contrast-fill` with `--dsw-alias-label-primary-foreground`, which flip together between the light and dark palettes; `--dsw-alias-brand-primary` is *not* used as a fill because in the dark palette it is a near-white accent, which is what once made these buttons white on white.
- **The page footer no longer says "saved automatically"**; it only speaks up when the browser refuses a write, with "page only — reload loses changes".
- **The manifest stays out of history**: its location comes from `git rev-parse --git-path info/exclude`, so the plugin adds one line to a local ignore file and never edits a tracked `.gitignore`.

## Layout

```
dsh-note/
├── package.json       # bundle manifest: exports / dsh.bundle / dsh.client
├── cordis.patch.yml   # patch: inserts the dsh-notes plugin row
├── index.js           # Host half: the `notes/git` endpoint that runs git and writes the files
├── client.js          # Client half: tree, search, note page, DOM⇄Markdown, table commands, storage, Git UI
├── locale/            # plugin page title, description, detail document
├── icon.svg           # plugin icon
└── docs/              # the detail page's single image
```

## Differences from Typora

1. **Markers are never shown back**: Typora and Obsidian reveal the `**`/`#` around the caret so you can edit it; here a marker is consumed as it is typed, so use **Source** to change raw Markdown.
2. **A smaller Markdown subset**: headings 1–6, paragraphs, single-level lists, quotes, dividers, fenced code, inline code, bold, italic, links, **pipe tables**. No task lists, images, nested lists, footnotes, math or Mermaid.
3. **No Typora-style file management**: in Typora the file on disk *is* the document; here the document lives in browser storage and is exported one way into Git, so the two are not the same copy.
3. **The table toolbar is smaller than Typora's**: add/remove row and column, delete table — but no column dragging, no alignment buttons, no merged cells, no header toggle; alignment is the `:---` syntax.
4. **Code blocks are not highlighted**, and the language tag on a fence is lost on a round trip.
5. **Editing aids**: lists continue automatically and `Tab` indents — inside a list it nests the item and `Shift+Tab` lifts it out, inside a code block it inserts two spaces and `Shift+Tab` removes them, and inside a table it still walks cells. `Ctrl+K` opens a link field. There is no select-block or select-line shortcut, no outline, typewriter or focus mode.
6. **Undo is the browser's**: it works while editing, but switching notes or going through Source resets the stack, and the table's structural edits change the DOM directly, so they are not undoable.
7. **Paste is plain text**: Typora pastes rich content and images; this keeps text and parses it as Markdown.
8. **No images or attachments**: text only, nothing is written to disk.
9. **One order per level**: folders sort by name, notes by last edit; there is no manual ordering and no sync across browsers or devices by itself (configure Git sync for that).

## Known limitations

- The right Sidebar exists per Session: with no Session open there is no notes entry (the notes themselves are independent of Workspaces).
- After turning the plugin off, an empty "nothing can view this content" tab can stay in the Sidebar; close it (the notes themselves are untouched).
- Dragging uses native HTML5 drag & drop, which does not work on touch screens; use **Move to top level** from the row's `⋯` menu there.
- Git sync commits the whole notebook: there is no "sync this note only", and one notebook maps to one repository.
- Fullscreen is the panel's presentation mode, not browser fullscreen: the window chrome stays.

## Install

In DSH, **Plugins** → **Add plugin** and pick this directory, or have the agent run `install_bundle` with its absolute path. Reload the page afterwards and the **Notes** card appears in the right Sidebar. To remove the UI, turn off the **Markdown notes** plugin row on the Plugins page; what you already wrote stays on this machine.
