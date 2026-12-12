/**
 * Client half of the notes bundle.
 *
 * One right-Sidebar page holds everything: a tree of folders and notes on the
 * left, one continuous Markdown editing surface on the right. Notes are not
 * scoped to a Workspace — they belong to this browser and are organised by the
 * tree instead. A search field at the top of the tree filters every note.
 *
 * The stored document is always Markdown. A refusal to store (private mode,
 * quota) falls back to an in-memory copy for the lifetime of the page. Nothing
 * leaves the browser and no model request is made.
 */
window.__ModuleLoader__.load({
  id: '@local/dsh-notes-plugin',
  factory(require) {
    // React comes from the browser module table; never bundle a second copy.
    const React = require('react')
    const h = React.createElement
    const { useEffect, useRef, useState } = React

    /**
     * The dialog is portalled to `document.body`: the shell's overlay seat sits
     * in the frame's corner, and an ancestor there can constrain or clip a
     * panel. A portal puts the dialog in the page root instead, where a fixed
     * layer is the window and no host layout applies.
     */
    const createPortal = (() => {
      try {
        const dom = require('react-dom')
        return typeof dom.createPortal === 'function' ? dom.createPortal : undefined
      } catch {
        return undefined
      }
    })()

    /** One locale namespace owns every string this plugin renders. */
    const NS = 'dsh-notes'

    /** Implementation identities in the tab system; each is also its body's slot key. */
    const LIST_ID = '@local/dsh-notes-plugin'
    const LIST_KIND = 'dsh-notes'
    const NOTE_ID = '@local/dsh-notes-plugin/note'
    const NOTE_KIND = 'dsh-note'

    /** The store: `{ version: 2, folders, notes }`, flat and not per Workspace. */
    const STORAGE_KEY = 'dsh-notes/v2'
    /** The per-Workspace layout this plugin used before the tree existed. */
    const LEGACY_KEY = 'dsh-notes/v1'
    /** Display state: the open note, the folded folders, and the two switches. */
    const UI_KEY = 'dsh-notes/ui/v2'
    /** Where the notes are mirrored: a Git repository, its branch, and a directory. */
    const GIT_KEY = 'dsh-notes/git/v1'

    // ---------------------------------------------------------------- storage

    /** Copy kept for pages where localStorage is unavailable or refuses a write. */
    const memory = new Map()

    /** Set once the browser refuses storage; the panel then says so. */
    let degraded = false
    const degradedListeners = new Set()

    function markDegraded() {
      if (degraded) return
      degraded = true
      for (const listener of degradedListeners) listener()
    }

    function localGet(key) {
      try {
        const local = window.localStorage
        return local === undefined || local === null ? null : local.getItem(key)
      } catch {
        markDegraded()
        return null
      }
    }

    function localSet(key, value) {
      try {
        const local = window.localStorage
        if (local === undefined || local === null) {
          markDegraded()
          return
        }
        local.setItem(key, value)
      } catch {
        markDegraded()
      }
    }

    function readRaw() {
      // Once a write was refused, the in-memory copy is newer than anything
      // the browser still holds.
      if (degraded && memory.has(STORAGE_KEY)) return memory.get(STORAGE_KEY)
      const value = localGet(STORAGE_KEY)
      if (typeof value === 'string') return value
      return memory.get(STORAGE_KEY) ?? null
    }

    function writeRaw(text) {
      memory.set(STORAGE_KEY, text)
      localSet(STORAGE_KEY, text)
    }

    let serial = 0

    function newId(prefix) {
      serial += 1
      // A random suffix: two tabs can mint an id in the same millisecond.
      return `${prefix}${Date.now().toString(36)}${serial.toString(36)}${Math.random().toString(36).slice(2, 6)}`
    }

    function sanitizeNote(note) {
      if (note === null || typeof note !== 'object') return undefined
      if (typeof note.id !== 'string' || note.id === '') return undefined
      if (typeof note.body !== 'string') return undefined
      const createdAt = typeof note.createdAt === 'number' ? note.createdAt : (typeof note.updatedAt === 'number' ? note.updatedAt : 0)
      return {
        id: note.id,
        body: note.body,
        createdAt,
        updatedAt: typeof note.updatedAt === 'number' ? note.updatedAt : createdAt,
        folderId: typeof note.folderId === 'string' ? note.folderId : null,
        ...(typeof note.title === 'string' && note.title.trim() !== '' ? { title: note.title } : {}),
        // The file this note was imported from, when it came from the folder.
        ...(typeof note.source === 'string' && note.source !== '' ? { source: note.source } : {}),
      }
    }

    function sanitizeFolder(folder) {
      if (folder === null || typeof folder !== 'object') return undefined
      if (typeof folder.id !== 'string' || folder.id === '') return undefined
      const name = typeof folder.name === 'string' ? folder.name.trim() : ''
      return {
        id: folder.id,
        name: name === '' ? 'Folder' : name,
        parentId: typeof folder.parentId === 'string' ? folder.parentId : null,
        createdAt: typeof folder.createdAt === 'number' ? folder.createdAt : 0,
      }
    }

    /** Keep only well-formed records, and drop references to folders that are gone. */
    function sanitizeStore(input) {
      const folders = []
      if (Array.isArray(input.folders)) {
        for (const folder of input.folders) {
          const clean = sanitizeFolder(folder)
          if (clean !== undefined) folders.push(clean)
        }
      }
      const ids = new Set(folders.map((folder) => folder.id))
      for (const folder of folders) {
        if (folder.parentId !== null && !ids.has(folder.parentId)) folder.parentId = null
      }
      // A folder whose ancestry loops (or is absurdly deep) would never be
      // reachable from the root: it would hold notes the tree cannot show.
      const byId = new Map(folders.map((folder) => [folder.id, folder]))
      for (const folder of folders) {
        const seen = new Set([folder.id])
        let cursor = folder.parentId
        let depth = 0
        while (cursor !== null) {
          if (seen.has(cursor) || depth > 64) {
            folder.parentId = null
            break
          }
          seen.add(cursor)
          const parent = byId.get(cursor)
          if (parent === undefined) {
            folder.parentId = null
            break
          }
          cursor = parent.parentId
          depth += 1
        }
      }
      const notes = []
      if (Array.isArray(input.notes)) {
        for (const note of input.notes) {
          const clean = sanitizeNote(note)
          if (clean === undefined) continue
          if (clean.folderId !== null && !ids.has(clean.folderId)) clean.folderId = null
          notes.push(clean)
        }
      }
      return { version: 2, folders, notes }
    }

    /**
     * The per-Workspace notes this plugin shipped before the tree: every bucket
     * is flattened into the tree's root, so nothing is lost and the user can
     * organise them afterwards.
     */
    function migrateLegacy() {
      const raw = localGet(LEGACY_KEY)
      if (typeof raw !== 'string') return undefined
      try {
        const parsed = JSON.parse(raw)
        const buckets = parsed === null || typeof parsed !== 'object' ? undefined : parsed.buckets
        if (buckets === null || typeof buckets !== 'object') return undefined
        const notes = []
        for (const key of Object.keys(buckets)) {
          const bucket = buckets[key]
          if (bucket === null || typeof bucket !== 'object' || !Array.isArray(bucket.notes)) continue
          for (const note of bucket.notes) {
            const clean = sanitizeNote(note)
            if (clean !== undefined) notes.push({ ...clean, folderId: null })
          }
        }
        return { version: 2, folders: [], notes }
      } catch {
        return undefined
      }
    }

    function readStore() {
      const raw = readRaw()
      if (raw !== null) {
        try {
          const parsed = JSON.parse(raw)
          if (parsed !== null && typeof parsed === 'object') return sanitizeStore(parsed)
        } catch {
          // Fall through to the legacy read below.
        }
      }
      const migrated = migrateLegacy()
      if (migrated !== undefined) {
        writeRaw(JSON.stringify(migrated))
        return migrated
      }
      return { version: 2, folders: [], notes: [] }
    }

    let currentStore = readStore()
    const storeListeners = new Set()
    let writeTimer = 0

    function storeSnapshot() {
      return currentStore
    }

    function subscribeStore(listener) {
      storeListeners.add(listener)
      return () => { storeListeners.delete(listener) }
    }

    /** Adopt a store without writing it back (used for another tab's save). */
    function adoptStore(next) {
      currentStore = next
      for (const listener of storeListeners) listener(next)
    }

    function scheduleWrite() {
      if (writeTimer !== 0) window.clearTimeout(writeTimer)
      writeTimer = window.setTimeout(() => {
        writeTimer = 0
        writeRaw(JSON.stringify(currentStore))
      }, 200)
    }

    /** Write the latest notebook now; safe to call after a surface unmounts. */
    function flushWrite() {
      if (writeTimer !== 0) {
        window.clearTimeout(writeTimer)
        writeTimer = 0
      }
      writeRaw(JSON.stringify(currentStore))
    }

    /** Commit one store change; returns whether anything changed. */
    function commitStore(change) {
      const next = change(currentStore)
      if (next === currentStore) return false
      adoptStore(next)
      scheduleWrite()
      return true
    }

    // ------------------------------------------------------------------- git

    /** The configured repository, or undefined until the user sets one. */
    let gitConfig
    const gitListeners = new Set()

    function readGitConfig() {
      try {
        const raw = localGet(GIT_KEY)
        if (typeof raw !== 'string') return undefined
        const parsed = JSON.parse(raw)
        if (parsed === null || typeof parsed !== 'object') return undefined
        if (typeof parsed.repo !== 'string' || parsed.repo.trim() === '') return undefined
        return {
          repo: parsed.repo.trim(),
          branch: typeof parsed.branch === 'string' ? parsed.branch.trim() : '',
          dir: typeof parsed.dir === 'string' && parsed.dir.trim() !== '' ? parsed.dir.trim() : 'notes',
          username: typeof parsed.username === 'string' ? parsed.username : '',
        }
      } catch {
        return undefined
      }
    }

    gitConfig = readGitConfig()

    function subscribeGit(listener) {
      gitListeners.add(listener)
      return () => { gitListeners.delete(listener) }
    }

    function gitSnapshot() {
      return gitConfig
    }

    function setGitConfig(next) {
      gitConfig = next
      try {
        if (next === undefined) window.localStorage?.removeItem(GIT_KEY)
        else localSet(GIT_KEY, JSON.stringify(next))
      } catch {
        // The setting is a convenience; an unusable store leaves it in memory.
      }
      for (const listener of gitListeners) listener(gitConfig)
    }

    /**
     * Call the Host's Git endpoint. The Host half runs `git`; this half only
     * describes the request, so a window without that endpoint reports why.
     */
    let gitCall

    function callGit(payload) {
      if (gitCall === undefined) {
        return Promise.reject(new Error('The Git endpoint is unavailable in this window.'))
      }
      return gitCall(payload)
    }

    /** How many folders deep a note sits, i.e. how far `_img/` is from it. */
    function folderDepth(folders, folderId) {
      return folderPath(folders, folderId).length
    }

    /**
     * Rewrite the `_img/` references of a note that moved: the stored path is
     * relative to the note, so a new depth needs a new number of `../`.
     */
    function rebaseImages(body, depth) {
      const prefix = '../'.repeat(depth)
      return String(body).replace(/(\]\()(?:\.\.\/)*_img\//g, `$1${prefix}_img/`)
    }

    /**
     * Merge the Markdown files of the notes directory into the library.
     *
     * Only files the library does not already have become notes: a note is
     * matched by the path it was imported from, or — for notes this plugin
     * exported before it remembered paths — by its folder and title. Existing
     * notes keep their body, so an import can never overwrite what was written
     * in the editor.
     * @returns the next store, or the same one when nothing changed.
     */
    function mergeImported(store, files, fallbackTitle) {
      let folders = store.folders
      let notes = store.notes
      let added = 0
      let linked = 0
      const now = Date.now()

      const folderIn = (parentId, name) => folders.find(
        (folder) => folder.parentId === parentId && folder.name.toLowerCase() === name.toLowerCase(),
      )

      for (const file of files) {
        if (file === null || typeof file !== 'object') continue
        const relative = String(file.path ?? '').replace(/\\/g, '/')
        const parts = relative.split('/').filter((part) => part !== '' && part !== '.')
        const fileName = parts.pop()
        if (fileName === undefined) continue
        const title = fileName.replace(/\.(?:md|markdown)$/i, '').trim() || fallbackTitle

        let draftFolders = folders
        let parentId = null
        for (const name of parts) {
          const existing = folderIn(parentId, name)
          if (existing !== undefined) {
            parentId = existing.id
            continue
          }
          const created = { id: newId('f'), name, parentId, createdAt: now }
          if (draftFolders === folders) draftFolders = [...folders]
          draftFolders = [...draftFolders, created]
          parentId = created.id
        }
        folders = draftFolders

        const byPath = notes.find((note) => note.source === relative)
        const byTitle = byPath !== undefined ? undefined : notes.find((note) => (
          note.source === undefined
          && note.folderId === parentId
          && noteLabel(note, fallbackTitle).toLowerCase() === title.toLowerCase()
        ))
        const found = byPath ?? byTitle
        if (found !== undefined) {
          // Remember the path so the next scan matches it directly, and leave
          // the written body alone.
          if (found.source !== relative) {
            notes = notes.map((note) => (note.id === found.id ? { ...note, source: relative } : note))
            linked += 1
          }
          continue
        }

        notes = [{
          id: newId('n'),
          body: String(file.body ?? ''),
          title,
          source: relative,
          folderId: parentId,
          createdAt: now,
          updatedAt: now,
        }, ...notes]
        added += 1
      }

      if (folders === store.folders && notes === store.notes) return store
      return { ...store, folders, notes, imported: { added, linked } }
    }

    /** A folder or note name that is safe as one path segment. */
    function fileSegment(raw, fallback) {
      const cleaned = String(raw ?? '')
        .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '-')
        .replace(/\s+/g, ' ')
        .trim()
        .replace(/^[.\s]+|[.\s]+$/g, '')
        .slice(0, 60)
        .trim()
      return cleaned === '' ? fallback : cleaned
    }

    /**
     * Mirror the notebook into files: one Markdown file per note, nested by the
     * folder tree, with duplicate titles in one folder numbered.
     * @returns relative paths and bodies, ready for the Host to write.
     */
    function noteFiles(store, untitled) {
      const folders = new Map(store.folders.map((folder) => [folder.id, folder]))
      const pathOf = (folderId) => {
        const parts = []
        let cursor = folderId
        let guard = 0
        while (typeof cursor === 'string' && folders.has(cursor) && guard < 64) {
          parts.unshift(fileSegment(folders.get(cursor).name, 'Folder'))
          cursor = folders.get(cursor).parentId
          guard += 1
        }
        return parts
      }
      const used = new Set()
      const files = []
      const ordered = [...store.notes].sort((a, b) => (a.createdAt - b.createdAt) || a.id.localeCompare(b.id))
      for (const note of ordered) {
        const parent = pathOf(note.folderId)
        const base = fileSegment(noteLabel(note, untitled), untitled)
        let name = `${base}.md`
        let counter = 2
        while (used.has([...parent, name].join('/').toLowerCase())) {
          name = `${base} ${counter}.md`
          counter += 1
        }
        used.add([...parent, name].join('/').toLowerCase())
        files.push({ path: [...parent, name].join('/'), body: note.body })
      }
      return files
    }

    // ------------------------------------------------------------------- tree

    /** The folder chain of one folder, outermost first. */
    function folderPath(folders, folderId) {
      const byId = new Map(folders.map((folder) => [folder.id, folder]))
      const path = []
      let cursor = folderId
      let guard = 0
      while (typeof cursor === 'string' && byId.has(cursor) && guard < 64) {
        const folder = byId.get(cursor)
        path.unshift(folder)
        cursor = folder.parentId
        guard += 1
      }
      return path
    }

    /** Every folder id below one folder, so a move can refuse to create a cycle. */
    function descendantsOf(folders, folderId) {
      const children = new Map()
      for (const folder of folders) {
        const list = children.get(folder.parentId) ?? []
        list.push(folder.id)
        children.set(folder.parentId, list)
      }
      const out = new Set()
      const walk = (id) => {
        for (const child of children.get(id) ?? []) {
          if (out.has(child)) continue
          out.add(child)
          walk(child)
        }
      }
      walk(folderId)
      return out
    }

    /** Folders and notes of one level, folders first. */
    function childrenOf(store, parentId) {
      const folders = store.folders
        .filter((folder) => folder.parentId === parentId)
        .sort((a, b) => a.name.localeCompare(b.name))
      const notes = store.notes
        .filter((note) => note.folderId === parentId)
        .sort((a, b) => (b.updatedAt - a.updatedAt) || a.id.localeCompare(b.id))
      return { folders, notes }
    }

    function countNotesIn(store, folderId) {
      const folderIds = new Set([folderId, ...descendantsOf(store.folders, folderId)])
      return store.notes.filter((note) => folderIds.has(note.folderId)).length
    }

    // --------------------------------------------------------------- ui state

    function readUi() {
      try {
        const raw = localGet(UI_KEY)
        if (typeof raw !== 'string') return {}
        const parsed = JSON.parse(raw)
        if (parsed === null || typeof parsed !== 'object') return {}
        return {
          ...(parsed.openId === null || typeof parsed.openId === 'string' ? { openId: parsed.openId } : {}),
          ...(Array.isArray(parsed.collapsed) ? { collapsed: parsed.collapsed.filter((id) => typeof id === 'string') } : {}),
          ...(parsed.treeOpen === false ? { treeOpen: false } : {}),
          ...(parsed.mode === 'source' ? { mode: 'source' } : {}),
        }
      } catch {
        return {}
      }
    }

    const initialUi = readUi()
    let uiState = {
      mode: initialUi.mode ?? 'live',
      treeOpen: initialUi.treeOpen ?? true,
      openId: initialUi.openId,
      collapsed: initialUi.collapsed ?? [],
    }
    const uiListeners = new Set()

    function uiSnapshot() {
      return uiState
    }

    function subscribeUi(listener) {
      uiListeners.add(listener)
      return () => { uiListeners.delete(listener) }
    }

    function persistUi() {
      localSet(UI_KEY, JSON.stringify({
        openId: uiState.openId ?? null,
        collapsed: uiState.collapsed,
        treeOpen: uiState.treeOpen,
        mode: uiState.mode,
      }))
    }

    function setUi(patch) {
      uiState = { ...uiState, ...patch }
      persistUi()
      for (const listener of uiListeners) listener(uiState)
    }

    function maybeCloseOpenNote() {
      const id = uiState.openId
      if (id === undefined) return
      if (currentStore.notes.some((note) => note.id === id)) return
      setUi({ openId: undefined })
    }

    // ------------------------------------------------------------- mutations

    function createNote(folderId, title) {
      const id = newId('n')
      const now = Date.now()
      commitStore((store) => ({
        ...store,
        notes: [{ id, body: '', title, createdAt: now, updatedAt: now, folderId: folderId ?? null }, ...store.notes],
      }))
      return id
    }

    function createFolder(parentId, name) {
      const id = newId('f')
      commitStore((store) => ({
        ...store,
        folders: [...store.folders, {
          id,
          name: name === undefined || name.trim() === '' ? 'Folder' : name.trim(),
          parentId: parentId ?? null,
          createdAt: Date.now(),
        }],
      }))
      return id
    }

    function updateNote(id, change) {
      commitStore((store) => ({
        ...store,
        notes: store.notes.map((note) => (note.id === id ? { ...note, ...change } : note)),
      }))
    }

    function updateFolder(id, change) {
      commitStore((store) => ({
        ...store,
        folders: store.folders.map((folder) => (folder.id === id ? { ...folder, ...change } : folder)),
      }))
    }

    function deleteNoteById(id) {
      commitStore((store) => ({ ...store, notes: store.notes.filter((note) => note.id !== id) }))
      maybeCloseOpenNote()
    }

    /**
     * Deleting a folder never deletes writing: its notes and subfolders move up
     * to its parent, and only the folder itself disappears.
     */
    function deleteFolderById(id) {
      commitStore((store) => {
        const target = store.folders.find((folder) => folder.id === id)
        if (target === undefined) return store
        const parentId = target.parentId
        return {
          ...store,
          folders: store.folders
            .filter((folder) => folder.id !== id)
            .map((folder) => (folder.parentId === id ? { ...folder, parentId } : folder)),
          notes: store.notes.map((note) => (note.folderId === id ? { ...note, folderId: parentId } : note)),
        }
      })
    }

    function moveNoteTo(id, folderId) {
      const note = currentStore.notes.find((item) => item.id === id)
      if (note === undefined || note.folderId === folderId) return
      // The image path is relative to the note, so moving it rewrites the path.
      const depth = folderDepth(currentStore.folders, folderId)
      updateNote(id, { folderId, body: rebaseImages(note.body, depth), updatedAt: note.updatedAt })
    }

    function moveFolderTo(id, parentId) {
      if (id === parentId) return
      const folder = currentStore.folders.find((item) => item.id === id)
      if (folder === undefined || folder.parentId === parentId) return
      // A folder cannot become its own descendant.
      if (parentId !== null && descendantsOf(currentStore.folders, id).has(parentId)) return
      updateFolder(id, { parentId })
    }

    // --------------------------------------------------------------- markdown

    const FENCE = /^\s{0,3}(`{3,}|~{3,})\s*([\w+#.-]*)\s*$/
    const FENCE_END = /^\s{0,3}(?:`{3,}|~{3,})\s*$/
    const HEADING = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/
    const RULE = /^\s{0,3}(?:-{3,}|\*{3,}|_{3,})\s*$/
    const QUOTE = /^\s{0,3}>\s?(.*)$/
    const BULLET = /^(\s{0,8})[-*+]\s+(.*)$/
    const ORDERED = /^(\s{0,8})(\d{1,9})[.)]\s+(.*)$/
    // A leading backslash escapes the next punctuation character; underscore
    // emphasis is anchored to word boundaries so `snake_case` stays literal.
    const INLINE_SOURCE = [
      '(\\\\(?:[\\\\`*_{}\\[\\]()#+.!>|-]))',
      '(`[^`\\n]+`)',
      '(\\*\\*[^*\\n]+\\*\\*)',
      '(?<![\\w])(__[^_\\n]+__)(?![\\w])',
      '(\\*[^*\\n]+\\*)',
      '(?<![\\w])(_[^_\\n]+_)(?![\\w])',
      '(!\\[[^\\]\\n]*\\]\\([^)\\s]+\\))',
      '(\\[[^\\]\\n]+\\]\\([^)\\s]+\\))',
    ].join('|')

    function escapeHtml(text) {
      return String(text)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
    }

    // ------------------------------------------------------------ highlighting

    /**
     * Languages a fenced block can carry. `text` is the default and renders
     * plain; the rest colour tokens with theme state colours, so the palette
     * follows the light and dark themes instead of fighting them.
     */
    const CODE_LANGUAGES = Object.freeze([
      { id: 'text', label: 'Plain text' },
      { id: 'markdown', label: 'Markdown' },
      { id: 'js', label: 'JavaScript' },
      { id: 'ts', label: 'TypeScript' },
      { id: 'json', label: 'JSON' },
      { id: 'html', label: 'HTML' },
      { id: 'css', label: 'CSS' },
      { id: 'python', label: 'Python' },
      { id: 'bash', label: 'Shell' },
      { id: 'sql', label: 'SQL' },
      { id: 'go', label: 'Go' },
      { id: 'rust', label: 'Rust' },
    ])

    /** Fence aliases people actually type, folded onto the canonical id. */
    const LANG_ALIASES = {
      '': 'text',
      plain: 'text',
      plaintext: 'text',
      txt: 'text',
      md: 'markdown',
      jsx: 'js',
      javascript: 'js',
      mjs: 'js',
      cjs: 'js',
      node: 'js',
      tsx: 'ts',
      typescript: 'ts',
      jsonc: 'json',
      htm: 'html',
      xml: 'html',
      svg: 'html',
      vue: 'html',
      scss: 'css',
      less: 'css',
      py: 'python',
      python3: 'python',
      sh: 'bash',
      shell: 'bash',
      zsh: 'bash',
      console: 'bash',
      powershell: 'bash',
      ps1: 'bash',
      mysql: 'sql',
      postgres: 'sql',
      postgresql: 'sql',
      psql: 'sql',
      golang: 'go',
      rs: 'rust',
    }

    function normalizeLang(raw) {
      const key = String(raw ?? '').trim().toLowerCase()
      if (Object.hasOwn(LANG_ALIASES, key)) return LANG_ALIASES[key]
      if (CODE_LANGUAGES.some((entry) => entry.id === key)) return key
      return 'text'
    }

    const CODE_KEYWORDS = {
      js: 'await async break case catch class const continue debugger default delete do else export extends finally for from function get if import in instanceof let new of return set static super switch this throw try typeof var void while with yield true false null undefined',
      ts: 'await async break case catch class const continue declare default delete do else enum export extends finally for from function get if implements import in infer instanceof interface keyof let namespace new of private protected public readonly return satisfies set static super switch this throw try type typeof var void while with yield as true false null undefined',
      json: 'true false null',
      go: 'break case chan const continue default defer else fallthrough for func go goto if import interface map package range return select struct switch type var nil true false iota',
      rust: 'as async await break const continue crate dyn else enum extern false fn for if impl in let loop match mod move mut pub ref return self Self static struct super trait true type unsafe use where while',
      python: 'and as assert async await break class continue def del elif else except finally for from global if import in is lambda nonlocal not or pass raise return try while with yield True False None self',
      bash: 'if then else elif fi for while until do done case esac function in return local export readonly declare unset echo cd exit set source alias',
      sql: 'select from where and or not null insert into values update set delete create table drop alter add join left right inner outer full on group by order having limit offset as distinct union all cast case when then else end is like in exists between primary key foreign references index view',
      css: '',
    }

    /** Wrap one token in a coloured span. */
    function token(kind, text) {
      return `<span class="dsh-tok-${kind}">${escapeHtml(text)}</span>`
    }

    /**
     * Highlight one fenced block. Text is escaped token by token, so a code
     * block can never inject markup; an unknown language renders plain.
     * @param code - the block's source text.
     * @param language - a fence info string or canonical id.
     * @returns HTML for the inside of the block's `<code>`.
     */
    function highlightCode(code, language) {
      const lang = normalizeLang(language)
      const text = String(code)
      if (lang === 'text') return escapeHtml(text)
      if (lang === 'html') return highlightMarkup(text)
      if (lang === 'markdown') return highlightMarkdown(text)

      const keywords = (CODE_KEYWORDS[lang] ?? '').trim()
      const isSql = lang === 'sql'
      const lineComment = lang === 'python' || lang === 'bash' ? '#[^\n]*' : isSql ? '--[^\n]*' : '//[^\n]*'
      const blockComment = lang === 'python' || lang === 'bash' ? '' : '/\\*[\\s\\S]*?\\*/'
      const quoted = lang === 'python' || lang === 'bash'
        ? '"""[\\s\\S]*?"""|\'\'\'[\\s\\S]*?\'\'\'|"(?:\\\\.|[^"\\\\])*"|\'(?:\\\\.|[^\'\\\\])*\''
        : '"(?:\\\\.|[^"\\\\])*"|\'(?:\\\\.|[^\'\\\\])*\'|`(?:\\\\.|[^`\\\\])*`'
      const parts = [
        blockComment === '' ? null : `(?<comment>${blockComment}|${lineComment})`,
        blockComment === '' ? `(?<comment>${lineComment})` : null,
        `(?<string>${quoted})`,
        '(?<number>\\b\\d[\\d_]*(?:\\.\\d+)?\\b)',
        keywords === '' ? null : `(?<keyword>\\b(?:${keywords.replace(/ /g, '|')})\\b)`,
        '(?<call>\\b[A-Za-z_$][\\w$]*(?=\\s*\\())',
      ].filter((part) => part !== null)
      const pattern = new RegExp(parts.join('|'), isSql ? 'gi' : 'g')
      const kindOf = (groups) => {
        if (groups.comment !== undefined) return 'comment'
        if (groups.string !== undefined) return 'string'
        if (groups.number !== undefined) return 'number'
        if (groups.keyword !== undefined) return 'keyword'
        if (groups.call !== undefined) return 'call'
        return undefined
      }
      let out = ''
      let cursor = 0
      for (const match of text.matchAll(pattern)) {
        out += escapeHtml(text.slice(cursor, match.index))
        const name = kindOf(match.groups ?? {})
        out += name === undefined ? escapeHtml(match[0]) : token(name, match[0])
        cursor = match.index + match[0].length
      }
      return out + escapeHtml(text.slice(cursor))
    }

    /** Tags, attribute names, and their values. */
    function highlightMarkup(text) {
      const pattern = /(?<comment><!--[\s\S]*?-->)|(?<tag><\/?)(?<name>[A-Za-z][\w:-]*)|(?<attr>[A-Za-z_:][\w:.-]*)(?=\s*=)|(?<value>"[^"]*"|'[^']*')/g
      let out = ''
      let cursor = 0
      for (const match of text.matchAll(pattern)) {
        out += escapeHtml(text.slice(cursor, match.index))
        const groups = match.groups ?? {}
        if (groups.comment !== undefined) out += token('comment', match[0])
        else if (groups.tag !== undefined) out += `${token('tag', groups.tag)}${token('name', groups.name)}`
        else if (groups.attr !== undefined) out += token('attr', match[0])
        else out += token('string', match[0])
        cursor = match.index + match[0].length
      }
      return out + escapeHtml(text.slice(cursor))
    }

    /** Headings, emphasis, inline code, and list markers in a Markdown block. */
    function highlightMarkdown(text) {
      const pattern = /(?<heading>^#{1,6} .*$)|(?<fence>^\s*```.*$)|(?<quote>^\s*> .*$)|(?<bullet>^\s*[-*+] )|(?<bold>\*\*[^*\n]+\*\*)|(?<code>`[^`\n]+`)/gm
      let out = ''
      let cursor = 0
      for (const match of text.matchAll(pattern)) {
        out += escapeHtml(text.slice(cursor, match.index))
        const groups = match.groups ?? {}
        if (groups.heading !== undefined) out += token('heading', match[0])
        else if (groups.fence !== undefined) out += token('comment', match[0])
        else if (groups.quote !== undefined) out += token('comment', match[0])
        else if (groups.bullet !== undefined) out += token('keyword', match[0])
        else if (groups.bold !== undefined) out += token('bold', match[0])
        else out += token('string', match[0])
        cursor = match.index + match[0].length
      }
      return out + escapeHtml(text.slice(cursor))
    }

    /**
     * The file name a Markdown image path points at. Pasted images are stored
     * flat in `_img/`, whatever relative prefix the note needs to reach it.
     */
    function imageName(source) {
      const text = String(source ?? '')
      const cut = text.lastIndexOf('/')
      return cut < 0 ? text : text.slice(cut + 1)
    }

    /**
     * Where the browser should load an image from: an external URL is used as
     * written, a stored `_img/…` file is served by the Host, and anything else
     * stays literal text.
     */
    function imageSource(source) {
      const text = String(source ?? '')
      if (/^https?:\/\//i.test(text) || /^data:image\//i.test(text)) return text
      if (/(?:^|\/)_img\//.test(text)) return `/notes-img/${encodeURIComponent(imageName(text))}`
      return undefined
    }

    /** Inline Markdown → HTML for the editable surface. */
    function inlineHtml(text) {
      const pattern = new RegExp(INLINE_SOURCE, 'g')
      let out = ''
      let cursor = 0
      let match
      while ((match = pattern.exec(text)) !== null) {
        out += escapeHtml(text.slice(cursor, match.index))
        const token = match[0]
        if (token[0] === '\\') out += escapeHtml(token.slice(1))
        else if (token[0] === '`') out += `<code>${escapeHtml(token.slice(1, -1))}</code>`
        else if (token.startsWith('**') || token.startsWith('__')) out += `<strong>${inlineHtml(token.slice(2, -2))}</strong>`
        else if (token[0] === '*' || token[0] === '_') out += `<em>${inlineHtml(token.slice(1, -1))}</em>`
        else if (token[0] === '!') {
          const image = /^!\[([^\]]*)\]\(([^)\s]+)\)$/.exec(token)
          const source = image === null ? undefined : imageSource(image[2])
          if (image === null || source === undefined) out += escapeHtml(token)
          else {
            out += `<img src="${escapeHtml(source)}" alt="${escapeHtml(image[1])}" data-name="${escapeHtml(imageName(image[2]))}">`
          }
        }
        else {
          const link = /^\[([^\]]+)\]\(([^)\s]+)\)$/.exec(token)
          if (link === null || !/^(?:https?:\/\/|mailto:|\/|#)/i.test(link[2])) out += escapeHtml(token)
          else out += `<a href="${escapeHtml(link[2])}" target="_blank" rel="noreferrer noopener">${inlineHtml(link[1])}</a>`
        }
        cursor = match.index + token.length
      }
      out += escapeHtml(text.slice(cursor))
      return out
    }

    /** One table row split on unescaped pipes, edge pipes dropped. */
    function splitRow(line) {
      const cells = []
      let current = ''
      const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '')
      for (let i = 0; i < trimmed.length; i += 1) {
        const char = trimmed[i]
        if (char === '\\' && trimmed[i + 1] === '|') {
          current += '\\|'
          i += 1
          continue
        }
        if (char === '|') {
          cells.push(current.trim())
          current = ''
          continue
        }
        current += char
      }
      cells.push(current.trim())
      return cells
    }

    /** `---`, `:--`, `--:` and `:-:` in the separator row. */
    const TABLE_RULE = /^\s*\|?\s*:?-{1,}:?\s*(?:\|\s*:?-{1,}:?\s*)*\|?\s*$/

    function isTableStart(lines, index) {
      const head = lines[index]
      const rule = lines[index + 1]
      if (head === undefined || rule === undefined) return false
      if (!head.includes('|') || head.trim() === '') return false
      if (!TABLE_RULE.test(rule) || rule.trim() === '') return false
      return splitRow(head).length === splitRow(rule).length
    }

    function alignOf(rule) {
      const cell = rule.trim().replace(/^\|/, '').replace(/\|$/, '').split('|')[0].trim()
      const left = cell.startsWith(':')
      const right = cell.endsWith(':')
      if (left && right) return 'center'
      if (right) return 'right'
      if (left) return 'left'
      return ''
    }

    function tableHtml(lines, index) {
      const header = splitRow(lines[index])
      const rule = splitRow(lines[index + 1])
      const aligns = rule.map(alignOf)
      const cell = (tag, text, column) => {
        const align = aligns[column] ?? ''
        // An empty cell needs a line box, or it collapses to its padding.
        const content = text === '' ? '<br>' : inlineHtml(text)
        return `<${tag}${align === '' ? '' : ` align="${align}"`}>${content}</${tag}>`
      }
      const rows = []
      let cursor = index + 2
      while (cursor < lines.length && lines[cursor].includes('|') && lines[cursor].trim() !== '') {
        rows.push(splitRow(lines[cursor]))
        cursor += 1
      }
      const head = `<thead><tr>${header.map((text, column) => cell('th', text, column)).join('')}</tr></thead>`
      const body = rows.length === 0
        ? ''
        : `<tbody>${rows.map((row) => `<tr>${header.map((_, column) => cell('td', row[column] ?? '', column)).join('')}</tr>`).join('')}</tbody>`
      return { html: `<table>${head}${body}</table>`, next: cursor }
    }

    // ------------------------------------------------------------------ lists

    /**
     * Markdown → a list tree. A deeper indent starts a nested list under the
     * previous item, which is what Tab produces in the editor and what makes the
     * indentation survive a round trip.
     * @param lines - the document split into lines.
     * @param start - index of the first list line.
     * @returns the rendered HTML and the index after the last list line.
     */
    function parseList(lines, start) {
      const roots = []
      /** Entries are `{ indent, list }`; the last one is the deepest list. */
      const stack = []
      let index = start
      while (index < lines.length) {
        const ordered = ORDERED.exec(lines[index])
        const bullet = ordered === null ? BULLET.exec(lines[index]) : null
        const match = ordered ?? bullet
        if (match === null) break
        const indent = match[1].length
        const text = ordered === null ? bullet[2] : ordered[3]
        const tag = ordered === null ? 'ul' : 'ol'
        const first = ordered === null ? 1 : Number(ordered[2]) || 1

        // Dedent past every list that is deeper than this line.
        while (stack.length > 0 && indent < stack[stack.length - 1].indent) stack.pop()
        // A different marker at the same indent starts a sibling list.
        while (stack.length > 0 && indent === stack[stack.length - 1].indent
          && stack[stack.length - 1].list.tag !== tag) stack.pop()

        const parent = stack[stack.length - 1]
        let list
        if (parent === undefined) {
          list = { tag, start: first, items: [] }
          roots.push(list)
          stack.push({ indent, list })
        } else if (indent === parent.indent) {
          list = parent.list
        } else {
          const owner = parent.list.items[parent.list.items.length - 1]
          list = { tag, start: first, items: [] }
          if (owner === undefined) {
            // Nothing to nest under: keep it as a sibling list rather than lose it.
            roots.push(list)
            stack.push({ indent, list })
          } else {
            owner.lists.push(list)
            stack.push({ indent, list })
          }
        }
        list.items.push({ text, lists: [] })
        index += 1
      }

      const render = (list) => {
        const attributes = list.tag === 'ol' && list.start !== 1 ? ` start="${list.start}"` : ''
        const items = list.items.map((item) => `<li>${inlineHtml(item.text)}${item.lists.map(render).join('')}</li>`)
        return `<${list.tag}${attributes}>${items.join('')}</${list.tag}>`
      }
      return { html: roots.map(render).join(''), next: index }
    }

    /**
     * Markdown → HTML for the editable surface. The surface is seeded once per
     * note from this string and then owned by the browser: React must never
     * reconcile children inside a contenteditable, or every keystroke would be
     * overwritten and the caret lost.
     */
    function markdownToHtml(markdown) {
      const lines = String(markdown).replace(/\r\n?/g, '\n').split('\n')
      const out = []
      let index = 0
      while (index < lines.length) {
        const line = lines[index]
        if (line.trim() === '') {
          index += 1
          continue
        }

        if (isTableStart(lines, index)) {
          const table = tableHtml(lines, index)
          out.push(table.html)
          index = table.next
          continue
        }

        if (FENCE.test(line)) {
          const body = []
          index += 1
          while (index < lines.length && !FENCE_END.test(lines[index])) {
            body.push(lines[index])
            index += 1
          }
          if (index < lines.length) index += 1
          const language = normalizeLang(FENCE.exec(line)?.[2] ?? '')
          const code = body.join('\n')
          out.push(`<pre data-lang="${language}"><code>${code === '' ? '<br>' : highlightCode(code, language)}</code></pre>`)
          continue
        }

        const heading = HEADING.exec(line)
        if (heading !== null) {
          const level = heading[1].length
          out.push(`<h${level}>${inlineHtml(heading[2])}</h${level}>`)
          index += 1
          continue
        }

        if (RULE.test(line)) {
          out.push('<hr>')
          index += 1
          continue
        }

        if (QUOTE.test(line)) {
          const quoted = []
          while (index < lines.length && lines[index].trim() !== '' && QUOTE.test(lines[index])) {
            quoted.push(QUOTE.exec(lines[index])[1])
            index += 1
          }
          out.push(`<blockquote>${inlineHtml(quoted.join('\n'))}</blockquote>`)
          continue
        }

        if (BULLET.test(line) || ORDERED.test(line)) {
          const list = parseList(lines, index)
          out.push(list.html)
          index = list.next
          continue
        }

        const paragraph = []
        while (index < lines.length) {
          const next = lines[index]
          if (next.trim() === '' || FENCE.test(next) || HEADING.test(next) || RULE.test(next)
            || QUOTE.test(next) || BULLET.test(next) || ORDERED.test(next)) break
          paragraph.push(next.trim())
          index += 1
        }
        out.push(`<p>${paragraph.map(inlineHtml).join('<br>')}</p>`)
      }
      return out.join('')
    }

    // ------------------------------------------------------------------ icons

    /** Guide-card glyph; the guide draws it at its own size. */
    function NotesGlyph({ size = 24, className }) {
      return h('svg', {
        width: size,
        height: size,
        viewBox: '0 0 24 24',
        className,
        fill: 'none',
        'aria-hidden': true,
      },
      h('path', { d: 'M6 3.5h8.5L18 7v13.5H6z', stroke: 'currentColor', strokeWidth: 1.4, strokeLinejoin: 'round' }),
      h('path', { d: 'M14.5 3.5V7H18', stroke: 'currentColor', strokeWidth: 1.4, strokeLinejoin: 'round' }),
      h('path', { d: 'M9 11.5h6M9 15h4', stroke: 'currentColor', strokeWidth: 1.4, strokeLinecap: 'round' }))
    }

    function PlusIcon() {
      return h('svg', {
        width: 12, height: 12, viewBox: '0 0 12 12', fill: 'none', 'aria-hidden': true,
        style: { display: 'block', flex: 'none' },
      }, h('path', { d: 'M6 2.4v7.2M2.4 6h7.2', stroke: 'currentColor', strokeWidth: 1.2, strokeLinecap: 'round' }))
    }

    function ChevronIcon({ open }) {
      return h('svg', {
        width: 10, height: 10, viewBox: '0 0 12 12', fill: 'none', 'aria-hidden': true,
        style: { display: 'block', flex: 'none', transform: open ? 'rotate(90deg)' : 'none' },
      }, h('path', {
        d: 'M4.5 2.5 8 6l-3.5 3.5',
        stroke: 'currentColor', strokeWidth: 1.4, strokeLinecap: 'round', strokeLinejoin: 'round',
      }))
    }

    function FolderIcon() {
      return h('svg', {
        width: 13, height: 13, viewBox: '0 0 14 14', fill: 'none', 'aria-hidden': true,
        style: { display: 'block', flex: 'none' },
      },
      h('path', { d: 'M1.8 3.4h3.4l1 1.4h6v6.1H1.8z', stroke: 'currentColor', strokeWidth: 1.2, strokeLinejoin: 'round' }))
    }

    function SearchIcon() {
      return h('svg', {
        width: 12, height: 12, viewBox: '0 0 12 12', fill: 'none', 'aria-hidden': true,
        style: { display: 'block', flex: 'none' },
      },
      h('circle', { cx: 5.2, cy: 5.2, r: 3.2, stroke: 'currentColor', strokeWidth: 1.2 }),
      h('path', { d: 'M7.6 7.6 10 10', stroke: 'currentColor', strokeWidth: 1.2, strokeLinecap: 'round' }))
    }

    function MoreIcon() {
      return h('svg', {
        width: 12, height: 12, viewBox: '0 0 12 12', fill: 'currentColor', 'aria-hidden': true,
        style: { display: 'block', flex: 'none' },
      },
      h('circle', { cx: 2.6, cy: 6, r: 1 }),
      h('circle', { cx: 6, cy: 6, r: 1 }),
      h('circle', { cx: 9.4, cy: 6, r: 1 }))
    }

    function CollapseIcon() {
      return h('svg', {
        width: 14, height: 14, viewBox: '0 0 14 14', fill: 'none', 'aria-hidden': true,
        style: { display: 'block', flex: 'none' },
      }, h('path', {
        d: 'M5.5 3.5 9.5 7l-4 3.5',
        stroke: 'currentColor',
        strokeWidth: 1.4,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
      }))
    }

    /** Knowledge base glyph for the composer menu: stacked notes on a shelf. */
    function KnowledgeIcon({ size = 16, className }) {
      return h('svg', {
        width: size, height: size, viewBox: '0 0 16 16', fill: 'none',
        className, 'aria-hidden': true, style: { display: 'block', flex: 'none' },
      },
      h('rect', { x: 2.5, y: 2.5, width: 11, height: 2.6, rx: 0.9, stroke: 'currentColor', strokeWidth: 1.1 }),
      h('rect', { x: 3.5, y: 6.4, width: 9, height: 2.6, rx: 0.9, stroke: 'currentColor', strokeWidth: 1.1 }),
      h('rect', { x: 2.5, y: 10.3, width: 11, height: 2.6, rx: 0.9, stroke: 'currentColor', strokeWidth: 1.1 }))
    }

    /** Settings gear: the way into the repository dialog, always visible. */
    function GearIcon() {
      return h('svg', {
        width: 13, height: 13, viewBox: '0 0 14 14', fill: 'none', 'aria-hidden': true,
        style: { display: 'block', flex: 'none' },
      },
      h('circle', { cx: 7, cy: 7, r: 2.1, stroke: 'currentColor', strokeWidth: 1.2 }),
      h('path', {
        d: 'M7 1.6v1.5M7 10.9v1.5M1.6 7h1.5M10.9 7h1.5M3.2 3.2l1.1 1.1M9.7 9.7l1.1 1.1M10.8 3.2 9.7 4.3M4.3 9.7 3.2 10.8',
        stroke: 'currentColor',
        strokeWidth: 1.2,
        strokeLinecap: 'round',
      }))
    }

    /** Directory column toggle: a panel outline with its left column marked. */
    function TreeIcon() {
      return h('svg', {
        width: 14, height: 14, viewBox: '0 0 14 14', fill: 'none', 'aria-hidden': true,
        style: { display: 'block', flex: 'none' },
      },
      h('rect', { x: 2, y: 2.5, width: 10, height: 9, rx: 1.6, stroke: 'currentColor', strokeWidth: 1.2 }),
      h('path', { d: 'M5.6 2.5v9', stroke: 'currentColor', strokeWidth: 1.2 }))
    }

    // ----------------------------------------------------------------- styles

    // Component-local, so unmounting either surface removes the rules again.
    // Every colour, radius, and size reads a host token; a missing token falls
    // back to a neutral value rather than a literal palette.
    const CSS = `
.dsh-notes-context{display:flex;align-items:center;gap:6px;min-width:0;margin-right:auto;align-self:flex-start;font-size:calc(var(--dsh-content-font-size-secondary, 13px) - 1px);line-height:calc(20px + var(--dsh-content-font-delta-secondary, 0px));color:var(--dsw-alias-label-tertiary)}
.dsh-notes-context-label{flex:none;white-space:nowrap;color:inherit}
.dsh-notes-context-select{min-width:0;max-width:240px;height:calc(22px + var(--dsh-content-font-delta-secondary, 0px));padding:0 4px;border:1px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-sm,6px);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-secondary);font-family:inherit;font-size:inherit;line-height:inherit;cursor:pointer}
.dsh-notes-context-select:hover{border-color:var(--dsw-alias-border-l2)}
.dsh-notes-context-select:focus{outline:2px solid var(--dsw-alias-border-selected);outline-offset:1px}
.dsh-notes-context-status{flex:none;white-space:nowrap;font-size:inherit;line-height:inherit;color:var(--dsw-alias-label-tertiary)}
.dsh-notes-context-status[data-kind="ok"]{color:var(--dsw-alias-state-success-primary)}
.dsh-notes-page{display:flex;flex:1 1 auto;flex-direction:column;min-width:0;height:100%;min-height:0;box-sizing:border-box;position:relative;color:var(--dsw-alias-label-primary);font-size:var(--dsh-content-font-size-secondary,13px);line-height:1.5}
.dsh-notes-page-head{display:flex;align-items:center;gap:4px;flex:none;padding:8px 8px 6px 12px;border-bottom:1px solid var(--dsw-alias-border-l1)}
.dsh-notes-page-title{flex:1 1 auto;min-width:0;font-size:13px;font-weight:600;line-height:1.3;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.dsh-notes-page-body{flex:1 1 auto;min-height:0;display:flex;min-width:0}
.dsh-notes-surface{flex:1 1 auto;min-width:0;min-height:0;display:flex;flex-direction:column;position:relative}
.dsh-notes-sr{position:absolute;width:1px;height:1px;margin:-1px;padding:0;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap;border:0}
.dsh-notes-panel-spacer{flex:1 1 auto}
.dsh-notes-btn{display:inline-flex;align-items:center;gap:5px;height:24px;padding:0 8px;border:none;border-radius:var(--dsw-radius-sm,6px);background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:12px;line-height:1;white-space:nowrap;cursor:pointer}
.dsh-notes-btn:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.dsh-notes-btn:focus-visible{outline:2px solid var(--dsw-alias-border-selected);outline-offset:1px}
.dsh-notes-btn[data-danger="true"]{color:var(--dsw-alias-state-error-primary)}
.dsh-notes-btn[data-danger="true"]:hover{background:var(--dsw-alias-interactive-bg-hover-danger);color:var(--dsw-alias-state-error-primary)}
.dsh-notes-iconbtn{display:inline-flex;align-items:center;justify-content:center;width:24px;height:24px;padding:0;border:none;border-radius:var(--dsw-radius-sm,6px);background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer;flex:none}
.dsh-notes-iconbtn:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.dsh-notes-iconbtn:focus-visible{outline:2px solid var(--dsw-alias-border-selected);outline-offset:1px}
.dsh-notes-tree{flex:none;width:200px;display:flex;flex-direction:column;min-height:0;border-right:1px solid var(--dsw-alias-border-l1);position:relative}
.dsh-notes-tree-head{display:flex;align-items:center;gap:4px;flex:none;padding:6px 6px 4px 10px}
.dsh-notes-tree-title{min-width:0;font-size:13px;font-weight:600;line-height:1;color:var(--dsw-alias-label-secondary);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.dsh-notes-search{display:flex;align-items:center;gap:5px;flex:none;margin:0 8px 4px;padding:0 7px;height:26px;box-sizing:border-box;border:1px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-sm,6px);color:var(--dsw-alias-label-caption);background:var(--dsw-alias-bg-layer-1)}
.dsh-notes-search:focus-within{border-color:var(--dsw-alias-border-l2);color:var(--dsw-alias-label-secondary)}
.dsh-notes-search-input{flex:1 1 auto;min-width:0;height:100%;padding:0;border:none;background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:12px;outline:none}
.dsh-notes-search-input::placeholder{color:var(--dsw-alias-label-caption)}
.dsh-notes-search-clear{flex:none;width:16px;height:16px;padding:0;border:none;border-radius:50%;background:transparent;color:var(--dsw-alias-label-caption);font:inherit;font-size:12px;line-height:1;cursor:pointer}
.dsh-notes-search-clear:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.dsh-notes-import{margin:0 8px 6px;padding:4px 8px;border-radius:var(--dsw-radius-sm,6px);background:var(--dsw-alias-interactive-bg-hover);font-size:11px;line-height:16px;color:var(--dsw-alias-label-secondary)}
.dsh-notes-tree-rows{flex:1 1 auto;min-height:0;overflow-y:auto;display:flex;flex-direction:column;gap:0;padding:0 6px 8px}
.dsh-notes-tree-row{display:flex;align-items:center;gap:4px;flex:none;height:29px;padding:0 3px 0 4px;box-sizing:border-box;border:none;border-radius:var(--dsw-radius-sm,6px);background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:13px;line-height:1;text-align:left;cursor:pointer;width:100%}
.dsh-notes-tree-row:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.dsh-notes-tree-row[data-active="true"]{background:var(--dsw-alias-interactive-bg-hover-solid,var(--dsw-alias-interactive-bg-hover));color:var(--dsw-alias-label-primary);font-weight:600}
.dsh-notes-tree-row[data-drop="true"]{outline:2px dashed var(--dsw-alias-border-selected);outline-offset:-2px}
.dsh-notes-tree-row:focus-visible{outline:2px solid var(--dsw-alias-border-selected);outline-offset:-2px}
.dsh-notes-tree-caret{flex:none;display:inline-flex;align-items:center;justify-content:center;width:14px;height:14px;padding:0;border:none;background:transparent;color:inherit;cursor:pointer}
.dsh-notes-tree-spacer{flex:none;width:14px}
.dsh-notes-tree-icon{flex:none;display:inline-flex;align-items:center;color:var(--dsw-alias-label-caption)}
.dsh-notes-tree-label{flex:1 1 auto;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.dsh-notes-tree-count{flex:none;color:var(--dsw-alias-label-caption);font-size:12px;font-weight:400;padding-left:4px}
.dsh-notes-tree-action{flex:none;display:inline-flex;align-items:center;justify-content:center;width:20px;height:20px;padding:0;border:none;border-radius:4px;background:transparent;color:var(--dsw-alias-label-caption);cursor:pointer;opacity:0}
.dsh-notes-tree-row:hover .dsh-notes-tree-action,.dsh-notes-tree-row[data-menu="true"] .dsh-notes-tree-action{opacity:1}
.dsh-notes-tree-action:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.dsh-notes-tree-empty{padding:10px 8px;color:var(--dsw-alias-label-caption);font-size:13px;line-height:1.5}
.dsh-notes-tree-path{display:block;color:var(--dsw-alias-label-caption);font-size:12px;line-height:1.3;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;font-weight:400}
.dsh-notes-git{flex:none;display:flex;flex-direction:column;gap:4px;padding:6px;border-top:1px solid var(--dsw-alias-border-l1)}
.dsh-notes-git-head{display:flex;align-items:center;gap:4px}
.dsh-notes-git-gear,.dsh-notes-git-folder{color:var(--dsw-alias-label-secondary)}
.dsh-notes-git-sync{flex:1 1 auto;min-width:0;display:flex;align-items:center;justify-content:center;height:26px;padding:0 8px;border:none;border-radius:var(--dsw-radius-sm,6px);background:var(--dsw-alias-button-contrast-fill);color:var(--dsw-alias-label-primary-foreground);font:inherit;font-size:12px;line-height:1;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;cursor:pointer}
.dsh-notes-git-sync:hover{opacity:.86}
.dsh-notes-git-sync:disabled{cursor:default;opacity:.55}
.dsh-notes-git-sync:focus-visible{outline:2px solid var(--dsw-alias-border-selected);outline-offset:1px}
.dsh-notes-git-target{display:block;width:100%;padding:0;border:none;background:transparent;color:var(--dsw-alias-label-caption);font:inherit;font-size:11px;line-height:1.3;text-align:left;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;direction:rtl;cursor:pointer}
.dsh-notes-git-target:hover{color:var(--dsw-alias-label-secondary);text-decoration:underline}
.dsh-notes-git-status{font-size:11px;line-height:1.35;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere}
.dsh-notes-git-status[data-kind="ok"]{color:var(--dsw-alias-label-secondary)}
.dsh-notes-git-status[data-kind="error"]{color:var(--dsw-alias-state-error-primary)}
.dsh-notes-modal{position:fixed;inset:0;z-index:2147483000;display:flex;align-items:center;justify-content:center;padding:24px;box-sizing:border-box;isolation:isolate;background:rgba(0,0,0,.5);pointer-events:auto}
.dsh-notes-modal-card{position:relative;display:flex;flex-direction:column;gap:10px;width:min(520px,100%);max-height:calc(100vh - 48px);overflow-y:auto;box-sizing:border-box;padding:16px 18px 14px;border:1px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-lg,12px);background:var(--dsw-alias-bg-overlay,var(--dsw-alias-bg-layer-1));color:var(--dsw-alias-label-primary);box-shadow:0 24px 64px rgba(0,0,0,.45)}
.dsh-notes-modal-head{display:flex;align-items:center;gap:6px}
.dsh-notes-modal-title{flex:1 1 auto;min-width:0;font-size:14px;font-weight:600;line-height:1.3;color:var(--dsw-alias-label-primary)}
.dsh-notes-modal-close{font-size:18px;line-height:1}
.dsh-notes-modal-lead{margin:0;font-size:12px;line-height:1.5;color:var(--dsw-alias-label-secondary)}
.dsh-notes-modal-actions{display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin-top:4px}
.dsh-notes-git-field{display:flex;flex-direction:column;gap:4px;min-width:0;flex:1 1 150px}
.dsh-notes-git-label{font-size:11px;line-height:1.3;color:var(--dsw-alias-label-secondary)}
.dsh-notes-git-row{display:flex;gap:10px}
.dsh-notes-git-input{width:100%;box-sizing:border-box;height:28px;padding:0 8px;border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-sm,6px);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font:inherit;font-size:12px;outline:none}
.dsh-notes-git-input::placeholder{color:var(--dsw-alias-label-caption)}
.dsh-notes-git-input:focus{border-color:var(--dsw-alias-border-selected)}
.dsh-notes-git-hint{font-size:10px;line-height:1.4;color:var(--dsw-alias-label-caption)}
.dsh-notes-git-steps{padding:8px 10px;border-radius:var(--dsw-radius-sm,6px);background:var(--dsw-alias-bg-layer-2)}
.dsh-notes-git-steps .dsh-notes-git-hint{white-space:pre-line;color:var(--dsw-alias-label-secondary)}
.dsh-notes-btn[data-primary="true"]{background:var(--dsw-alias-button-contrast-fill);color:var(--dsw-alias-label-primary-foreground)}
.dsh-notes-btn:disabled{cursor:default;opacity:.5}
.dsh-notes-rename{flex:1 1 auto;min-width:0;height:20px;padding:0 4px;border:1px solid var(--dsw-alias-border-l2);border-radius:4px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font:inherit;font-size:12px;outline:none}
.dsh-notes-menu{position:absolute;z-index:8;display:flex;flex-direction:column;min-width:184px;padding:4px;box-sizing:border-box;border:1px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-md,8px);background:var(--dsw-alias-bg-overlay,var(--dsw-alias-bg-layer-1));box-shadow:0 10px 28px rgba(0,0,0,.28)}
.dsh-notes-menu-item{display:flex;align-items:center;gap:10px;width:100%;height:26px;padding:0 8px;border:none;border-radius:var(--dsw-radius-sm,6px);background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:12px;line-height:1;text-align:left;cursor:pointer}
.dsh-notes-menu-item:hover{background:var(--dsw-alias-interactive-bg-hover)}
.dsh-notes-menu-item[data-danger="true"]{color:var(--dsw-alias-state-error-primary)}
.dsh-notes-menu-item[data-danger="true"]:hover{background:var(--dsw-alias-interactive-bg-hover-danger);color:var(--dsw-alias-state-error-primary)}
.dsh-notes-menu-item:focus-visible{outline:2px solid var(--dsw-alias-border-selected);outline-offset:-2px}
.dsh-notes-menu-label{flex:1 1 auto;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.dsh-notes-menu-hint{flex:none;color:var(--dsw-alias-label-caption);font-size:11px}
.dsh-notes-menu-sep{height:1px;margin:4px 6px;background:var(--dsw-alias-border-l1)}
.dsh-notes-menu-input{width:100%;box-sizing:border-box;height:26px;padding:0 8px;border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-sm,6px);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font:inherit;font-size:12px}
.dsh-notes-menu-input:focus{outline:2px solid var(--dsw-alias-border-selected);outline-offset:-1px}
.dsh-notes-table-tools{position:absolute;z-index:7;display:flex;align-items:center;gap:2px;padding:2px;box-sizing:border-box;border:1px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-md,8px);background:var(--dsw-alias-bg-overlay,var(--dsw-alias-bg-layer-1));box-shadow:0 6px 18px rgba(0,0,0,.22)}
.dsh-notes-table-tools .dsh-notes-btn{height:22px;font-size:11px;padding:0 6px}
.dsh-notes-table-tools .dsh-notes-table-sep{width:1px;height:14px;margin:0 2px;background:var(--dsw-alias-border-l1)}
.dsh-notes-code-tools{position:absolute;z-index:7;display:flex;align-items:center;gap:6px;padding:3px 4px 3px 8px;box-sizing:border-box;border:1px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-md,8px);background:var(--dsw-alias-bg-overlay,var(--dsw-alias-bg-layer-1));box-shadow:0 6px 18px rgba(0,0,0,.22)}
.dsh-notes-code-label{font-size:11px;line-height:1;color:var(--dsw-alias-label-caption);white-space:nowrap}
.dsh-notes-code-select{height:24px;padding:0 6px;border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-sm,6px);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font:inherit;font-size:12px;cursor:pointer}
.dsh-notes-code-select:focus{outline:2px solid var(--dsw-alias-border-selected);outline-offset:1px}
.dsh-notes-rich{flex:1 1 auto;min-height:0;overflow-y:auto;padding:12px 14px 48px;font-size:var(--dsh-content-font-size,14px);line-height:1.75;overflow-wrap:anywhere;outline:none;cursor:text;caret-color:var(--dsw-alias-label-primary)}
.dsh-notes-rich:focus{outline:none}
.dsh-notes-rich :is(h1,h2,h3,h4,h5,h6){margin:14px 0 6px;line-height:1.35;min-height:1.35em}
.dsh-notes-rich h1{font-size:1.5em;font-weight:650}
.dsh-notes-rich h2{font-size:1.3em;font-weight:650}
.dsh-notes-rich h3{font-size:1.15em;font-weight:600}
.dsh-notes-rich h4{font-size:1.05em;font-weight:600}
.dsh-notes-rich h5,.dsh-notes-rich h6{font-size:1em;font-weight:600}
.dsh-notes-rich :is(ul,ol){margin:0 0 8px;padding-left:22px}
.dsh-notes-rich table{border-collapse:collapse;table-layout:fixed;width:100%;margin:8px 0;font-size:inherit}
.dsh-notes-rich :is(th,td){box-sizing:border-box;min-width:3em;padding:5px 8px;border:1px solid var(--dsw-alias-border-l1);vertical-align:top;text-align:left;overflow-wrap:anywhere}
.dsh-notes-rich th{background:var(--dsw-alias-bg-layer-2);font-weight:600}
.dsh-notes-rich :is(th,td):empty{min-height:1.75em}
.dsh-notes-rich thead tr:first-child th{border-top-width:1px}
.dsh-notes-rich blockquote{margin:8px 0;padding-left:12px;border-left:2px solid var(--dsw-alias-border-l2)}
.dsh-notes-rich pre{margin:8px 0;min-height:1.75em;padding:10px 12px;border-radius:var(--dsw-radius-sm,6px);background:var(--dsw-alias-markdown-code-block,var(--dsw-alias-bg-layer-2));overflow-x:auto;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px}
.dsh-notes-rich pre code{font:inherit;color:var(--dsw-alias-label-secondary);white-space:pre}
.dsh-notes-rich .dsh-tok-comment{color:var(--dsw-alias-label-caption);font-style:italic}
.dsh-notes-rich .dsh-tok-keyword{color:var(--dsw-alias-state-done-primary)}
.dsh-notes-rich .dsh-tok-string{color:var(--dsw-alias-state-success-primary)}
.dsh-notes-rich .dsh-tok-number{color:var(--dsw-alias-state-warn-primary)}
.dsh-notes-rich .dsh-tok-call{color:var(--dsw-alias-link)}
.dsh-notes-rich .dsh-tok-tag{color:var(--dsw-alias-label-secondary)}
.dsh-notes-rich .dsh-tok-name{color:var(--dsw-alias-state-error-primary)}
.dsh-notes-rich .dsh-tok-attr{color:var(--dsw-alias-state-warn-primary)}
.dsh-notes-rich .dsh-tok-heading{color:var(--dsw-alias-label-primary);font-weight:600}
.dsh-notes-rich .dsh-tok-bold{color:var(--dsw-alias-label-primary);font-weight:600}
.dsh-notes-rich img{max-width:100%;height:auto;border-radius:var(--dsw-radius-sm,6px);vertical-align:top}
.dsh-notes-rich img[data-name]{cursor:zoom-in}
.dsh-notes-rich a{color:var(--dsw-alias-link);text-decoration:none}
.dsh-notes-rich a:hover{text-decoration:underline}
.dsh-notes-source{flex:1 1 auto;width:100%;min-height:0;box-sizing:border-box;resize:none;border:none;background:transparent;color:var(--dsw-alias-label-primary);font-family:inherit;font-size:var(--dsh-content-font-size,14px);line-height:1.75;padding:12px 14px}
.dsh-notes-source:focus{outline:none}
.dsh-notes-source::placeholder{color:var(--dsw-alias-label-caption)}
.dsh-notes-page-foot{flex:none;display:flex;align-items:center;gap:8px;padding:6px 12px 8px;color:var(--dsw-alias-label-caption);font-size:12px;line-height:1.4}
.dsh-notes-foot-text{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dsh-notes-pick{margin:auto;display:flex;flex-direction:column;align-items:center;gap:10px;padding:28px 16px;text-align:center;color:var(--dsw-alias-label-secondary);font-size:12px;line-height:1.5}
.dsh-notes-pick-title{font-size:13px;color:var(--dsw-alias-label-primary)}
`

    // ------------------------------------------------------------------ model

    function truncate(text, max) {
      return text.length > max ? `${text.slice(0, max)}…` : text
    }

    /** Non-empty lines with their Markdown lead-in markers removed. */
    function noteLines(body) {
      const lines = []
      for (const line of String(body).split('\n')) {
        const text = line
          .replace(/^\s{0,3}(?:#{1,6}\s+|>\s?|[-*+]\s+|\d{1,9}[.)]\s+)/, '')
          .trim()
        if (text !== '') lines.push(text)
      }
      return lines
    }

    /** A note's label: its own title when it has one, else the first line. */
    function noteLabel(note, fallback) {
      if (note !== undefined && typeof note.title === 'string' && note.title.trim() !== '') {
        return truncate(note.title.trim(), 42)
      }
      const lines = note === undefined ? [] : noteLines(note.body)
      return lines.length === 0 ? fallback : truncate(lines[0], 42)
    }

    function matchesQuery(note, query) {
      const needle = query.toLowerCase()
      if (note.body.toLowerCase().includes(needle)) return true
      return typeof note.title === 'string' && note.title.toLowerCase().includes(needle)
    }

    // ------------------------------------------------------------------ hooks

    /** One module-level lifecycle hook: flush and follow other tabs while any surface is mounted. */
    function installSharedStorage() {
      const onPageHide = () => { flushWrite() }
      const onStorage = (event) => {
        if (event.key === null || event.key === STORAGE_KEY) {
          // A write still pending here is newer than what that tab saw.
          if (writeTimer === 0) {
            adoptStore(readStore())
            maybeCloseOpenNote()
          }
          return
        }
        if (event.key === UI_KEY) {
          const next = readUi()
          uiState = { ...uiState, ...next }
          for (const listener of uiListeners) listener(uiState)
        }
      }
      window.addEventListener('pagehide', onPageHide)
      window.addEventListener('storage', onStorage)
      return () => {
        window.removeEventListener('pagehide', onPageHide)
        window.removeEventListener('storage', onStorage)
        flushWrite()
      }
    }

    function useNotebook() {
      const [value, setValue] = useState(storeSnapshot)
      useEffect(() => subscribeStore(setValue), [])
      return value
    }

    function useNotesUi() {
      const [value, setValue] = useState(uiSnapshot)
      useEffect(() => subscribeUi(setValue), [])
      return value
    }

    function useGitConfig() {
      const [value, setValue] = useState(gitSnapshot)
      useEffect(() => subscribeGit(setValue), [])
      return value
    }

    // ------------------------------------------------------------------- tree

    /**
     * The tree column: search, the folders and notes, and the row menu. It owns
     * no note text, so switching notes never remounts the editor.
     */
    function NotesTree({ t, store, ui, search, setSearch, onSelect, onNewNote, onNewFolder, activeId, imported = 0 }) {
      const [menu, setMenu] = useState(undefined)
      const [renaming, setRenaming] = useState(undefined)
      const [armed, setArmed] = useState(undefined)
      const [dropTarget, setDropTarget] = useState(undefined)
      const treeRef = useRef(null)

      const closeMenu = () => {
        setMenu(undefined)
        setArmed(undefined)
      }

      useEffect(() => {
        if (menu === undefined) return
        const onDown = (event) => {
          const node = treeRef.current
          if (node !== null && node.contains(event.target)) {
            // A row's own menu keeps its position; anything else closes it.
            if (event.target.closest?.('[data-notes-menu]') !== null) return
          }
          closeMenu()
        }
        const onKey = (event) => {
          if (event.key !== 'Escape') return
          event.stopPropagation()
          closeMenu()
        }
        window.addEventListener('pointerdown', onDown, true)
        window.addEventListener('keydown', onKey, true)
        return () => {
          window.removeEventListener('pointerdown', onDown, true)
          window.removeEventListener('keydown', onKey, true)
        }
      }, [menu])

      const query = search.trim()
      const searching = query !== ''
      const collapsed = new Set(ui.collapsed ?? [])

      const toggleFolder = (id) => {
        const next = collapsed.has(id)
          ? (ui.collapsed ?? []).filter((item) => item !== id)
          : [...(ui.collapsed ?? []), id]
        setUi({ collapsed: next })
      }

      const rename = (kind, id, value) => {
        const name = value.trim()
        if (name !== '') {
          if (kind === 'note') updateNote(id, { title: name })
          else updateFolder(id, { name })
        }
        setRenaming(undefined)
      }

      const path = (folderId) => folderPath(store.folders, folderId).map((folder) => folder.name).join(' / ')

      const menuItems = (kind, id, parentId) => {
        const items = []
        // The blank area below the tree: the two things one can create.
        if (kind === 'blank') {
          items.push({ id: 'add-note', label: t('newNote'), run: () => { closeMenu(); onNewNote(null) } })
          items.push({ id: 'add-folder', label: t('newFolder'), run: () => { closeMenu(); onNewFolder(null) } })
          return items
        }
        if (kind === 'folder') {
          items.push({ id: 'add-note', label: t('newNote'), run: () => { closeMenu(); onNewNote(id) } })
          items.push({ id: 'add-folder', label: t('newChildFolder'), run: () => { closeMenu(); onNewFolder(id) } })
          items.push({ id: 'sep1', separator: true })
          items.push({ id: 'rename', label: t('renameFolder'), run: () => { closeMenu(); setRenaming({ kind, id }) } })
          if (parentId !== null) {
            items.push({ id: 'move-root', label: t('moveToRoot'), run: () => { closeMenu(); moveFolderTo(id, null) } })
          }
          items.push({ id: 'sep2', separator: true })
          items.push({
            id: 'delete',
            label: armed === `folder:${id}` ? t('confirmDelete') : t('deleteFolder'),
            danger: true,
            run: () => {
              if (armed !== `folder:${id}`) { setArmed(`folder:${id}`); return }
              closeMenu()
              deleteFolderById(id)
            },
          })
          return items
        }
        items.push({ id: 'rename', label: t('renameNote'), run: () => { closeMenu(); setRenaming({ kind, id }) } })
        if (parentId !== null) {
          items.push({ id: 'move-root', label: t('moveToRoot'), run: () => { closeMenu(); moveNoteTo(id, null) } })
        }
        items.push({ id: 'sep1', separator: true })
        items.push({
          id: 'delete',
          label: armed === `note:${id}` ? t('confirmDelete') : t('delete'),
          danger: true,
          run: () => {
            if (armed !== `note:${id}`) { setArmed(`note:${id}`); return }
            closeMenu()
            deleteNoteById(id)
          },
        })
        return items
      }

      const openMenu = (event, kind, id, parentId) => {
        event.stopPropagation()
        const tree = treeRef.current
        if (tree === null) return
        const rect = tree.getBoundingClientRect()
        setArmed(undefined)
        // The rows are rebuilt on every render, so the delete item can change
        // its label while the menu stays open.
        setMenu({
          kind,
          id,
          parentId,
          left: Math.max(4, Math.min(event.clientX - rect.left, rect.width - 196)),
          top: Math.max(4, event.clientY - rect.top),
        })
      }

      const renderRow = (kind, node, depth, parentId) => {
        const id = node.id
        const isFolder = kind === 'folder'
        const isOpen = isFolder && !collapsed.has(id)
        const isRenaming = renaming !== undefined && renaming.kind === kind && renaming.id === id
        const active = !isFolder && id === activeId
        const label = isFolder ? node.name : noteLabel(node, t('untitled'))
        const dropHere = dropTarget === id

        const left = []
        if (isFolder) {
          left.push(h('button', {
            key: 'caret',
            type: 'button',
            className: 'dsh-notes-tree-caret',
            'aria-label': isOpen ? t('collapseFolder') : t('expandFolder'),
            'aria-expanded': isOpen ? 'true' : 'false',
            onClick: (event) => { event.stopPropagation(); toggleFolder(id) },
          }, h(ChevronIcon, { open: isOpen })))
          left.push(h('span', { key: 'icon', className: 'dsh-notes-tree-icon' }, h(FolderIcon, null)))
        } else {
          left.push(h('span', { key: 'spacer', className: 'dsh-notes-tree-spacer' }))
        }

        return h('div', {
          key: `${kind}:${id}`,
          className: 'dsh-notes-tree-row',
          role: 'treeitem',
          'aria-level': depth + 1,
          'aria-expanded': isFolder ? (isOpen ? 'true' : 'false') : undefined,
          'aria-current': active ? 'true' : undefined,
          'data-active': active ? 'true' : 'false',
          'data-drop': dropHere ? 'true' : 'false',
          'data-menu': menu !== undefined && menu.id === id ? 'true' : 'false',
          tabIndex: 0,
          title: isFolder ? (path(id) === '' ? label : `${path(id)} / ${label}`) : `${path(node.folderId)}${path(node.folderId) === '' ? '' : ' / '}${label}`,
          draggable: !isRenaming,
          onClick: () => {
            if (isRenaming) return
            if (isFolder) toggleFolder(id)
            else onSelect(id)
          },
          // Right-click is the second way into the row actions, so a folder or
          // a note can be renamed or deleted without hunting for the ⋯ button.
          onContextMenu: (event) => {
            if (isRenaming) return
            event.preventDefault()
            if (isFolder) {
              const row = typeof event.currentTarget?.closest === 'function'
                ? event.currentTarget.closest('.dsh-notes-tree-row')
                : null
              row?.focus?.({ preventScroll: true })
            }
            openMenu(event, kind, id, isFolder ? node.parentId : node.folderId)
          },
          onKeyDown: (event) => {
            if (event.key !== 'Enter' && event.key !== ' ') return
            event.preventDefault()
            if (isFolder) toggleFolder(id)
            else onSelect(id)
          },
          onDragStart: (event) => {
            event.dataTransfer?.setData('text/plain', `${kind}:${id}`)
            if (event.dataTransfer !== null) event.dataTransfer.effectAllowed = 'move'
          },
          onDragOver: (event) => {
            event.preventDefault()
            if (event.dataTransfer !== null) event.dataTransfer.dropEffect = 'move'
            if (dropTarget !== id) setDropTarget(id)
          },
          onDragLeave: () => {
            if (dropTarget === id) setDropTarget(undefined)
          },
          onDrop: (event) => {
            event.preventDefault()
            event.stopPropagation()
            setDropTarget(undefined)
            const data = event.dataTransfer?.getData('text/plain') ?? ''
            const [sourceKind, sourceId] = data.split(':')
            if (sourceId === undefined || sourceId === id) return
            const targetFolder = isFolder ? id : node.folderId
            if (sourceKind === 'note') moveNoteTo(sourceId, targetFolder)
            else if (sourceKind === 'folder') moveFolderTo(sourceId, isFolder ? id : null)
          },
        },
        ...left,
        isRenaming
          ? h('input', {
            key: 'rename',
            className: 'dsh-notes-rename',
            autoFocus: true,
            defaultValue: label,
            onClick: (event) => { event.stopPropagation() },
            onBlur: (event) => { rename(kind, id, event.target.value) },
            onKeyDown: (event) => {
              if (event.key === 'Enter') { event.preventDefault(); rename(kind, id, event.currentTarget.value) }
              if (event.key === 'Escape') { event.stopPropagation(); setRenaming(undefined) }
            },
          })
          : h('span', { key: 'label', className: 'dsh-notes-tree-label' }, label),
        isFolder && !isRenaming
          ? h('span', { key: 'count', className: 'dsh-notes-tree-count' }, String(countNotesIn(store, id)))
          : null,
        h('button', {
          key: 'more',
          type: 'button',
          className: 'dsh-notes-tree-action',
          'aria-label': t('rowMenu'),
          onClick: (event) => { openMenu(event, kind, id, isFolder ? node.parentId : node.folderId) },
        }, h(MoreIcon, null)))
      }

      const rows = []
      const walk = (parentId, depth) => {
        const { folders, notes } = childrenOf(store, parentId)
        for (const folder of folders) {
          rows.push(renderRow('folder', folder, depth, parentId))
          if (!collapsed.has(folder.id)) walk(folder.id, depth + 1)
        }
        for (const note of notes) rows.push(renderRow('note', note, depth, parentId))
      }

      if (searching) {
        const hits = store.notes
          .filter((note) => matchesQuery(note, query))
          .sort((a, b) => (b.updatedAt - a.updatedAt) || a.id.localeCompare(b.id))
        for (const note of hits) {
          const label = noteLabel(note, t('untitled'))
          const where = path(note.folderId)
          rows.push(h('div', {
            key: `hit:${note.id}`,
            className: 'dsh-notes-tree-row',
            role: 'treeitem',
            'aria-level': 1,
            'aria-current': note.id === activeId ? 'true' : undefined,
            'data-active': note.id === activeId ? 'true' : 'false',
            tabIndex: 0,
            title: label,
            onClick: () => { onSelect(note.id) },
            onContextMenu: (event) => {
              event.preventDefault()
              openMenu(event, 'note', note.id, note.folderId)
            },
            onKeyDown: (event) => {
              if (event.key !== 'Enter' && event.key !== ' ') return
              event.preventDefault()
              onSelect(note.id)
            },
          },
          h('span', { key: 'spacer', className: 'dsh-notes-tree-spacer' }),
          h('span', { key: 'label', className: 'dsh-notes-tree-label' },
            label,
            where === '' ? null : h('span', { className: 'dsh-notes-tree-path' }, where))))
        }
      } else {
        walk(null, 0)
      }

      return h('div', {
        ref: treeRef,
        className: 'dsh-notes-tree',
        role: 'navigation',
        'aria-label': t('treeLabel'),
        onDragOver: (event) => {
          if (event.target !== event.currentTarget) return
          event.preventDefault()
          if (dropTarget !== 'root') setDropTarget('root')
        },
        onDragLeave: () => { if (dropTarget === 'root') setDropTarget(undefined) },
        onDrop: (event) => {
          if (event.target !== event.currentTarget) return
          event.preventDefault()
          setDropTarget(undefined)
          const data = event.dataTransfer?.getData('text/plain') ?? ''
          const [sourceKind, sourceId] = data.split(':')
          if (sourceId === undefined) return
          if (sourceKind === 'note') moveNoteTo(sourceId, null)
          else if (sourceKind === 'folder') moveFolderTo(sourceId, null)
        },
      },
      h('div', { className: 'dsh-notes-tree-head' },
        h('span', { className: 'dsh-notes-tree-title' }, t('panelTitle')),
        searching || rows.length === 0
          ? null
          : h('span', { className: 'dsh-notes-tree-count' }, String(store.notes.length)),
        h('span', { className: 'dsh-notes-panel-spacer' }),
        h('button', {
          type: 'button',
          className: 'dsh-notes-iconbtn',
          'aria-label': t('newFolder'),
          title: t('newFolder'),
          onClick: () => { onNewFolder(null) },
        }, h(FolderIcon, null)),
        h('button', {
          type: 'button',
          className: 'dsh-notes-iconbtn',
          'aria-label': t('newNote'),
          title: t('newNote'),
          onClick: () => { onNewNote(null) },
        }, h(PlusIcon, null))),

      h('label', { className: 'dsh-notes-search' },
        h(SearchIcon, null),
        h('input', {
          className: 'dsh-notes-search-input',
          type: 'search',
          value: search,
          placeholder: t('searchPlaceholder'),
          'aria-label': t('searchPlaceholder'),
          onChange: (event) => { setSearch(event.target.value) },
          onKeyDown: (event) => {
            if (event.key !== 'Escape') return
            event.stopPropagation()
            setSearch('')
          },
        }),
        search === ''
          ? null
          : h('button', {
            type: 'button',
            className: 'dsh-notes-search-clear',
            'aria-label': t('clearSearch'),
            onClick: () => { setSearch('') },
          }, '×')),

      imported === 0
        ? null
        : h('div', { className: 'dsh-notes-import', role: 'status' }, t('importedNotes', { n: imported })),

      h('div', { className: 'dsh-notes-tree-rows', role: 'tree', 'data-drop': dropTarget === 'root' ? 'true' : 'false',
        // Right-clicking the empty space creates rather than acting on a row.
        onContextMenu: (event) => {
          const blank = event.target === event.currentTarget
            || (typeof event.target?.className === 'string' && event.target.className.includes('dsh-notes-tree-empty'))
          if (!blank) return
          event.preventDefault()
          openMenu(event, 'blank', undefined, null)
        },
      },
        rows.length === 0
          ? h('div', { className: 'dsh-notes-tree-empty' },
            searching ? t('searchNoMatch') : t('emptyTitle'))
          : rows),

      // The tree's own ＋ creates notes, so the footer no longer repeats it.
      h(GitSection, { t, store }),

      menu === undefined
        ? null
        : h('div', {
          className: 'dsh-notes-menu',
          role: 'menu',
          'data-notes-menu': '',
          'aria-label': t('rowMenu'),
          style: { left: menu.left, top: menu.top },
          onMouseDown: (event) => { event.preventDefault() },
        }, menuItems(menu.kind, menu.id, menu.parentId).map((item) => (item.separator === true
          ? h('div', { key: item.id, className: 'dsh-notes-menu-sep', role: 'separator' })
          : h('button', {
            key: item.id,
            type: 'button',
            className: 'dsh-notes-menu-item',
            role: 'menuitem',
            'data-danger': item.danger === true ? 'true' : undefined,
            onClick: item.run,
          }, h('span', { className: 'dsh-notes-menu-label' }, item.label))))))
    }

    // --------------------------------------------------------------------- git

    /** The settings dialog is a window-level overlay, so its open state is global. */
    let gitDialogOpen = false
    const gitDialogListeners = new Set()

    function gitDialogSnapshot() {
      return gitDialogOpen
    }

    function subscribeGitDialog(listener) {
      gitDialogListeners.add(listener)
      return () => { gitDialogListeners.delete(listener) }
    }

    function setGitDialog(open) {
      if (gitDialogOpen === open) return
      gitDialogOpen = open
      for (const listener of gitDialogListeners) listener(open)
    }

    function useGitDialog() {
      const [value, setValue] = useState(gitDialogSnapshot)
      useEffect(() => subscribeGitDialog(setValue), [])
      return value
    }

    /**
     * The Git strip under the tree: a settings gear that is always there, and one
     * button that sets the repository up or pushes to it.
     */
    function GitSection({ t, store }) {
      const config = useGitConfig()
      const [busy, setBusy] = useState(false)
      const [status, setStatus] = useState(undefined)

      const sync = async () => {
        if (config === undefined || busy) return
        setBusy(true)
        setStatus({ kind: 'busy', text: t('gitSyncing') })
        try {
          const files = noteFiles(store, t('untitled'))
          const message = t('gitCommitMessage', { date: new Date().toISOString().slice(0, 16).replace('T', ' ') })
          const result = await callGit({
            action: 'sync',
            repo: config.repo,
            branch: config.branch,
            dir: config.dir,
            files,
            message,
          })
          if (result !== null && typeof result === 'object' && result.ok === true) {
            const value = result.value ?? {}
            setStatus({
              kind: 'ok',
              text: t('gitSynced', {
                n: value.files ?? files.length,
                sha: value.sha === '' || value.sha === undefined ? '—' : value.sha,
              }),
            })
          } else {
            setStatus({ kind: 'error', text: String(result?.error?.message ?? t('gitFailed')) })
          }
        } catch (error) {
          setStatus({ kind: 'error', text: error instanceof Error ? error.message : String(error) })
        } finally {
          setBusy(false)
        }
      }

      /** Show the notes' own resources in the desktop's file manager. */
      const openResources = async () => {
        if (busy) return
        setBusy(true)
        try {
          const answer = await callGit({ action: 'openFolder' })
          // Success stays silent: the window that appears is the answer, and a
          // status line under the buttons would shift the layout for nothing.
          if (answer !== null && typeof answer === 'object' && answer.ok === true) {
            setStatus(undefined)
          } else {
            setStatus({ kind: 'error', text: String(answer?.error?.message ?? t('openResourcesFailed')) })
          }
        } catch (error) {
          setStatus({ kind: 'error', text: error instanceof Error ? error.message : String(error) })
        } finally {
          setBusy(false)
        }
      }

      return h('div', { className: 'dsh-notes-git' },
        h('div', { className: 'dsh-notes-git-head' },
          // Opening the resources does not depend on a repository.
          h('button', {
            type: 'button',
            className: 'dsh-notes-iconbtn dsh-notes-git-folder',
            'aria-label': t('openResources'),
            title: t('openResources'),
            onClick: () => { void openResources() },
          }, h(FolderIcon, null)),
          h('button', {
            type: 'button',
            className: 'dsh-notes-git-sync',
            disabled: busy,
            title: config === undefined ? t('gitSetUp') : t('gitSyncHint'),
            onClick: () => {
              if (config === undefined) setGitDialog(true)
              else void sync()
            },
          }, busy ? t('gitSyncing') : config === undefined ? t('gitTitle') : t('gitSync')),
          h('button', {
            type: 'button',
            className: 'dsh-notes-iconbtn dsh-notes-git-gear',
            'aria-label': t('gitEdit'),
            title: t('gitEdit'),
            onClick: () => { setGitDialog(true) },
          }, h(GearIcon, null))),
        status === undefined
          ? null
          : h('span', {
            className: 'dsh-notes-git-status',
            'data-kind': status.kind,
            role: status.kind === 'error' ? 'alert' : 'status',
          }, status.text),
        config === undefined
          ? null
          : h('button', {
            type: 'button',
            className: 'dsh-notes-git-target',
            title: t('gitEdit'),
            onClick: () => { setGitDialog(true) },
          }, config.repo))
    }

    /**
     * Host of the settings dialog. It carries its own stylesheet, so it renders
     * correctly even while the notes page (and its `<style>`) is unmounted, and
     * it portals to the page root so no host container can clip or reposition it.
     */
    function GitDialogOverlay({ t }) {
      const open = useGitDialog()
      const config = useGitConfig()
      if (!open) return null
      const content = h(React.Fragment, null,
        h('style', null, CSS),
        h(GitDialog, {
          t,
          config,
          onClose: () => { setGitDialog(false) },
          onSave: (value) => { setGitConfig(value); setGitDialog(false) },
          onClear: () => { setGitConfig(undefined); setGitDialog(false) },
        }))
      if (createPortal === undefined || typeof document === 'undefined') return content
      return createPortal(content, document.body)
    }

    /**
     * The settings dialog: repository, branch, notes directory, and an optional
     * HTTPS account, with a connection test that must pass before saving. The
     * password never leaves the Host once stored.
     */
    function GitDialog({ t, config, onClose, onSave, onClear }) {
      const [repo, setRepo] = useState(config?.repo ?? '')
      const [branch, setBranch] = useState(config?.branch ?? '')
      const [dir, setDir] = useState(config?.dir ?? 'notes')
      const [username, setUsername] = useState(config?.username ?? '')
      const [password, setPassword] = useState('')
      const [busy, setBusy] = useState(false)
      const [checked, setChecked] = useState(false)
      const [result, setResult] = useState(undefined)
      const cardRef = useRef(null)

      useEffect(() => {
        const card = cardRef.current
        if (card === null) return undefined
        const first = card.querySelector('input')
        if (first !== null) first.focus({ preventScroll: true })
        return undefined
      }, [])

      useEffect(() => {
        const onKey = (event) => {
          if (event.key !== 'Escape') return
          event.stopPropagation()
          onClose()
        }
        window.addEventListener('keydown', onKey, true)
        return () => { window.removeEventListener('keydown', onKey, true) }
      }, [])

      const runTest = async () => {
        if (repo.trim() === '' || busy) return
        setBusy(true)
        setResult({ kind: 'busy', text: t('gitTesting') })
        try {
          const answer = await callGit({ action: 'test', repo: repo.trim(), username: username.trim(), password })
          if (answer !== null && typeof answer === 'object' && answer.ok === true) {
            const value = answer.value ?? {}
            setChecked(true)
            setResult({
              kind: 'ok',
              text: value.kind === 'local'
                ? t('gitTestLocal', { branch: value.branch === '' ? '—' : value.branch })
                : (value.branches ?? []).length === 0
                  ? t('gitTestEmpty')
                  : t('gitTestRemote', { n: value.branches.length }),
            })
          } else {
            setChecked(false)
            setResult({ kind: 'error', text: String(answer?.error?.message ?? t('gitTestFailed')) })
          }
        } catch (error) {
          setChecked(false)
          setResult({ kind: 'error', text: error instanceof Error ? error.message : String(error) })
        } finally {
          setBusy(false)
        }
      }

      const save = async () => {
        if (repo.trim() === '' || busy) return
        setBusy(true)
        try {
          const answer = await callGit({
            action: 'save',
            repo: repo.trim(),
            username: username.trim(),
            password,
          })
          if (answer !== null && typeof answer === 'object' && answer.ok === false) {
            setResult({ kind: 'error', text: String(answer?.error?.message ?? t('gitFailed')) })
            return
          }
          onSave({
            repo: repo.trim(),
            branch: branch.trim(),
            dir: dir.trim() === '' ? 'notes' : dir.trim(),
            username: username.trim(),
          })
        } catch (error) {
          setResult({ kind: 'error', text: error instanceof Error ? error.message : String(error) })
        } finally {
          setBusy(false)
        }
      }

      const remove = async () => {
        setBusy(true)
        try {
          await callGit({ action: 'forget', repo: repo.trim() })
        } catch {
          // Removing the setting is local; a failed credential cleanup is not fatal.
        } finally {
          setBusy(false)
          onClear()
        }
      }

      const invalidate = () => {
        if (checked) setChecked(false)
        if (result !== undefined && result.kind === 'ok') setResult(undefined)
      }

      const field = (label, input, hint) => h('label', { className: 'dsh-notes-git-field' },
        h('span', { className: 'dsh-notes-git-label' }, label),
        input,
        hint === undefined ? null : h('span', { className: 'dsh-notes-git-hint' }, hint))

      return h('div', {
        className: 'dsh-notes-modal',
        role: 'presentation',
        // The collapse gesture ignores anything carrying this marker, so a click
        // inside the dialog never collapses the column behind it.
        'data-dsh-note-dialog': '',
        onMouseDown: (event) => {
          if (event.target === event.currentTarget) onClose()
        },
      },
      h('div', {
        ref: cardRef,
        className: 'dsh-notes-modal-card',
        role: 'dialog',
        'aria-modal': 'true',
        'aria-label': t('gitTitle'),
      },
      h('div', { className: 'dsh-notes-modal-head' },
        h('span', { className: 'dsh-notes-modal-title' }, t('gitTitle')),
        h('button', {
          type: 'button',
          className: 'dsh-notes-iconbtn',
          'aria-label': t('cancel'),
          title: t('cancel'),
          onClick: onClose,
        }, h('span', { className: 'dsh-notes-modal-close' }, '×'))),

      h('p', { className: 'dsh-notes-modal-lead' }, t('gitIntro')),

      field(t('gitRepo'),
        h('input', {
          className: 'dsh-notes-git-input',
          value: repo,
          placeholder: t('gitRepoPlaceholder'),
          'aria-label': t('gitRepo'),
          spellCheck: false,
          onChange: (event) => { setRepo(event.target.value); invalidate() },
        }),
        t('gitRepoHint')),

      h('div', { className: 'dsh-notes-git-row' },
        field(t('gitBranch'),
          h('input', {
            className: 'dsh-notes-git-input',
            value: branch,
            placeholder: t('gitBranchPlaceholder'),
            'aria-label': t('gitBranch'),
            spellCheck: false,
            onChange: (event) => { setBranch(event.target.value); invalidate() },
          })),
        field(t('gitDir'),
          h('input', {
            className: 'dsh-notes-git-input',
            value: dir,
            placeholder: 'notes',
            'aria-label': t('gitDir'),
            spellCheck: false,
            onChange: (event) => { setDir(event.target.value); invalidate() },
          }))),

      h('div', { className: 'dsh-notes-git-row' },
        field(t('gitUser'),
          h('input', {
            className: 'dsh-notes-git-input',
            value: username,
            placeholder: t('gitUserPlaceholder'),
            'aria-label': t('gitUser'),
            spellCheck: false,
            autoComplete: 'off',
            onChange: (event) => { setUsername(event.target.value); invalidate() },
          })),
        field(t('gitPassword'),
          h('input', {
            className: 'dsh-notes-git-input',
            type: 'password',
            value: password,
            placeholder: t('gitPasswordPlaceholder'),
            'aria-label': t('gitPassword'),
            spellCheck: false,
            autoComplete: 'off',
            onChange: (event) => { setPassword(event.target.value); invalidate() },
          }))),

      h('div', { className: 'dsh-notes-git-steps' },
        h('span', { className: 'dsh-notes-git-hint' }, t('gitSteps'))),

      result === undefined
        ? null
        : h('span', {
          className: 'dsh-notes-git-status',
          'data-kind': result.kind,
          role: result.kind === 'error' ? 'alert' : 'status',
        }, result.text),

      h('div', { className: 'dsh-notes-modal-actions' },
        h('button', {
          type: 'button',
          className: 'dsh-notes-btn',
          disabled: repo.trim() === '' || busy,
          onClick: () => { void runTest() },
        }, busy ? t('gitTesting') : t('gitTest')),
        h('span', { className: 'dsh-notes-panel-spacer' }),
        config === undefined
          ? null
          : h('button', {
            type: 'button',
            className: 'dsh-notes-btn',
            'data-danger': 'true',
            disabled: busy,
            onClick: () => { void remove() },
          }, t('gitRemove')),
        h('button', { type: 'button', className: 'dsh-notes-btn', onClick: onClose }, t('cancel')),
        h('button', {
          type: 'button',
          className: 'dsh-notes-btn',
          'data-primary': 'true',
          // Saving follows a passing test, so a typo cannot silently become the
          // repository that every later sync pushes to.
          disabled: repo.trim() === '' || busy || !checked,
          title: checked ? t('save') : t('gitNeedTest'),
          onClick: () => { void save() },
        }, t('save')))))
    }

    // ------------------------------------------------- background knowledge

    /** Which notes folder feeds the model, or '' for none. Remembered per browser. */
    const CONTEXT_KEY = 'dsh-notes/context/v1'

    function readContextFolder() {
      try {
        const raw = window.localStorage?.getItem(CONTEXT_KEY)
        return typeof raw === 'string' ? raw : ''
      } catch {
        return ''
      }
    }

    let contextFolder = readContextFolder()
    const contextListeners = new Set()
    let contextPushTimer = 0

    function contextSnapshot() {
      return contextFolder
    }

    function subscribeContext(listener) {
      contextListeners.add(listener)
      return () => { contextListeners.delete(listener) }
    }

    function useContextFolder() {
      const [value, setValue] = useState(contextSnapshot)
      useEffect(() => subscribeContext(setValue), [])
      return value
    }

    /**
     * @param folderId - the folder to use, or '' for none.
     * @param options - `explicit` when the user chose it, which is the only way
     *   an empty choice is allowed to clear the Host's copy.
     */
    function setContextFolder(folderId, options = {}) {
      contextFolder = folderId
      try {
        window.localStorage?.setItem(CONTEXT_KEY, folderId)
      } catch {
        // The choice still applies for this page.
      }
      for (const listener of contextListeners) listener(contextFolder)
      pushContext({ explicit: options.explicit === true })
    }

    /** Every note inside one folder, including its subfolders. */
    function notesInFolder(store, folderId, untitled) {
      const inside = new Set([folderId, ...descendantsOf(store.folders, folderId)])
      return store.notes
        .filter((note) => inside.has(note.folderId))
        .map((note) => ({ title: noteLabel(note, untitled), body: note.body }))
        .filter((note) => note.body.trim() !== '')
    }

    /**
     * Send the selected folder's notes to the Host. The notes live in this
     * browser, so the Host cannot read them on its own; it is told when the
     * choice changes and whenever the notes change.
     */
    let contextPushPending = false

    /**
     * @param options - `explicit` when the user made the choice; an automatic
     *   push that finds nothing to send stays quiet instead of clearing the Host.
     */
    function pushContext(options = {}) {
      if (contextPushTimer !== 0) window.clearTimeout(contextPushTimer)
      contextPushTimer = window.setTimeout(() => {
        contextPushTimer = 0
        if (contextPushPending) return
        const folderId = contextFolder
        if (folderId === '') {
          // Only the user closing it clears the Host; a stale or not-yet-loaded
          // page must not wipe a working selection.
          if (options.explicit !== true) return
          contextPushPending = true
          void callGit({ action: 'setContext', folder: '', notes: [], clear: true })
            .catch(() => undefined)
            .finally(() => { contextPushPending = false })
          return
        }
        const folder = currentStore.folders.find((item) => item.id === folderId)
        if (folder === undefined) {
          // The folder was deleted: drop the selection rather than keep a ghost.
          contextFolder = ''
          try { window.localStorage?.setItem(CONTEXT_KEY, '') } catch { /* page-local */ }
          for (const listener of contextListeners) listener(contextFolder)
          pushContext({ explicit: true })
          return
        }
        const notes = notesInFolder(currentStore, folderId, 'Untitled note')
        contextPushPending = true
        void callGit({ action: 'setContext', folder: folder.name, notes })
          .catch(() => undefined)
          .finally(() => { contextPushPending = false })
      }, 300)
    }

    /**
     * The same knowledge-base choice, offered inside the composer's `+` menu so
     * it sits beside permission and model: picked there, it opens the folder
     * list as a popup instead of a row under the box.
     */
    function knowledgeCommandOptions(t, store) {
      const options = [{
        id: '',
        label: t('contextNone'),
        active: contextFolder === '',
      }]
      const walk = (parentId, depth) => {
        const folders = store.folders
          .filter((folder) => folder.parentId === parentId)
          .sort((a, b) => a.name.localeCompare(b.name))
        for (const folder of folders) {
          const count = countNotesIn(store, folder.id)
          options.push({
            id: folder.id,
            label: `${'\u00a0\u00a0'.repeat(depth)}${folder.name}`,
            ...(count === 0 ? {} : { detail: t('contextNoteCount', { n: count }) }),
            ...(contextFolder === folder.id ? { active: true } : {}),
          })
          walk(folder.id, depth + 1)
        }
      }
      walk(null, 0)
      return options
    }

    /**
     * The composer's background-knowledge picker: one select over the notes
     * folders, so a conversation can lean on notes the user already wrote.
     */
    function NotesContextPicker({ t }) {
      const store = useNotebook()
      const selected = useContextFolder()
      const [status, setStatus] = useState(undefined)

      // Re-send whenever the notes change: the Host holds a snapshot, not a link.
      useEffect(() => subscribeStore(() => { if (contextFolder !== '') pushContext() }), [])

      // Mounting is also a recovery point: a new conversation, a restarted Host,
      // or a page that just loaded all need the selection sent again.
      useEffect(() => {
        if (contextFolder === '') return
        pushContext()
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, [])

      // A folder that disappeared while the page was closed.
      useEffect(() => {
        if (selected === '') return
        if (store.folders.some((folder) => folder.id === selected)) return
        setContextFolder('')
      }, [store, selected])

      const options = []
      const walk = (parentId, depth) => {
        const folders = store.folders
          .filter((folder) => folder.parentId === parentId)
          .sort((a, b) => a.name.localeCompare(b.name))
        for (const folder of folders) {
          const count = countNotesIn(store, folder.id)
          options.push({
            id: folder.id,
            label: `${'\\u00a0\\u00a0'.repeat(depth)}${folder.name}${count === 0 ? '' : ` (${count})`}`,
          })
          walk(folder.id, depth + 1)
        }
      }
      walk(null, 0)

      const choose = (id) => {
        setContextFolder(id)
        setStatus(id === '' ? undefined : { kind: 'ok', text: t('contextApplied') })
      }

      return h('div', { className: 'dsh-notes-context' },
        h('span', { className: 'dsh-notes-context-label', title: t('contextHint') }, t('contextLabel')),
        h('select', {
          className: 'dsh-notes-context-select',
          value: options.some((option) => option.id === selected) ? selected : '',
          'aria-label': t('contextLabel'),
          onChange: (event) => { choose(event.target.value) },
        },
        h('option', { value: '' }, t('contextNone')),
        options.map((option) => h('option', { key: option.id, value: option.id }, option.label))),
        status === undefined
          ? null
          : h('span', { className: 'dsh-notes-context-status', 'data-kind': status.kind }, status.text))
    }

    // ------------------------------------------------------------ rich surface

    /**
     * The single, continuous editing surface: one contenteditable for the whole
     * note, like Typora. Markdown markers become formatting as they are typed,
     * the right-click menu offers the formats, and a table the caret sits in
     * gains a small toolbar for adding and removing rows and columns.
     *
     * React never renders children inside it: the surface is seeded from
     * Markdown by writing `innerHTML` once per note, because any reconciliation
     * of those children would overwrite what the browser just did with the
     * caret.
     */
    function NoteRich({ t, noteId, body, onChange, imagePrefix = '' }) {
      const rootRef = useRef(null)
      const composing = useRef(false)
      const lastSerialized = useRef(body)
      const seededFor = useRef(undefined)
      const seededMarkdown = useRef(body)
      const [seed, setSeed] = useState(0)
      const [menu, setMenu] = useState(undefined)
      const [link, setLink] = useState(undefined)
      const [tableBar, setTableBar] = useState(undefined)
      const [codeBar, setCodeBar] = useState(undefined)
      const menuRef = useRef(null)
      const savedRange = useRef(undefined)
      const tableRef = useRef(null)
      const codeRef = useRef(null)

      // A different note is a different document: seed from its Markdown.
      if (seededFor.current !== noteId) {
        seededFor.current = noteId
        seededMarkdown.current = body
        lastSerialized.current = body
      }

      // Seed the DOM (and put the caret in it) after every seed, including the
      // first mount: an empty note has nothing to click, so it must be focused
      // for typing to go anywhere.
      useEffect(() => {
        const root = rootRef.current
        if (root === null) return
        root.innerHTML = markdownToHtml(seededMarkdown.current)
        if (root.firstChild === null) root.innerHTML = '<p><br></p>'
        ensureTrailingLine()

        const doc = root.ownerDocument
        const target = root.lastElementChild ?? root
        const range = doc.createRange()
        range.selectNodeContents(target)
        range.collapse(false)
        const selection = doc.getSelection()
        if (selection !== null) {
          selection.removeAllRanges()
          selection.addRange(range)
        }
        root.focus({ preventScroll: true })

        // The host may move focus to the pane right after a Sidebar expands;
        // one late retry keeps the caret in the note without stealing it later.
        const retry = window.requestAnimationFrame(() => {
          const active = root.ownerDocument.activeElement
          if (active === root || active === null || active === root.ownerDocument.body) {
            root.focus({ preventScroll: true })
          }
        })
        return () => { window.cancelAnimationFrame?.(retry) }
      }, [seed, noteId])

      // Adopt text changed elsewhere, but never while it is being typed here.
      useEffect(() => {
        const root = rootRef.current
        if (root === null) return
        if (root.ownerDocument.activeElement === root) return
        if (body === lastSerialized.current) return
        lastSerialized.current = body
        seededMarkdown.current = body
        setSeed((value) => value + 1)
      }, [body, noteId])

      const closeMenu = () => {
        setMenu(undefined)
        setLink(undefined)
      }

      // A menu that stays put would float over unrelated text once the page
      // moves under it.
      useEffect(() => {
        if (menu === undefined) return
        const surface = rootRef.current?.parentElement ?? null
        const onDown = (event) => {
          if (menuRef.current !== null && menuRef.current.contains(event.target)) return
          closeMenu()
        }
        const onScroll = () => { closeMenu() }
        const onKey = (event) => {
          if (event.key === 'Escape') { event.stopPropagation(); closeMenu() }
        }
        surface?.addEventListener('scroll', onScroll, true)
        window.addEventListener('pointerdown', onDown, true)
        window.addEventListener('keydown', onKey, true)
        return () => {
          surface?.removeEventListener('scroll', onScroll, true)
          window.removeEventListener('pointerdown', onDown, true)
          window.removeEventListener('keydown', onKey, true)
        }
      }, [menu])

      /** Track the table the caret sits in, so its toolbar can follow. */
      const trackTable = () => {
        const root = rootRef.current
        if (root === null) return
        const selection = root.ownerDocument.getSelection()
        const anchor = selection?.anchorNode ?? null
        const host = anchor === null ? null : (anchor.nodeType === 3 ? anchor.parentNode : anchor)
        const cell = typeof host?.closest === 'function' ? host.closest('td, th') : null
        const table = cell === null ? null : cell.closest('table')
        if (table === null) {
          if (tableRef.current !== null) {
            tableRef.current = null
            setTableBar(undefined)
          }
          return
        }
        const surface = root.parentElement
        if (surface === null) return
        tableRef.current = table
        const tableRect = table.getBoundingClientRect()
        const surfaceRect = surface.getBoundingClientRect()
        setTableBar({
          // Anchored to the table's right edge, like the code-block picker: the
          // left is where the first column's text is.
          right: Math.max(4, surfaceRect.right - tableRect.right),
          top: Math.max(4, tableRect.top - surfaceRect.top - 30),
        })
      }

      /**
       * Store one pasted picture and put it at the caret. The page never keeps
       * the bytes: it posts them, and the Host writes them under `_img/`.
       */
      const insertImage = async (file) => {
        const root = rootRef.current
        if (root === null) return
        const reader = new root.ownerDocument.defaultView.FileReader()
        const data = await new Promise((resolve) => {
          reader.onload = () => {
            const result = String(reader.result ?? '')
            const comma = result.indexOf(',')
            resolve(comma < 0 ? '' : result.slice(comma + 1))
          }
          reader.onerror = () => { resolve('') }
          reader.readAsDataURL(file)
        })
        if (data === '') return
        const answer = await callGit({ action: 'putImage', data, name: file.name ?? '' })
        const name = answer?.ok === true ? answer.value?.name : undefined
        if (typeof name !== 'string' || name === '') {
          console.warn('[dsh-notes] storing the image failed:', answer?.error?.message ?? 'no name')
          return
        }
        root.focus({ preventScroll: true })
        const doc = root.ownerDocument
        const selection = doc.getSelection()
        if (selection === null || selection.rangeCount === 0) return
        const range = selection.getRangeAt(0)
        range.deleteContents()
        const image = doc.createElement('img')
        image.setAttribute('src', `/notes-img/${name}`)
        image.setAttribute('data-name', name)
        image.setAttribute('alt', '')
        range.insertNode(image)
        range.setStartAfter(image)
        range.collapse(true)
        selection.removeAllRanges()
        selection.addRange(range)
        commit()
        ensureTrailingLine()
      }

      /**
       * Keep one empty paragraph after a trailing block. Without it a note that
       * ends in a code block, a table, or a list has nowhere to put the caret,
       * so nothing can be typed after it.
       */
      const ensureTrailingLine = () => {
        const root = rootRef.current
        if (root === null) return
        const last = root.lastElementChild
        if (last === null) return
        const tag = last.tagName.toLowerCase()
        if (!['pre', 'table', 'ul', 'ol', 'blockquote', 'hr'].includes(tag)) return
        const doc = root.ownerDocument
        const paragraph = doc.createElement('p')
        paragraph.append(doc.createElement('br'))
        root.append(paragraph)
      }

      /**
       * Re-render one code block's tokens. The caret is never inside when this
       * runs, so replacing the block's HTML cannot move it.
       */
      const refreshCode = (block) => {
        if (block === null || block === undefined) return
        const doc = block.ownerDocument
        const language = normalizeLang(block.getAttribute('data-lang') ?? 'text')
        let code = block.querySelector('code')
        if (code === null) {
          code = doc.createElement('code')
          code.textContent = block.textContent
          block.textContent = ''
          block.append(code)
        }
        const source = block.textContent.replace(/\n$/, '')
        const html = source === '' ? '<br>' : highlightCode(source, language)
        if (code.innerHTML !== html) code.innerHTML = html
      }

      /** Track the code block the caret sits in, so its language picker can follow. */
      const trackCode = () => {
        const root = rootRef.current
        if (root === null) return
        const selection = root.ownerDocument.getSelection()
        const anchor = selection?.anchorNode ?? null
        const host = anchor === null ? null : (anchor.nodeType === 3 ? anchor.parentNode : anchor)
        const block = typeof host?.closest === 'function' ? host.closest('pre') : null
        if (block === null) {
          // The caret left a block: colour what was typed while it was inside.
          if (codeRef.current !== null) {
            const previous = codeRef.current
            codeRef.current = null
            refreshCode(previous)
            setCodeBar(undefined)
          }
          return
        }
        const surface = root.parentElement
        if (surface === null) return
        if (codeRef.current !== block) {
          const previous = codeRef.current
          codeRef.current = block
          if (previous !== null) refreshCode(previous)
        }
        const rect = block.getBoundingClientRect()
        const surfaceRect = surface.getBoundingClientRect()
        setCodeBar({
          // Anchored to the block's right edge: the left is where the code
          // starts, and a panel there would sit on top of what is being read.
          right: Math.max(4, surfaceRect.right - rect.right),
          top: Math.max(4, rect.top - surfaceRect.top - 30),
          language: normalizeLang(block.getAttribute('data-lang') ?? 'text'),
        })
      }

      /**
       * Switch the caret's block to another language, recolour it, and put the
       * caret back inside: choosing from the picker moves focus out of the
       * editor, and typing should continue where it was.
       */
      const setCodeLanguage = (language) => {
        const block = codeRef.current
        if (block === null) return
        const chosen = normalizeLang(language)
        block.setAttribute('data-lang', chosen)
        refreshCode(block)
        commit()
        const root = rootRef.current
        if (root !== null) {
          root.focus({ preventScroll: true })
          const doc = root.ownerDocument
          const range = doc.createRange()
          range.selectNodeContents(block)
          range.collapse(false)
          const selection = doc.getSelection()
          selection?.removeAllRanges()
          selection?.addRange(range)
        }
        setCodeBar((current) => (current === undefined ? current : { ...current, language: chosen }))
      }

      useEffect(() => {
        const root = rootRef.current
        if (root === null) return
        const doc = root.ownerDocument
        let frame = 0
        const onSelectionChange = () => {
          if (frame !== 0) return
          frame = window.requestAnimationFrame(() => {
            frame = 0
            if (doc.activeElement !== root) return
            trackTable()
            trackCode()
          })
        }
        doc.addEventListener('selectionchange', onSelectionChange)
        return () => {
          doc.removeEventListener('selectionchange', onSelectionChange)
          if (frame !== 0) window.cancelAnimationFrame?.(frame)
        }
      }, [seed, noteId])

      /** Leaving the editor is the other moment worth recolouring a block. */
      useEffect(() => {
        const root = rootRef.current
        if (root === null) return undefined
        const onBlur = (event) => {
          for (const block of root.querySelectorAll('pre')) refreshCode(block)
          // Focus moving into the language picker must not close it: that is a
          // normal part of choosing a language.
          const next = event?.relatedTarget
          if (next !== null && next !== undefined && typeof next.closest === 'function'
            && next.closest('.dsh-notes-code-tools') !== null) return
          setCodeBar(undefined)
        }
        root.addEventListener('blur', onBlur)
        return () => { root.removeEventListener('blur', onBlur) }
      }, [seed, noteId])

      /** Markdown markers typed at the caret become formatting on the spot. */
      const applyRules = () => {
        const root = rootRef.current
        if (root === null) return
        const selection = root.ownerDocument.getSelection()
        if (selection === null || selection.rangeCount === 0) return
        applyInlineRule(root, selection) || applyBlockRule(root, selection)
      }

      const commit = () => {
        const root = rootRef.current
        if (root === null) return
        const markdown = domToMarkdown(root, { imagePrefix })
        if (markdown === lastSerialized.current) return
        lastSerialized.current = markdown
        seededMarkdown.current = markdown
        onChange(markdown)
      }

      const onInput = () => {
        if (composing.current) return
        applyRules()
        commit()
        ensureTrailingLine()
        trackTable()
      }

      /** Run one editing command, then store the result and close the menu. */
      const run = (command, value) => {
        const root = rootRef.current
        if (root === null) return
        const doc = root.ownerDocument
        root.focus({ preventScroll: true })
        try {
          doc.execCommand('styleWithCSS', false, false)
        } catch {
          // Not every engine has it; tags are the default anyway.
        }
        try {
          doc.execCommand(command, false, value)
        } catch {
          // A refused command leaves the note untouched.
        }
        commit()
        closeMenu()
      }

      /** Nest one list item under its previous sibling; false when it cannot move. */
      const indentItem = (item) => {
        const previous = item.previousElementSibling
        if (previous === null || previous.tagName.toLowerCase() !== 'li') return false
        const list = item.parentElement
        if (list === null) return false
        const tag = list.tagName.toLowerCase()
        if (tag !== 'ul' && tag !== 'ol') return false
        const doc = item.ownerDocument
        let nested = [...previous.children].find((child) => child.tagName.toLowerCase() === tag)
        if (nested === undefined) {
          nested = doc.createElement(tag)
          previous.append(nested)
        }
        nested.append(item)
        return true
      }

      /** Lift one list item out to its parent's level; false when it is already top level. */
      const outdentItem = (item) => {
        const list = item.parentElement
        const owner = list === null ? null : list.parentElement
        if (owner === null || owner.tagName.toLowerCase() !== 'li') return false
        const parentList = owner.parentElement
        if (parentList === null) return false
        owner.after(item)
        // A nested list that lost its last item goes away.
        if ([...list.children].every((child) => child.tagName.toLowerCase() !== 'li')) list.remove()
        return true
      }

      /** Remove up to two leading spaces from the caret's line in a code block. */
      const outdentLine = (doc, selection) => {
        if (selection === null || selection.rangeCount === 0) return
        const node = selection.anchorNode
        if (node === null || node.nodeType !== 3) return
        const text = node.nodeValue ?? ''
        const offset = Math.min(selection.anchorOffset, text.length)
        const lineStart = text.lastIndexOf('\n', Math.max(0, offset - 1)) + 1
        const leading = /^ {1,2}/.exec(text.slice(lineStart))
        if (leading === null) return
        node.nodeValue = text.slice(0, lineStart) + text.slice(lineStart + leading[0].length)
        const range = doc.createRange()
        const caret = Math.max(lineStart, offset - leading[0].length)
        range.setStart(node, caret)
        range.collapse(true)
        selection.removeAllRanges()
        selection.addRange(range)
      }

      // The picker closes when a press lands outside it and outside its block.
      useEffect(() => {
        if (codeBar === undefined) return undefined
        const onDown = (event) => {
          const target = event.target
          if (!(target instanceof Element)) return
          if (target.closest('.dsh-notes-code-tools') !== null) return
          if (target.closest('pre') !== null) return
          setCodeBar(undefined)
        }
        window.addEventListener('pointerdown', onDown, true)
        return () => { window.removeEventListener('pointerdown', onDown, true) }
      }, [codeBar])

      /**
       * Insert a code block with a default language, then put the caret in it so
       * the language picker appears immediately.
       */
      const insertCodeBlock = () => {
        const root = rootRef.current
        if (root === null) return
        const doc = root.ownerDocument
        root.focus({ preventScroll: true })
        /** The block around the caret, if the command actually produced one. */
        const blockAtCaret = () => {
          const selection = doc.getSelection()
          const anchor = selection?.anchorNode ?? null
          const host = anchor === null ? null : (anchor.nodeType === 3 ? anchor.parentNode : anchor)
          const block = typeof host?.closest === 'function' ? host.closest('pre') : null
          return block !== null && root.contains(block) ? block : null
        }

        let block = blockAtCaret()
        if (block === null) {
          try {
            doc.execCommand('styleWithCSS', false, false)
            doc.execCommand('formatBlock', false, 'pre')
          } catch {
            // A refused command leaves the note untouched.
          }
          block = blockAtCaret()
        }
        // Whatever the engine did, a block with a default language is the promise.
        if (block === null) {
          try {
            doc.execCommand('insertHTML', false, '<pre data-lang="text"><code><br></code></pre>')
          } catch {
            // Nothing inserted: leave the note alone rather than half-apply.
          }
          block = blockAtCaret()
        }
        if (block !== null) {
          if (block.getAttribute('data-lang') === null) block.setAttribute('data-lang', 'text')
          refreshCode(block)
          // Put the caret inside the block so typing starts in it.
          const range = doc.createRange()
          range.selectNodeContents(block)
          range.collapse(false)
          const selection = doc.getSelection()
          selection?.removeAllRanges()
          selection?.addRange(range)
          codeRef.current = block
          trackCode()
        }
        commit()
        ensureTrailingLine()
        closeMenu()
      }

      /** Wrap the selection in an inline element (code has no native command). */
      const wrapSelection = (tag) => {
        const root = rootRef.current
        if (root === null) return
        const doc = root.ownerDocument
        const selection = doc.getSelection()
        const text = selection === null ? '' : selection.toString()
        if (selection === null || selection.rangeCount === 0 || text === '') {
          closeMenu()
          return
        }
        run('insertHTML', `<${tag}>${escapeHtml(text)}</${tag}>`)
      }

      /** Open the link field, remembering what it will be applied to. */
      const openLink = () => {
        const root = rootRef.current
        const selection = root === null ? null : root.ownerDocument.getSelection()
        if (root === null || selection === null || selection.rangeCount === 0) {
          closeMenu()
          return
        }
        const text = selection.toString()
        if (text === '') {
          closeMenu()
          return
        }
        savedRange.current = selection.getRangeAt(0).cloneRange()
        setLink({ value: '', text })
      }

      const applyLink = (href) => {
        const root = rootRef.current
        if (root === null || link === undefined) return
        const range = savedRange.current
        if (range === undefined || href === '') {
          closeMenu()
          return
        }
        // Typing in the field moved the document selection; put it back before
        // inserting, or the link would land in the wrong place.
        const doc = root.ownerDocument
        const selection = doc.getSelection()
        if (selection !== null) {
          selection.removeAllRanges()
          selection.addRange(range)
        }
        const safe = /^(?:https?:\/\/|mailto:|\/|#)/i.test(href) ? href : `https://${href}`
        run('insertHTML', `<a href="${escapeHtml(safe)}">${escapeHtml(link.text)}</a>`)
      }

      /** Keyboard equivalents, so the menu is not the only way in. */
      const onShortcut = (event) => {
        if (!(event.ctrlKey || event.metaKey) || event.altKey) return false
        const key = event.key.toLowerCase()
        if (key === 'b') { event.preventDefault(); run('bold'); return true }
        if (key === 'i') { event.preventDefault(); run('italic'); return true }
        if (key === '`') { event.preventDefault(); wrapSelection('code'); return true }
        if (key === 'k') {
          event.preventDefault()
          setMenu({ x: 0, y: 0, keyboard: true })
          openLink()
          return true
        }
        return false
      }

      // ------------------------------------------------------------- tables

      /** Apply one structural change to the table the caret is in. */
      const tableCommand = (command) => {
        const root = rootRef.current
        const table = tableRef.current
        if (root === null || table === null) return
        const doc = root.ownerDocument
        const selection = doc.getSelection()
        const anchor = selection?.anchorNode ?? null
        const host = anchor === null ? null : (anchor.nodeType === 3 ? anchor.parentNode : anchor)
        const cell = typeof host?.closest === 'function' ? host.closest('td, th') : table.querySelector('td, th')
        const row = cell === null ? null : cell.closest('tr')

        const moveCaret = (target) => {
          if (target === null || selection === null) return
          const range = doc.createRange()
          range.selectNodeContents(target)
          range.collapse(true)
          selection.removeAllRanges()
          selection.addRange(range)
        }

        if (command === 'add-row-below' || command === 'add-row-above') {
          if (row === null) return
          const body = table.tBodies[0] ?? table.createTBody()
          const inHeader = row.parentElement !== null && row.parentElement.tagName.toLowerCase() === 'thead'
          const next = doc.createElement('tr')
          for (let index = 0; index < row.children.length; index += 1) {
            const created = doc.createElement('td')
            created.append(doc.createElement('br'))
            next.append(created)
          }
          // A header row only ever gains body rows below itself.
          if (inHeader || command === 'add-row-below') {
            if (inHeader) body.insertBefore(next, body.firstChild)
            else row.after(next)
          } else {
            row.before(next)
          }
          moveCaret(next.firstElementChild)
        } else if (command === 'delete-row') {
          if (row === null) return
          const parent = row.parentElement
          const inHeader = parent !== null && parent.tagName.toLowerCase() === 'thead'
          // The row that keeps the caret once this one is gone.
          const following = row.nextElementSibling ?? row.previousElementSibling
          row.remove()
          let caret = following === null ? null : (following.firstElementChild ?? following)
          if (inHeader && parent !== null) {
            const body = table.tBodies[0]
            if (parent.children.length === 0 && body !== undefined && body.rows.length > 0) {
              // A table needs a header: promote the first body row.
              const promote = doc.createElement('tr')
              for (const source of [...body.rows[0].children]) {
                const th = doc.createElement('th')
                th.innerHTML = source.innerHTML
                promote.append(th)
              }
              parent.append(promote)
              body.rows[0].remove()
              caret = promote.firstElementChild ?? null
            } else {
              caret = parent.firstElementChild?.firstElementChild ?? caret
            }
          }
          if (table.rows.length === 0) {
            const paragraph = doc.createElement('p')
            paragraph.append(doc.createElement('br'))
            table.replaceWith(paragraph)
            caret = paragraph
          }
          moveCaret(caret)
        } else if (command === 'add-col-right' || command === 'add-col-left') {
          if (cell === null) return
          const index = [...row.children].indexOf(cell)
          for (const current of table.querySelectorAll('tr')) {
            const reference = current.children[index]
            if (reference === undefined) continue
            const tag = reference.tagName.toLowerCase()
            const created = doc.createElement(tag === 'th' ? 'th' : 'td')
            created.append(doc.createElement('br'))
            if (command === 'add-col-right') reference.after(created)
            else reference.before(created)
          }
          const firstRow = table.querySelector('tr')
          const target = firstRow?.children[command === 'add-col-right' ? index + 1 : index] ?? null
          moveCaret(target)
        } else if (command === 'delete-col') {
          if (cell === null) return
          const index = [...row.children].indexOf(cell)
          for (const current of table.querySelectorAll('tr')) {
            current.children[index]?.remove()
          }
          const remains = table.querySelector('tr')?.children.length ?? 0
          if (remains === 0) {
            const paragraph = doc.createElement('p')
            paragraph.append(doc.createElement('br'))
            table.replaceWith(paragraph)
            moveCaret(paragraph)
          } else {
            moveCaret(table.querySelector('td, th'))
          }
        } else if (command === 'delete-table') {
          const paragraph = doc.createElement('p')
          paragraph.append(doc.createElement('br'))
          table.replaceWith(paragraph)
          moveCaret(paragraph)
        }

        commit()
        ensureTrailingLine()
        if (!table.isConnected) {
          tableRef.current = null
          setTableBar(undefined)
        } else {
          trackTable()
        }
      }

      const items = [
        { id: 'bold', label: t('fmtBold'), hint: 'Ctrl+B', run: () => run('bold') },
        { id: 'italic', label: t('fmtItalic'), hint: 'Ctrl+I', run: () => run('italic') },
        { id: 'code', label: t('fmtCode'), hint: 'Ctrl+`', run: () => wrapSelection('code') },
        { id: 'link', label: t('fmtLink'), hint: 'Ctrl+K', run: openLink },
        { separator: true },
        { id: 'h1', label: t('fmtH1'), hint: '', run: () => run('formatBlock', '<h1>') },
        { id: 'h2', label: t('fmtH2'), hint: '', run: () => run('formatBlock', '<h2>') },
        { id: 'h3', label: t('fmtH3'), hint: '', run: () => run('formatBlock', '<h3>') },
        { id: 'p', label: t('fmtP'), hint: '', run: () => run('formatBlock', '<p>') },
        { separator: true },
        { id: 'ul', label: t('fmtUl'), hint: '', run: () => run('insertUnorderedList') },
        { id: 'ol', label: t('fmtOl'), hint: '', run: () => run('insertOrderedList') },
        { id: 'quote', label: t('fmtQuote'), hint: '', run: () => run('formatBlock', '<blockquote>') },
        { id: 'pre', label: t('fmtPre'), hint: '', run: insertCodeBlock },
        { id: 'table', label: t('fmtTable'), hint: '', run: () => run('insertHTML', tableSkeleton()) },
        { separator: true },
        { id: 'hr', label: t('fmtHr'), hint: '', run: () => run('insertHorizontalRule') },
        { id: 'clear', label: t('fmtClear'), hint: '', run: () => { run('removeFormat'); } },
      ]

      const placeMenu = () => {
        if (menu === undefined) return { display: 'none' }
        if (menu.keyboard === true) {
          const root = rootRef.current
          if (root === null) return { display: 'none' }
          const rect = root.getBoundingClientRect()
          return { left: 12, top: Math.min(48, Math.max(8, rect.height - 420)) }
        }
        const host = rootRef.current?.parentElement
        const rect = host === undefined ? undefined : host.getBoundingClientRect()
        const left = menu.x - (rect?.left ?? 0)
        const top = menu.y - (rect?.top ?? 0)
        const width = rect?.width ?? 320
        const height = rect?.height ?? 480
        return {
          left: Math.max(4, Math.min(left, width - 208)),
          top: Math.max(4, Math.min(top, height - 420)),
        }
      }

      const tableTools = tableBar === undefined
        ? null
        : h('div', {
          className: 'dsh-notes-table-tools',
          role: 'toolbar',
          'aria-label': t('tableTools'),
          style: { right: tableBar.right, top: tableBar.top },
          onMouseDown: (event) => {
            // Keep the caret in its cell: the command needs that selection.
            event.preventDefault()
          },
        },
        h('button', { type: 'button', className: 'dsh-notes-btn', title: t('tableAddRow'), onClick: () => { tableCommand('add-row-below') } }, t('tableAddRow')),
        h('button', { type: 'button', className: 'dsh-notes-btn', title: t('tableAddCol'), onClick: () => { tableCommand('add-col-right') } }, t('tableAddCol')),
        h('span', { className: 'dsh-notes-table-sep' }),
        h('button', { type: 'button', className: 'dsh-notes-btn', title: t('tableDelRow'), onClick: () => { tableCommand('delete-row') } }, t('tableDelRow')),
        h('button', { type: 'button', className: 'dsh-notes-btn', title: t('tableDelCol'), onClick: () => { tableCommand('delete-col') } }, t('tableDelCol')),
        h('span', { className: 'dsh-notes-table-sep' }),
        h('button', { type: 'button', className: 'dsh-notes-btn', 'data-danger': 'true', title: t('tableDelTable'), onClick: () => { tableCommand('delete-table') } }, t('tableDelTable')))

      // The picker rides above the block the caret is in, like the table tools.
      const codeTools = codeBar === undefined
        ? null
        : h('div', {
          className: 'dsh-notes-code-tools',
          role: 'toolbar',
          'aria-label': t('codeLanguage'),
          style: { right: codeBar.right, top: codeBar.top },
        },
        h('span', { className: 'dsh-notes-code-label' }, t('codeLanguage')),
        h('select', {
          className: 'dsh-notes-code-select',
          value: codeBar.language,
          'aria-label': t('codeLanguage'),
          onChange: (event) => { setCodeLanguage(event.target.value) },
        }, CODE_LANGUAGES.map((entry) => h('option', { key: entry.id, value: entry.id }, entry.label))))

      return h(React.Fragment, null,
        h('div', {
          ref: rootRef,
          key: seed,
          className: 'dsh-notes-rich',
          contentEditable: true,
          suppressContentEditableWarning: true,
          role: 'textbox',
          'aria-multiline': 'true',
          'aria-label': t('editorLabel'),
          spellCheck: false,
          onInput,
          onCompositionStart: () => { composing.current = true },
          onCompositionEnd: () => { composing.current = false; onInput() },
          onContextMenu: (event) => {
            event.preventDefault()
            setLink(undefined)
            setMenu({ x: event.clientX, y: event.clientY })
          },
          onPaste: (event) => {
            // A pasted image goes to the Host and comes back as `_img/…`.
            const items = event.clipboardData?.items ?? []
            const picture = [...items].find((item) => item.kind === 'file' && String(item.type).startsWith('image/'))
            if (picture !== undefined) {
              event.preventDefault()
              const file = picture.getAsFile()
              if (file !== null && file !== undefined) void insertImage(file)
              return
            }
            // Text is taken as plain text — foreign markup must not enter the
            // document — but it is read as *Markdown*, so a pasted document keeps
            // its headings, lists, quotes, code blocks and inline emphasis.
            event.preventDefault()
            const text = event.clipboardData?.getData('text/plain') ?? ''
            if (text === '') return
            const root = event.currentTarget
            const doc = root.ownerDocument
            const selection = doc.getSelection()
            if (selection === null || selection.rangeCount === 0) return
            const range = selection.getRangeAt(0)
            range.deleteContents()

            const parsed = markdownToHtml(text.replace(/\r\n?/g, '\n'))
            // One plain paragraph is inserted inline, so pasting a sentence into
            // a sentence does not split it; anything structured is inserted as
            // blocks, which the browser splits the current paragraph around.
            const single = /^<p>((?:(?!<\/?p>)[\s\S])*)<\/p>$/.exec(parsed)
            const html = single !== null && !single[1].includes('<br>') ? single[1] : parsed
            doc.execCommand('insertHTML', false, html)
            const after = doc.getSelection()
            if (after !== null && after.rangeCount > 0) {
              const caret = after.getRangeAt(0)
              caret.collapse(false)
              selection.removeAllRanges()
              selection.addRange(caret)
            }
            commit()
            ensureTrailingLine()
          },

          onKeyDown: (event) => {
            if (event.nativeEvent?.isComposing === true) return
            if (onShortcut(event)) return
            if (event.key === 'Tab') {
              const root = event.currentTarget
              const doc = root.ownerDocument
              const selection = doc.getSelection()
              const anchor = selection?.anchorNode ?? null
              const host = anchor === null ? null : (anchor.nodeType === 3 ? anchor.parentNode : anchor)
              const closest = (selector) => (typeof host?.closest === 'function' ? host.closest(selector) : null)

              // Inside a table, Tab walks the cells.
              const cellNode = closest('td, th')
              const table = cellNode === null ? null : cellNode.closest('table')
              if (cellNode !== null && table !== null) {
                event.preventDefault()
                const cells = [...table.querySelectorAll('td, th')]
                const next = cells[cells.indexOf(cellNode) + (event.shiftKey ? -1 : 1)]
                if (next === undefined) return
                const range = doc.createRange()
                range.selectNodeContents(next)
                range.collapse(false)
                if (selection !== null) {
                  selection.removeAllRanges()
                  selection.addRange(range)
                }
                return
              }

              // Inside a code block, Tab is indentation for the code itself.
              const block = closest('pre')
              if (block !== null && root.contains(block)) {
                event.preventDefault()
                if (event.shiftKey) outdentLine(doc, selection)
                else doc.execCommand('insertText', false, '  ')
                commit()
                return
              }

              // In a list, Tab nests the item and Shift+Tab lifts it out.
              const item = closest('li')
              if (item !== null && root.contains(item)) {
                event.preventDefault()
                const moved = event.shiftKey ? outdentItem(item) : indentItem(item)
                if (moved) commit()
                return
              }

              // Anywhere else Tab would leave the note, so it stays put.
              event.preventDefault()
            }
            if (event.key === 'Escape') {
              event.stopPropagation()
              event.currentTarget.blur()
              return
            }
            if (event.key !== 'Enter' || event.shiftKey) return
            const root = event.currentTarget
            const selection = root.ownerDocument.getSelection()
            if (selection === null || selection.rangeCount === 0) return
            const anchor = selection.anchorNode
            const host = anchor === null ? null : (anchor.nodeType === 3 ? anchor.parentNode : anchor)
            const item = typeof host?.closest === 'function' ? host.closest('li') : null
            if (item === null || !root.contains(item)) return
            // Enter inside a list continues the list, and an empty item ends it —
            // the behaviour a note-taking editor is expected to have.
            event.preventDefault()
            const doc = root.ownerDocument
            const place = (node) => {
              const range = doc.createRange()
              range.selectNodeContents(node)
              range.collapse(false)
              selection.removeAllRanges()
              selection.addRange(range)
            }
            if (item.textContent.trim() === '') {
              // An empty nested item steps back out one level before the list ends.
              const nestedIn = item.parentElement?.parentElement
              if (nestedIn !== null && nestedIn !== undefined && nestedIn.tagName.toLowerCase() === 'li') {
                if (outdentItem(item)) {
                  const range = doc.createRange()
                  range.selectNodeContents(item)
                  range.collapse(false)
                  selection.removeAllRanges()
                  selection.addRange(range)
                  commit()
                  return
                }
              }
              const paragraph = doc.createElement('p')
              paragraph.append(doc.createElement('br'))
              const list = item.parentElement
              if (list === null || list.children.length <= 1) {
                if (list !== null && list.parentElement !== null) list.replaceWith(paragraph)
                else return
              } else {
                const following = item.nextElementSibling
                item.remove()
                if (following !== null) following.before(paragraph)
                else list.after(paragraph)
              }
              place(paragraph)
            } else {
              const next = doc.createElement('li')
              next.append(doc.createElement('br'))
              item.after(next)
              place(next)
            }
            commit()
          },
        }),
        tableTools,
        codeTools,
        menu === undefined ? null : h('div', {
          ref: menuRef,
          className: 'dsh-notes-menu',
          role: 'menu',
          'aria-label': t('fmtMenu'),
          style: placeMenu(),
          onMouseDown: (event) => {
            // Keep the document selection: the command applies to it.
            event.preventDefault()
          },
        },
        link !== undefined
          ? h('input', {
            className: 'dsh-notes-menu-input',
            value: link.value,
            placeholder: t('fmtLinkPlaceholder'),
            'aria-label': t('fmtLink'),
            autoFocus: true,
            onChange: (event) => { setLink({ ...link, value: event.target.value }) },
            onKeyDown: (event) => {
              if (event.key === 'Enter') { event.preventDefault(); applyLink(link.value) }
              if (event.key === 'Escape') { event.stopPropagation(); closeMenu() }
            },
          })
          : null,
        link !== undefined
          ? null
          : items.map((item, index) => (item.separator === true
            ? h('div', { key: `s${index}`, className: 'dsh-notes-menu-sep', role: 'separator' })
            : h('button', {
              key: item.id,
              type: 'button',
              className: 'dsh-notes-menu-item',
              role: 'menuitem',
              onClick: item.run,
            },
            h('span', { className: 'dsh-notes-menu-label' }, item.label),
            item.hint === '' ? null : h('span', { className: 'dsh-notes-menu-hint' }, item.hint))))))
    }

    /** Whole-note source view: the escape hatch that keeps every marker visible. */
    function NoteSource({ t, body, onChange }) {
      return h('textarea', {
        className: 'dsh-notes-source',
        value: body,
        onChange: (event) => { onChange(event.target.value) },
        placeholder: t('placeholder'),
        'aria-label': t('editorLabel'),
        spellCheck: false,
      })
    }

    /**
     * Import whatever the notes directory holds and the library does not, then
     * say how many arrived. Runs when the page opens and whenever the
     * repository changes, so a file dropped into the folder appears by itself.
     */
    function useFolderImport(t, onImported) {
      const config = useGitConfig()
      const repo = config?.repo ?? ''
      const dir = config?.dir ?? 'notes'
      const busy = useRef(false)
      const lastRun = useRef('')

      useEffect(() => {
        const key = repo + '|' + dir
        if (repo === '' || busy.current || lastRun.current === key) return
        lastRun.current = key
        busy.current = true
        void (async () => {
          try {
            const answer = await callGit({ action: 'scanNotes', repo, dir })
            if (answer === null || typeof answer !== 'object' || answer.ok !== true) return
            const files = Array.isArray(answer.value?.files) ? answer.value.files : []
            if (files.length === 0) return
            let tally
            commitStore((store) => {
              const next = mergeImported(store, files, t('untitled'))
              tally = next.imported ?? { added: 0, linked: 0 }
              return next
            })
            if (tally !== undefined && tally.added > 0) onImported(tally.added)
          } catch {
            // An unreadable folder simply imports nothing.
          } finally {
            busy.current = false
          }
        })()
      }, [repo, dir])
    }

    // ------------------------------------------------------------- the page

    /**
     * The page: the tree on the left, the open note on the right. Registering
     * both tab kinds on this one component keeps older tabs working and means
     * switching notes never changes the tab.
     */
    function NotesWorkspace({ t, collapseSidebar, expandFullscreen, useTabInfo }) {
      const store = useNotebook()
      const ui = useNotesUi()
      const info = useTabInfo()
      const [search, setSearch] = useState('')
      const [armedDelete, setArmedDelete] = useState(0)
      const [imported, setImported] = useState(0)
      const [storageDegraded, setStorageDegraded] = useState(degraded)
      const expandedOnce = useRef(false)

      useEffect(() => {
        const onDegraded = () => { setStorageDegraded(true) }
        degradedListeners.add(onDegraded)
        return () => { degradedListeners.delete(onDegraded) }
      }, [])

      // Opening the Notes page gives the notes the window: the panel enters its
      // fullscreen presentation once per tab, and only while it is on screen, so
      // a deliberate retreat to the pushed column is never overridden.
      useEffect(() => {
        if (expandedOnce.current) return
        if (info.tab.visible !== true) return
        if (info.sidebar.fullscreen === true) {
          expandedOnce.current = true
          return
        }
        expandedOnce.current = true
        const frame = window.requestAnimationFrame(() => { expandFullscreen() })
        return () => { window.cancelAnimationFrame?.(frame) }
      }, [info.tab.visible, info.sidebar.fullscreen])

      useFolderImport(t, (count) => { setImported(count) })

      // The count is a receipt, not a status: it goes away by itself.
      useEffect(() => {
        if (imported === 0) return undefined
        const timer = window.setTimeout(() => { setImported(0) }, 6000)
        return () => { window.clearTimeout(timer) }
      }, [imported])

      const openId = ui.openId
      const note = openId === undefined ? undefined : store.notes.find((item) => item.id === openId)
      const treeOpen = ui.treeOpen !== false
      const live = ui.mode !== 'source'
      const title = note === undefined ? t('panelTitle') : noteLabel(note, t('untitled'))

      useEffect(() => {
        setArmedDelete(0)
      }, [openId])

      useEffect(() => {
        if (armedDelete === 0) return
        const timer = window.setTimeout(() => { setArmedDelete(0) }, 5000)
        return () => { window.clearTimeout(timer) }
      }, [armedDelete])

      // A deleted note leaves nothing to show, wherever the deletion came from.
      useEffect(() => {
        maybeCloseOpenNote()
      }, [store])

      const select = (id) => {
        setArmedDelete(0)
        setUi({ openId: id })
      }

      const newNote = (folderId) => {
        setArmedDelete(0)
        // An untouched blank note in the same place is the note meant here.
        const blank = store.notes.find((item) => item.body.trim() === ''
          && item.title === undefined
          && item.folderId === (folderId ?? null))
        setUi({ openId: blank !== undefined ? blank.id : createNote(folderId ?? null) })
      }

      const newFolder = (parentId) => {
        createFolder(parentId ?? null, t('newFolder'))
        // A new subfolder inside a folded parent would be invisible.
        if (parentId !== null && (ui.collapsed ?? []).includes(parentId)) {
          setUi({ collapsed: (ui.collapsed ?? []).filter((item) => item !== parentId) })
        }
      }

      const changeBody = (next) => {
        if (openId === undefined) return
        setArmedDelete(0)
        updateNote(openId, { body: next, updatedAt: Date.now() })
      }

      const removeNote = () => {
        if (openId === undefined) return
        if (armedDelete === 0) {
          setArmedDelete(Date.now())
          return
        }
        if (Date.now() - armedDelete < 400) return
        setArmedDelete(0)
        const remaining = store.notes
          .filter((item) => item.id !== openId)
          .sort((a, b) => (b.updatedAt - a.updatedAt) || a.id.localeCompare(b.id))
        deleteNoteById(openId)
        if (remaining.length > 0) setUi({ openId: remaining[0].id })
      }

      const toggleMode = () => {
        setArmedDelete(0)
        setUi({ mode: live ? 'source' : 'live' })
      }

      const toggleTree = () => {
        setUi({ treeOpen: !treeOpen })
      }

      const head = h('div', { className: 'dsh-notes-page-head' },
        h('button', {
          type: 'button',
          className: 'dsh-notes-iconbtn',
          'aria-pressed': treeOpen ? 'true' : 'false',
          'aria-label': treeOpen ? t('treeHide') : t('treeShow'),
          title: treeOpen ? t('treeHide') : t('treeShow'),
          onClick: toggleTree,
        }, h(TreeIcon, null)),
        h('span', { className: 'dsh-notes-page-title' }, title),
        h('span', { className: 'dsh-notes-panel-spacer' }),
        note === undefined
          ? null
          : h('button', {
            type: 'button',
            className: 'dsh-notes-btn',
            'aria-pressed': live ? 'true' : 'false',
            title: t('modeHint'),
            onClick: toggleMode,
          }, h('span', null, live ? t('liveMode') : t('sourceMode'))),
        note === undefined
          ? null
          : h('button', {
            type: 'button',
            className: 'dsh-notes-btn',
            'data-danger': armedDelete === 0 ? undefined : 'true',
            'aria-label': armedDelete === 0 ? t('delete') : t('confirmDeleteNote', { title }),
            onClick: removeNote,
          }, h('span', null, armedDelete === 0 ? t('delete') : t('confirmDelete'))),
        h('button', {
          type: 'button',
          className: 'dsh-notes-iconbtn',
          'aria-label': t('collapseNote'),
          title: t('collapseNote'),
          onClick: collapseSidebar,
        }, h(CollapseIcon, null)))

      const body = note === undefined
        ? h('div', { className: 'dsh-notes-pick' },
          h('span', { className: 'dsh-notes-pick-title' }, t('pickNote')),
          h('span', null, t('pickHint')),
          h('button', { type: 'button', className: 'dsh-notes-btn', onClick: () => { newNote(null) } },
            h(PlusIcon, null), h('span', null, t('newNote'))))
        : live
          ? h(NoteRich, {
            t,
            key: openId,
            noteId: openId,
            body: note.body,
            // Images live in one _img folder at the notes root, so a note's own
            // depth decides how many levels up the stored path needs.
            imagePrefix: '../'.repeat(note === undefined ? 0 : folderPath(store.folders, note.folderId).length),
            onChange: changeBody,
          })
          : h(NoteSource, { t, key: `${openId}/source`, body: note.body, onChange: changeBody })

      // The footer only speaks up when storage is refusing writes; the quiet
      // "saved automatically" line was noise under a note that saves itself.
      const foot = storageDegraded
        ? h('div', { className: 'dsh-notes-page-foot' },
          h('span', { className: 'dsh-notes-foot-text' }, t('memoryOnly')),
          h('span', { className: 'dsh-notes-sr', 'aria-live': 'polite' },
            armedDelete === 0 ? '' : t('confirmDeleteNote', { title })))
        : h('div', { className: 'dsh-notes-page-foot' },
          h('span', { className: 'dsh-notes-sr', 'aria-live': 'polite' },
            armedDelete === 0 ? '' : t('confirmDeleteNote', { title })))

      return h('div', { className: 'dsh-notes-page', 'data-dsh-note-page': '' },
        h('style', null, CSS), head,
        h('div', { className: 'dsh-notes-page-body' },
          treeOpen
            ? h(NotesTree, {
              t,
              store,
              ui,
              search,
              setSearch,
              onSelect: select,
              onNewNote: newNote,
              onNewFolder: newFolder,
              activeId: openId,
              imported,
            })
            : null,
          h('div', { className: 'dsh-notes-surface' }, body)),
        foot)
    }

    // ---------------------------------------------------------- the gesture

    /**
     * Give the notes the window: the panel's fullscreen presentation, through
     * the controller so the layout, the conversation width, and the saved
     * presentation all move together. Already-fullscreen and floating targets
     * are left alone by the controller itself.
     */
    function expandNotesColumn(ctx) {
      try {
        if (!ctx.sidebarRight.isExpanded()) ctx.sidebarRight.toggleExpanded()
        const target = ctx.sidebarRight.commandTarget?.()
        if (target !== undefined) ctx.sidebarRight.toggleFullscreen?.(target)
      } catch {
        // A window without that surface keeps the pushed column.
      }
    }

    /**
     * Collapse the column that hosts the note. Recorded through the host's own
     * controller so the column, the conversation width, and the saved layout
     * all move together.
     */
    function collapseNotesColumn(ctx) {
      try {
        if (ctx.sidebarRight.isExpanded()) ctx.sidebarRight.toggleExpanded()
      } catch {
        // The Session on screen went away with this click.
      }
    }

    /**
     * A left press that starts on the pushed-aside conversation, while a note
     * page is on screen, arms the collapse gesture; the click that follows
     * performs it. Arming on the press is what keeps the gesture from firing on
     * the very click that opens the column: at that moment the column was
     * still collapsed, so nothing is armed.
     */
    let armedPress = false
    /** Where the arming press happened, so a drag can cancel it. */
    let pressX = 0
    let pressY = 0

    /**
     * A left click outside the Sidebar, while a note is open and its page is
     * mounted, collapses the column: the pushed-aside conversation is the way
     * back. It runs on `click`, so the click that triggers it still lands on
     * its own target, and it ignores the surfaces that are logically "inside":
     * the Sidebar itself, either column's resize handle, the expand/toggle
     * controls, and portalled menus, dialogs, and overlays.
     */
    function isOutsideSidebar(target) {
      if (!(target instanceof Element)) return false
      if (target.closest('[data-sidebar-right-session]') !== null) return false
      if (target.closest('[data-sidebar-right-expand], [data-sidebar-right-toggle]') !== null) return false
      if (target.closest('[data-side]') !== null) return false
      if (target.closest('[data-dsh-note-dialog]') !== null) return false
      if (target.closest('[role="menu"], [role="dialog"], [role="listbox"], [role="tooltip"]') !== null) return false
      if (target.closest('[data-shell-overlay]') !== null) return false
      return true
    }

    /** Whether the note page is on screen, i.e. whether that gesture is meaningful. */
    function notePageIsMounted() {
      return document.querySelector('[data-dsh-note-page]') !== null
    }

    /** A fresh 2×2 table, with its header cells ready to be typed over. */
    function tableSkeleton() {
      return '<table><thead><tr><th>&nbsp;</th><th>&nbsp;</th></tr></thead>'
        + '<tbody><tr><td>&nbsp;</td><td>&nbsp;</td></tr>'
        + '<tr><td>&nbsp;</td><td>&nbsp;</td></tr></tbody></table><p><br></p>'
    }

    /** Live tab title: a title registration follows a language switch, the captured one does not. */
    function NotesTabTitle({ t }) {
      const store = useNotebook()
      const ui = useNotesUi()
      const note = ui.openId === undefined ? undefined : store.notes.find((item) => item.id === ui.openId)
      return note === undefined ? t('tabTitle') : noteLabel(note, t('untitled'))
    }

    // ------------------------------------------------------- DOM → Markdown

    function domToMarkdown(root, options = {}) {
      const imagePrefix = options.imagePrefix ?? ''
      const lines = []

      const inline = (node) => {
        if (node.nodeType === 3) return node.nodeValue.replace(/\u00a0/g, ' ')
        if (node.nodeType !== 1) return ''
        const element = node
        const name = element.tagName.toLowerCase()
        const inner = () => [...element.childNodes].map(inline).join('')
        switch (name) {
          case 'br': return '\n'
          case 'strong': case 'b': return inner() === '' ? '' : `**${inner()}**`
          case 'em': case 'i': return inner() === '' ? '' : `*${inner()}*`
          case 'code': return inner() === '' ? '' : `\`${inner()}\``
          case 'a': {
            const href = element.getAttribute('href') ?? ''
            return href === '' ? inner() : `[${inner()}](${href})`
          }
          case 'del': case 's': return inner() === '' ? '' : `~~${inner()}~~`
          case 'img': {
            const stored = element.getAttribute?.('data-name') ?? ''
            const alt = element.getAttribute?.('alt') ?? ''
            if (stored !== '') return `![${alt}](${imagePrefix}_img/${stored})`
            const source = element.getAttribute?.('src') ?? ''
            return /^https?:\/\//i.test(source) || source.startsWith('data:image/') ? `![${alt}](${source})` : ''
          }
          default: return inner()
        }
      }

      /**
       * Write one list, recursing into nested lists. Each level indents by two
       * spaces, which is exactly what the parser reads back as nesting.
       */
      const writeList = (list, depth) => {
        const ordered = list.tagName.toLowerCase() === 'ol'
        const start = Number(list.getAttribute('start') ?? 1)
        const pad = '  '.repeat(depth)
        const items = [...list.children].filter((child) => child.tagName.toLowerCase() === 'li')
        items.forEach((item, position) => {
          const marker = ordered ? `${start + position}.` : '-'
          const text = []
          const nested = []
          for (const child of item.childNodes) {
            const tag = child.nodeType === 1 ? child.tagName.toLowerCase() : null
            if (tag === 'ul' || tag === 'ol') { nested.push(child); continue }
            text.push(inline(child))
          }
          const line = text.join('').trim()
          // An empty item is still an item; the marker alone keeps the level.
          lines.push(line === '' ? `${pad}${marker}` : `${pad}${marker} ${line}`)
          for (const child of nested) writeList(child, depth + 1)
        })
      }

      const walk = (node) => {
        if (node.nodeType === 3) {
          const text = node.nodeValue.replace(/\u00a0/g, ' ')
          if (text.trim() !== '') lines.push(text.replace(/\n$/, ''))
          return
        }
        if (node.nodeType !== 1) return
        const name = node.tagName.toLowerCase()
        switch (name) {
          case 'h1': case 'h2': case 'h3': case 'h4': case 'h5': case 'h6': {
            const text = inline(node).trim()
            lines.push(`${'#'.repeat(Number(name[1]))} ${text}`)
            return
          }
          case 'ul': case 'ol': {
            writeList(node, 0)
            return
          }
          case 'blockquote': {
            const inner = []
            for (const child of node.childNodes) {
              const text = inline(child).trim()
              if (text !== '') inner.push(text)
            }
            lines.push(...inner.map((text) => `> ${text}`))
            return
          }
          case 'table': {
            // One pipe row per table row; the header row keeps the alignment
            // the separator carried, so `:--:` survives a round trip.
            const rows = []
            for (const row of node.querySelectorAll('tr')) {
              const cells = []
              const align = []
              for (const cell of row.children) {
                const tag = cell.tagName.toLowerCase()
                if (tag !== 'th' && tag !== 'td') continue
                cells.push(inline(cell).trim().replace(/\|/g, '\\|'))
                align.push(cell.getAttribute?.('align') ?? '')
              }
              if (cells.length > 0) rows.push({ cells, align })
            }
            if (rows.length === 0) {
              lines.push('', '')
              return
            }
            const width = Math.max(...rows.map((row) => row.cells.length))
            const pad = (row) => Array.from({ length: width }, (_, column) => row.cells[column] ?? '')
            const separator = rows[0].align.map((value) => {
              if (value === 'center') return ':---:'
              if (value === 'right') return '---:'
              if (value === 'left') return ':---'
              return '---'
            })
            lines.push(
              `| ${pad(rows[0]).join(' | ')} |`,
              `| ${Array.from({ length: width }, (_, column) => separator[column] ?? '---').join(' | ')} |`,
              ...rows.slice(1).map((row) => `| ${pad(row).join(' | ')} |`),
            )
            return
          }
          case 'pre': {
            const code = node.textContent.replace(/\n$/, '')
            const language = normalizeLang(node.getAttribute?.('data-lang') ?? '')
            lines.push(language === 'text' ? '```' : '```' + language, ...code.split('\n'), '```')
            return
          }
          case 'hr':
            lines.push('---')
            return
          case 'br':
            lines.push('')
            return
          case 'div': case 'p': case 'li': {
            const text = inline(node).replace(/\n+$/, '')
            lines.push(text)
            return
          }
          default: {
            const text = inline(node)
            if (text.trim() !== '') lines.push(text)
          }
        }
      }

      const blockTags = new Set(['div', 'p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'ul', 'ol', 'blockquote', 'pre', 'hr', 'table'])
      const isBlockNode = (node) => node.nodeType === 1 && blockTags.has(node.tagName.toLowerCase())

      for (const child of root.childNodes) {
        // Paragraph boundaries are blank lines in Markdown: two lines of the
        // editor are two paragraphs, not one paragraph with a soft break.
        if (isBlockNode(child) && lines.length > 0 && lines[lines.length - 1] !== '') lines.push('')
        walk(child)
      }
      // Collapse the padding blank lines an empty editor leaves around content.
      while (lines.length > 0 && lines[0].trim() === '') lines.shift()
      while (lines.length > 0 && lines[lines.length - 1].trim() === '') lines.pop()
      return lines.join('\n')
    }

    /** Convert `# `, `- `, `1. `, `> ` typed at the start of a line. */
    function applyBlockRule(root, selection) {
      const node = selection.anchorNode
      if (node === null) return false
      const host = node.nodeType === 3 ? node.parentNode : node
      if (host === null || !root.contains(host)) return false
      const line = host.closest('div, p, li, h1, h2, h3, h4, h5, h6, blockquote')
      // Never convert the editor root itself: it holds the whole block.
      if (line === null || line === root || !root.contains(line)) return false
      // A Chinese input method can produce full-width punctuation, and a title may
      // already follow the marker (pasted, or typed faster than one input event).
      const text = line.textContent.replace(/[＃＊＞－．０-９]/gu, (character) => {
        const map = { '＃': '#', '＊': '*', '＞': '>', '－': '-', '．': '.' }
        if (map[character] !== undefined) return map[character]
        // Full-width digits sit exactly 0xFEE0 above their ASCII counterparts.
        return String.fromCharCode(character.charCodeAt(0) - 0xFEE0)
      })
      const match = /^(#{1,6}|>|[-*+]|\d{1,9}[.)])\s+(.*)$/u.exec(text)
      if (match === null) return false
      const marker = match[1]
      const rest = match[2]
      const doc = root.ownerDocument
      let replacement = null
      if (marker.startsWith('#')) {
        replacement = doc.createElement(`h${marker.length}`)
        replacement.textContent = rest
      } else if (marker === '>' || marker.startsWith('>')) {
        replacement = doc.createElement('blockquote')
        replacement.textContent = rest
      } else if (marker === '-' || marker === '*' || marker === '+') {
        const list = doc.createElement('ul')
        const item = doc.createElement('li')
        item.textContent = rest
        list.append(item)
        replacement = list
      } else {
        const list = doc.createElement('ol')
        const item = doc.createElement('li')
        item.textContent = rest
        list.append(item)
        replacement = list
      }
      line.replaceWith(replacement)
      // A list converts into its first item; everything else into itself.
      const target = replacement.tagName.toLowerCase() === 'ul' || replacement.tagName.toLowerCase() === 'ol'
        ? (replacement.firstChild ?? replacement)
        : replacement
      const range = doc.createRange()
      if (rest === '') {
        // Nothing followed the marker, so the new block is empty: an empty block
        // has no line box to hold a caret, which is why the heading looked like
        // it vanished. A placeholder gives the caret a place to sit, and it is
        // trimmed away when the block is serialized.
        target.append(doc.createElement('br'))
        range.setStart(target, 0)
        range.collapse(true)
      } else {
        range.selectNodeContents(target)
        range.collapse(false)
      }
      selection.removeAllRanges()
      selection.addRange(range)
      return true
    }

    /** Convert `**x**`, `*x*`, `` `x` `` typed and closed. */
    function applyInlineRule(root, selection) {
      const node = selection.anchorNode
      if (node === null || node.nodeType !== 3) return false
      const text = node.nodeValue ?? ''
      const rules = [
        { regex: /\*\*([^*\n]+)\*\*$/, tag: 'strong' },
        { regex: /(?<![*\w])\*([^*\n]+)\*(?!\*)$/, tag: 'em' },
        { regex: /`([^`\n]+)`$/, tag: 'code' },
      ]
      for (const rule of rules) {
        const match = rule.regex.exec(text)
        if (match === null) continue
        const before = text.slice(0, match.index)
        const after = text.slice(match.index + match[0].length)
        const doc = root.ownerDocument
        const element = doc.createElement(rule.tag)
        element.textContent = match[1]
        const tail = doc.createTextNode(after)
        const parent = node.parentNode
        if (parent === null) return false
        if (before !== '') node.nodeValue = before
        else parent.removeChild(node)
        parent.insertBefore(element, before !== '' ? node.nextSibling : parent.firstChild)
        parent.insertBefore(tail, element.nextSibling)
        const range = doc.createRange()
        range.setStart(tail, 0)
        range.collapse(true)
        selection.removeAllRanges()
        selection.addRange(range)
        return true
      }
      return false
    }

    // ------------------------------------------------------------------ apply

    return {
      inject: ['slots', 'locale', 'sidebarRightTabs', 'sidebarRight'],
      apply(ctx) {
        const t = ctx.locale.bind(NS)

        // Dictionaries are resources: registering them as effects removes the
        // strings again when the plugin unloads.
        ctx.effect(
          () => ctx.locale.register(NS, 'en', {
            tabTitle: 'Notes',
            guideTitle: 'Notes',
            guideDescription: 'Markdown notes in a tree, saved in this browser',
            panelTitle: 'Notes',
            newNote: 'New note',
            newFolder: 'New folder',
            newChildFolder: 'New subfolder',
            renameFolder: 'Rename folder',
            renameNote: 'Rename note',
            deleteFolder: 'Delete folder',
            delete: 'Delete',
            confirmDelete: 'Delete?',
            confirmDeleteNote: 'Confirm deleting {title}',
            moveToRoot: 'Move to top level',
            rowMenu: 'Row actions',
            searchPlaceholder: 'Search notes',
            clearSearch: 'Clear search',
            searchNoMatch: 'No note matches',
            expandFolder: 'Expand folder',
            collapseFolder: 'Collapse folder',
            liveMode: 'Live',
            sourceMode: 'Source',
            modeHint: 'Switch between the live view and the Markdown source',
            treeLabel: 'Folders and notes',
            treeShow: 'Show the note tree',
            treeHide: 'Hide the note tree',
            fmtMenu: 'Format',
            fmtBold: 'Bold',
            fmtItalic: 'Italic',
            fmtCode: 'Inline code',
            fmtLink: 'Link',
            fmtLinkPlaceholder: 'Paste or type a link',
            fmtH1: 'Heading 1',
            fmtH2: 'Heading 2',
            fmtH3: 'Heading 3',
            fmtP: 'Paragraph',
            fmtUl: 'Bulleted list',
            fmtOl: 'Numbered list',
            fmtQuote: 'Quote',
            fmtPre: 'Code block',
            fmtTable: 'Table',
            fmtHr: 'Divider',
            fmtClear: 'Clear formatting',
            tableTools: 'Table tools',
            codeLanguage: 'Language',
            tableAddRow: '+ Row',
            tableAddCol: '+ Column',
            tableDelRow: '− Row',
            tableDelCol: '− Column',
            tableDelTable: 'Delete table',
            collapseNote: 'Collapse notes',
            pickNote: 'No note is open',
            pickHint: 'Pick one on the left, or start a new note.',
            untitled: 'Untitled note',
            emptyTitle: 'No notes yet',
            memoryOnly: 'Page only — reload loses changes',
            placeholder: 'Write Markdown here…',
            editorLabel: 'Note content',
            save: 'Save',
            cancel: 'Cancel',
            gitTitle: 'Git repository',
            gitSetUp: 'Set up a Git repository',
            gitRepo: 'Repository',
            gitRepoPlaceholder: 'https://github.com/you/notes.git',
            gitRepoHint: 'An HTTPS clone URL, or an absolute path to a Git repository already on this machine.',
            gitBranch: 'Branch',
            gitBranchPlaceholder: 'Current branch',
            gitDir: 'Notes folder',
            gitUser: 'Username',
            gitUserPlaceholder: 'Your account name',
            gitPassword: 'Password or token',
            gitPasswordPlaceholder: 'Personal access token',
            gitIntro: 'Every note is written into the repository as Markdown files, so the repository is a mirror you can back up or read elsewhere.',
            gitSteps: 'How to fill this in\n1. On the repository page choose Code → HTTPS and copy the URL here.\n2. For a private repository, also paste a personal access token (GitHub: Settings → Developer settings → Personal access tokens); the token is stored on this machine, not in the browser.\n3. An SSH URL (git@…) uses your SSH keys; leave the account fields empty.\n4. Press Test connection, then Save.',
            gitTest: 'Test connection',
            gitTesting: 'Testing…',
            gitTestLocal: 'Works: a Git work tree on {branch}',
            gitTestRemote: 'Works: {n} branches reachable',
            gitTestEmpty: 'Works: the repository is empty; the first sync creates the branch',
            gitTestFailed: 'The test failed',
            gitHostMissing: 'The Host half of this plugin is not loaded — restart DSH once, then reload the page. The repository settings are kept.',
            gitNeedTest: 'Test the connection before saving',
            gitSync: 'Commit and push',
            gitSyncHint: 'Pull, write every note, commit, push',
            gitSyncing: 'Syncing…',
            gitSynced: 'Pushed {n} files · {sha}',
            gitFailed: 'The sync failed',
            gitEdit: 'Repository settings',
            gitRemove: 'Remove this repository',
            openResources: 'Open the notes folder',
            contextLabel: 'Knowledge base',
            contextNone: 'None',
            contextHint: 'Use a notes folder as the knowledge base for this conversation',
            contextApplied: 'Attached',
            contextSearch: 'Search folders',
            contextNoFolders: 'No notes folders yet',
            contextSearchNoMatch: 'No folder matches',
            contextNoteCount: '{n} notes',
            importedNotes: 'Imported {n} notes',
            openResourcesFailed: 'Could not open the folder',
            gitCommitMessage: 'notes: sync {date}',
            shortcutOpen: 'Open or collapse notes',
          }),
          'dsh-notes: English dictionary',
        )
        ctx.effect(
          () => ctx.locale.register(NS, 'zh', {
            tabTitle: '笔记',
            guideTitle: '笔记',
            guideDescription: '树状分类的 Markdown 笔记，保存在本机浏览器',
            panelTitle: '笔记',
            newNote: '新建笔记',
            newFolder: '新建文件夹',
            newChildFolder: '新建子文件夹',
            renameFolder: '重命名文件夹',
            renameNote: '重命名笔记',
            deleteFolder: '删除文件夹',
            delete: '删除',
            confirmDelete: '确认删除',
            confirmDeleteNote: '确认删除「{title}」',
            moveToRoot: '移到根目录',
            rowMenu: '这一行的操作',
            searchPlaceholder: '搜索笔记',
            clearSearch: '清除搜索',
            searchNoMatch: '没有匹配的笔记',
            expandFolder: '展开文件夹',
            collapseFolder: '收起文件夹',
            liveMode: '实时',
            sourceMode: '源码',
            modeHint: '在实时视图和 Markdown 源码之间切换',
            treeLabel: '文件夹与笔记',
            treeShow: '显示笔记树',
            treeHide: '隐藏笔记树',
            fmtMenu: '格式',
            fmtBold: '粗体',
            fmtItalic: '斜体',
            fmtCode: '行内代码',
            fmtLink: '链接',
            fmtLinkPlaceholder: '粘贴或输入链接',
            fmtH1: '一级标题',
            fmtH2: '二级标题',
            fmtH3: '三级标题',
            fmtP: '正文',
            fmtUl: '无序列表',
            fmtOl: '有序列表',
            fmtQuote: '引用',
            fmtPre: '代码块',
            fmtTable: '表格',
            fmtHr: '分隔线',
            fmtClear: '清除格式',
            tableTools: '表格工具',
            codeLanguage: '语言',
            tableAddRow: '＋行',
            tableAddCol: '＋列',
            tableDelRow: '－行',
            tableDelCol: '－列',
            tableDelTable: '删除表格',
            collapseNote: '收起笔记',
            pickNote: '还没有打开笔记',
            pickHint: '在左侧选一条，或新建一条。',
            untitled: '未命名笔记',
            emptyTitle: '还没有笔记',
            memoryOnly: '仅本页保存，刷新会丢失',
            placeholder: '在这里写 Markdown…',
            editorLabel: '笔记内容',
            save: '保存',
            cancel: '取消',
            gitTitle: 'Git 仓库',
            gitSetUp: '设置 Git 仓库',
            gitRepo: '仓库地址',
            gitRepoPlaceholder: 'https://github.com/你的账号/notes.git',
            gitRepoHint: '填 HTTPS 克隆地址；也可以填本机已有 Git 仓库的绝对路径，例如 E:\\notes。',
            gitBranch: '分支',
            gitBranchPlaceholder: '当前分支',
            gitDir: '笔记目录',
            gitUser: '用户名',
            gitUserPlaceholder: '你的账号名',
            gitPassword: '密码 / 令牌',
            gitPasswordPlaceholder: '个人访问令牌',
            gitIntro: '每条笔记都会写成仓库里的 Markdown 文件：仓库是笔记的一份镜像，可以备份，也可以用别的工具打开。',
            gitSteps: '怎么填\n1. 在仓库页面点 Code → HTTPS，把地址复制到上面。\n2. 私有仓库再填个人访问令牌（GitHub：Settings → Developer settings → Personal access tokens）；令牌只保存在这台机器上，不进浏览器。\n3. 如果是 SSH 地址（git@…），用的是你的 SSH 密钥，用户名和令牌留空。\n4. 点「测试连接」，通过后再点「保存」。',
            gitTest: '测试连接',
            gitTesting: '测试中…',
            gitTestLocal: '可用：{branch} 分支的 Git 仓库',
            gitTestRemote: '可用：能访问到 {n} 个分支',
            gitTestEmpty: '可用：空仓库，首次同步会创建分支',
            gitTestFailed: '测试失败',
            gitHostMissing: '插件的宿主端没有加载 —— 重启一次 DSH 再刷新页面。仓库设置会保留。',
            gitNeedTest: '请先测试连接再保存',
            gitSync: '提交推送',
            gitSyncHint: '拉取、写入全部笔记、提交、推送',
            gitSyncing: '同步中…',
            gitSynced: '已推送 {n} 个文件 · {sha}',
            gitFailed: '同步失败',
            gitEdit: '仓库设置',
            gitRemove: '移除这个仓库',
            openResources: '打开笔记目录',
            contextLabel: '知识库',
            contextNone: '不使用',
            contextHint: '把这个笔记目录作为本次对话的知识库，交给模型',
            contextApplied: '已附加',
            contextSearch: '搜索目录',
            contextNoFolders: '还没有笔记目录',
            contextSearchNoMatch: '没有匹配的目录',
            contextNoteCount: '{n} 篇',
            importedNotes: '已导入 {n} 篇笔记',
            openResourcesFailed: '打不开目录',
            gitCommitMessage: 'notes: sync {date}',
            shortcutOpen: '打开 / 收起笔记',
          }),
          'dsh-notes: Chinese dictionary',
        )

        // Every registration is isolated: a host API change may cost one
        // surface, but it must never take the Sidebar down with it.
        const guard = (label, run) => ctx.effect(() => {
          try {
            return run()
          } catch (error) {
            console.warn(`[dsh-notes] ${label} failed:`, error)
            return () => {}
          }
        }, `dsh-notes: ${label}`)

        // The Git endpoint lives on the Host, on this plugin's own RPC channel
        // (the shared `/api` channel accepts one interceptor, and the API
        // gateway owns it). A composition without a connection leaves the
        // setting usable but every sync reports why it could not run.
        if (typeof ctx.inject === 'function') {
          ctx.inject(['connection'], (sub) => {
            const rpc = sub.connection?.rpc
            if (rpc === undefined) return
            gitCall = async (payload) => {
              try {
                return await rpc.call('/notes-git', 'git', payload)
              } catch (error) {
                const text = error instanceof Error ? error.message : String(error)
                const status = /HTTP (\d{3})/.exec(text)?.[1]
                // The page is newer than the Host half, or the Host half was
                // never activated: say so instead of showing a bare status code.
                if (status === '404' || status === '405') {
                  return {
                    ok: false,
                    error: { code: 'notes/git-host-missing', message: t('gitHostMissing'), details: {} },
                  }
                }
                return {
                  ok: false,
                  error: { code: 'notes/git-unreachable', message: text, details: {} },
                }
              }
            }
          })
        }

        // ------------------------------------------------------- the shortcut
        //
        // Ctrl+Alt+N opens the notes. The application's shortcut registry owns
        // the chord when it is present, so it appears in the shortcut reference
        // and can be rebound; otherwise a plain key listener does the same job.
        /**
         * One chord, two directions: the notes open if they are not the page on
         * screen, and the column collapses when they already are. Anything else
         * (another tab in the column, a collapsed column) opens the notes.
         */
        const toggleNotes = () => {
          try {
            const active = typeof ctx.sidebarRight.active === 'function' ? ctx.sidebarRight.active() : undefined
            const expanded = ctx.sidebarRight.isExpanded()
            const kind = active?.kind
            if (expanded && (kind === LIST_KIND || kind === NOTE_KIND)) {
              ctx.sidebarRight.toggleExpanded()
              return
            }
            ctx.sidebarRight.openTab(LIST_KIND)
          } catch (error) {
            // No Session on screen: there is no column to open or collapse.
            console.warn('[dsh-notes] the shortcut found no Session:', error)
          }
        }
        let shortcutBound = false
        if (typeof ctx.inject === 'function') {
          try {
            ctx.inject(['shortcuts'], (sub) => {
              const shortcuts = sub.shortcuts
              if (shortcuts === undefined || typeof shortcuts.register !== 'function') return
              // The same chord on every device profile: Control+Alt+N.
              const binding = { code: 'KeyN', modifiers: ['control', 'alt'] }
              const dispose = shortcuts.register({
                id: 'dsh-notes.open',
                label: () => t('shortcutOpen'),
                aliases: [],
                defaults: {
                  'desktop:macos': binding,
                  'desktop:windows': binding,
                  'desktop:linux': binding,
                  'web:macos': binding,
                  'web:windows': binding,
                  'web:linux': binding,
                },
                regions: ['page', 'editable'],
                modals: [],
                resolve: () => ({ status: 'handled', run: toggleNotes }),
              })
              shortcutBound = true
              ctx.effect(() => () => { dispose() })
            })
          } catch (error) {
            console.warn('[dsh-notes] the shortcut registry refused the chord:', error)
          }
        }
        ctx.effect(() => {
          const onKeyDown = (event) => {
            // While the registry owns the chord it consumes it first.
            if (shortcutBound) return
            if (!event.ctrlKey || !event.altKey || event.metaKey || event.shiftKey) return
            if (event.code !== 'KeyN') return
            event.preventDefault()
            toggleNotes()
          }
          window.addEventListener('keydown', onKeyDown, true)
          return () => { window.removeEventListener('keydown', onKeyDown, true) }
        }, 'dsh-notes: Ctrl+Alt+N fallback')

        // Both kinds render the same page, so an older tab (or a tab created
        // before this version) keeps working and switching notes never needs a
        // different tab.
        guard('page type', () => ctx.sidebarRightTabs.register({
          id: LIST_ID,
          kind: LIST_KIND,
          title: () => t('tabTitle'),
          guide: [{
            id: 'notes',
            order: 20,
            title: () => t('guideTitle'),
            description: () => t('guideDescription'),
            icon: NotesGlyph,
          }],
        }))

        guard('note type', () => ctx.sidebarRightTabs.register({
          id: NOTE_ID,
          kind: NOTE_KIND,
          title: () => t('tabTitle'),
        }))

        for (const key of [LIST_ID, NOTE_ID]) {
          guard(`page ${key}`, () => ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
            name: 'sidebar.right.pane.tab',
            key,
            locale: NS,
            inject: () => ({
              collapseSidebar: () => { collapseNotesColumn(ctx) },
              expandFullscreen: () => { expandNotesColumn(ctx) },
            }),
          }, NotesWorkspace)))

          guard(`title ${key}`, () => ctx.slots.inject('sidebar.right.pane.tab.title', () => ctx.slots.register({
            name: 'sidebar.right.pane.tab.title',
            key,
            locale: NS,
          }, NotesTabTitle)))
        }

        // The same choice from the composer's + menu: a popup over the folders,
        // so it sits beside permission and model rather than only under the box.
        guard('knowledge command', () => ctx.inject(['commandUi'], (sub) => {
          if (typeof sub.commandUi?.register !== 'function') return
          ctx.effect(() => sub.commandUi.register({
            name: 'knowledge',
            label: () => t('contextLabel'),
            description: () => t('contextHint'),
            icon: KnowledgeIcon,
            available: () => true,
            ui: {
              kind: 'popupSelect',
              searchMode: 'substring',
              searchLabels: () => ({
                placeholder: t('contextSearch'),
                empty: t('contextNoFolders'),
                noResults: t('contextSearchNoMatch'),
              }),
              options: async () => knowledgeCommandOptions(t, currentStore),
              onSelect: (option) => {
                const id = option !== null && typeof option === 'object' && typeof option.id === 'string'
                  ? option.id
                  : undefined
                // An unrecognised row is ignored rather than clearing the choice.
                if (id === undefined) return
                setContextFolder(id, { explicit: true })
              },
            },
          }))
        }))

        // Background knowledge: a note folder offered to the model, chosen under
        // the composer so it sits beside the conversation it applies to.
        guard('composer picker', () => ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
          name: 'conversation.composer.dock',
          id: 'dsh-notes.context',
          locale: NS,
        }, NotesContextPicker)))

        // The settings dialog is a window-level overlay, not a box inside the
        // 186px tree column: at root scope it can centre over the whole window.
        guard('git dialog', () => ctx.slots.inject('shell.overlay', () => ctx.slots.register({
          name: 'shell.overlay',
          id: 'dsh-notes.git-dialog',
          locale: NS,
        }, GitDialogOverlay)))

        // Storage lifecycle belongs to the plugin, not to a mounted page: a
        // collapsed column unmounts its bodies, and the last keystrokes still
        // have to reach disk before a reload.
        guard('storage lifecycle', () => installSharedStorage())

        // One gesture for the whole page, not per page body: clicking the
        // pushed-aside conversation collapses the column. It is armed only
        // while a note is open and the page is on screen.
        ctx.effect(() => {
          const onPointerDown = (event) => {
            armedPress = false
            if (event.button !== 0) return
            if (gitDialogOpen) return
            if (uiState.openId === undefined) return
            if (!notePageIsMounted()) return
            if (!isOutsideSidebar(event.target)) return
            let expanded = false
            try { expanded = ctx.sidebarRight.isExpanded() } catch { expanded = false }
            armedPress = expanded
            pressX = event.clientX ?? 0
            pressY = event.clientY ?? 0
          }
          const onClick = (event) => {
            if (!armedPress || event.button !== 0) return
            armedPress = false
            if (!notePageIsMounted()) return
            if (!isOutsideSidebar(event.target)) return
            collapseNotesColumn(ctx)
          }
          // A press that turns into a drag or a cancelled gesture ends without
          // a click; the press never inherits the next click.
          const disarm = () => { armedPress = false }
          const onPointerUp = (event) => {
            if (!armedPress) return
            const moved = Math.abs(event.clientX - pressX) > 4 || Math.abs(event.clientY - pressY) > 4
            if (moved) armedPress = false
          }
          window.addEventListener('pointerdown', onPointerDown, true)
          window.addEventListener('pointerup', onPointerUp, true)
          window.addEventListener('click', onClick)
          window.addEventListener('pointercancel', disarm, true)
          window.addEventListener('dragstart', disarm, true)
          return () => {
            window.removeEventListener('pointerdown', onPointerDown, true)
            window.removeEventListener('pointerup', onPointerUp, true)
            window.removeEventListener('click', onClick)
            window.removeEventListener('pointercancel', disarm, true)
            window.removeEventListener('dragstart', disarm, true)
          }
        }, 'dsh-notes: collapse on outside click')
      },
    }
  },
})
