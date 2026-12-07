/**
 * Client half of the notes bundle.
 *
 * Two right-Sidebar page types share one notebook store:
 * - `dsh-notes` is the list: the current Workspace's notes with new, delete,
 *   and select, offered as a card on the Sidebar's guide page.
 * - `dsh-note` is the note itself: a full-height writing surface that takes the
 *   Sidebar's pane, so opening it expands the column and pushes the
 *   conversation left. Clicking the pushed-aside conversation collapses the
 *   column again.
 *
 * Notebooks are keyed by Workspace and stored in the browser's localStorage;
 * a refusal (private mode, quota) falls back to an in-memory copy for the
 * lifetime of the page. Nothing leaves the browser and no model request is
 * made.
 */
window.__ModuleLoader__.load({
  id: '@local/dsh-notes-plugin',
  factory(require) {
    // React comes from the browser module table; never bundle a second copy.
    const React = require('react')
    const h = React.createElement
    const { useEffect, useRef, useState } = React

    /** One locale namespace owns every string this plugin renders. */
    const NS = 'dsh-notes'

    /** Implementation identities in the tab system; each is also its body's slot key. */
    const LIST_ID = '@local/dsh-notes-plugin'
    const LIST_KIND = 'dsh-notes'
    const NOTE_ID = '@local/dsh-notes-plugin/note'
    const NOTE_KIND = 'dsh-note'

    /** localStorage key; the stored value is `{ version, buckets }`. */
    const STORAGE_KEY = 'dsh-notes/v1'

    const EMPTY_BUCKET = Object.freeze({ notes: [] })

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

    function readRaw() {
      // Once a write was refused, the in-memory copy is newer than anything
      // the browser still holds.
      if (degraded && memory.has(STORAGE_KEY)) return memory.get(STORAGE_KEY)
      try {
        const local = window.localStorage
        if (local !== undefined && local !== null) {
          const value = local.getItem(STORAGE_KEY)
          if (typeof value === 'string') return value
        }
      } catch {
        markDegraded()
      }
      return memory.get(STORAGE_KEY) ?? null
    }

    function writeRaw(text) {
      memory.set(STORAGE_KEY, text)
      try {
        const local = window.localStorage
        if (local === undefined || local === null) {
          markDegraded()
          return
        }
        local.setItem(STORAGE_KEY, text)
      } catch {
        markDegraded()
      }
    }

    /** Keep only well-formed records so one corrupt entry cannot break the panel. */
    function sanitizeBuckets(input) {
      const output = {}
      for (const key of Object.keys(input)) {
        const value = input[key]
        if (value === null || typeof value !== 'object') continue
        const notes = []
        if (Array.isArray(value.notes)) {
          for (const note of value.notes) {
            if (note === null || typeof note !== 'object') continue
            if (typeof note.id !== 'string' || note.id === '') continue
            if (typeof note.body !== 'string') continue
            notes.push({
              id: note.id,
              body: note.body,
              updatedAt: typeof note.updatedAt === 'number' ? note.updatedAt : 0,
              ...(typeof note.createdAt === 'number' ? { createdAt: note.createdAt } : {}),
            })
          }
        }
        output[key] = { notes }
      }
      return output
    }

    function readStore() {
      const raw = readRaw()
      if (raw === null) return { buckets: {} }
      try {
        const parsed = JSON.parse(raw)
        const buckets = parsed === null || typeof parsed !== 'object' ? undefined : parsed.buckets
        if (buckets === null || typeof buckets !== 'object') return { buckets: {} }
        return { buckets: sanitizeBuckets(buckets) }
      } catch {
        return { buckets: {} }
      }
    }

    function persist(store) {
      try {
        writeRaw(JSON.stringify({ version: 1, buckets: store.buckets }))
      } catch {
        markDegraded()
      }
    }

    /** Apply one bucket change to a copy of the store. */
    function withBucket(store, key, change) {
      const current = store.buckets[key] ?? { notes: [] }
      return { buckets: { ...store.buckets, [key]: change(current) } }
    }

    // One page owns one notebook store: the panel and the editor read the same
    // record, so neither can overwrite the other's notes.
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
        persist(currentStore)
      }, 200)
    }

    /** Write the latest notebook now; safe to call after a surface unmounts. */
    function flushWrite() {
      if (writeTimer !== 0) {
        window.clearTimeout(writeTimer)
        writeTimer = 0
      }
      persist(currentStore)
    }

    /** Commit one store change; returns whether anything changed. */
    function commitStore(change) {
      const next = change(currentStore)
      if (next === currentStore) return false
      adoptStore(next)
      scheduleWrite()
      return true
    }

    let noteSerial = 0

    function newNoteId() {
      noteSerial += 1
      // Random suffix: two tabs can mint in the same millisecond.
      return `n${Date.now().toString(36)}${noteSerial.toString(36)}${Math.random().toString(36).slice(2, 6)}`
    }

    // --------------------------------------------------------------- ui state

    /** Which note is open in which Session, and whether it shows source or preview. */
    const OPEN_KEY = 'dsh-notes/open/v1'
    /** Whether the note page shows its directory column. */
    const TREE_KEY = 'dsh-notes/tree/v1'

    function readTreeOpen() {
      try {
        const raw = window.localStorage?.getItem(TREE_KEY)
        return raw === null || raw === undefined ? true : raw === '1'
      } catch {
        return true
      }
    }

    function persistTreeOpen() {
      try {
        window.localStorage?.setItem(TREE_KEY, uiState.treeOpen ? '1' : '0')
      } catch {
        // A display preference: losing it only reopens the column.
      }
    }

    function readOpen() {
      try {
        const raw = window.localStorage?.getItem(OPEN_KEY)
        if (typeof raw !== 'string') return { open: undefined }
        const parsed = JSON.parse(raw)
        if (parsed === null || typeof parsed !== 'object') return { open: undefined }
        const { sessionId, key, id, workspaceLabel } = parsed
        if (typeof sessionId !== 'string' || typeof key !== 'string' || typeof id !== 'string') {
          return { open: undefined }
        }
        return {
          open: { sessionId, key, id, workspaceLabel: typeof workspaceLabel === 'string' ? workspaceLabel : undefined },
        }
      } catch {
        return { open: undefined }
      }
    }

    let uiState = { mode: 'live', treeOpen: readTreeOpen(), ...readOpen() }
    const uiListeners = new Set()

    function uiSnapshot() {
      return uiState
    }

    function subscribeUi(listener) {
      uiListeners.add(listener)
      return () => { uiListeners.delete(listener) }
    }

    function persistOpen() {
      try {
        window.localStorage?.setItem(OPEN_KEY, JSON.stringify(uiState.open ?? null))
      } catch {
        // Open state is a convenience; losing it only restores the list.
      }
    }

    function setUi(patch) {
      const treeChanged = patch.treeOpen !== undefined && patch.treeOpen !== uiState.treeOpen
      uiState = { ...uiState, ...patch }
      persistOpen()
      if (treeChanged) persistTreeOpen()
      for (const listener of uiListeners) listener(uiState)
    }

    function openNote(sessionId, key, id, workspaceLabel) {
      setUi({ open: { sessionId, key, id, workspaceLabel } })
    }

    function closeNote() {
      if (uiState.open === undefined) return
      setUi({ open: undefined })
    }

    function createNoteIn(key) {
      const id = newNoteId()
      commitStore((previous) => withBucket(previous, key, (current) => ({
        ...current,
        notes: [{ id, body: '', updatedAt: Date.now(), createdAt: Date.now() }, ...current.notes],
      })))
      return id
    }

    function deleteNoteIn(key, id) {
      const open = uiState.open
      commitStore((previous) => withBucket(previous, key, (current) => ({
        ...current,
        notes: current.notes.filter((note) => note.id !== id),
      })))
      if (open !== undefined && open.id === id) closeNote()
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
      '(\\[[^\\]\\n]+\\]\\([^)\\s]+\\))',
    ].join('|')

    function escapeHtml(text) {
      return String(text)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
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
          out.push(`<pre><code>${escapeHtml(body.join('\n'))}</code></pre>`)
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
          const ordered = ORDERED.test(line)
          const pattern = ordered ? ORDERED : BULLET
          const startNumber = ordered ? Number(ORDERED.exec(line)[2]) || 1 : 1
          const items = []
          while (index < lines.length) {
            const item = pattern.exec(lines[index])
            if (item === null) break
            items.push(`<li>${inlineHtml(ordered ? item[3] : item[2])}</li>`)
            index += 1
          }
          out.push(ordered
            ? `<ol${startNumber === 1 ? '' : ` start="${startNumber}"`}>${items.join('')}</ol>`
            : `<ul>${items.join('')}</ul>`)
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

    function ListIcon() {
      return h('svg', {
        width: 14, height: 14, viewBox: '0 0 14 14', fill: 'none', 'aria-hidden': true,
        style: { display: 'block', flex: 'none' },
      },
      h('path', { d: 'M5 3.5h7M5 7h7M5 10.5h7', stroke: 'currentColor', strokeWidth: 1.2, strokeLinecap: 'round' }),
      h('path', { d: 'M2 3.5h.01M2 7h.01M2 10.5h.01', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round' }))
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

    // ----------------------------------------------------------------- styles

    // Component-local, so unmounting either surface removes the rules again.
    // Every colour, radius, and size reads a host token; a missing token falls
    // back to a neutral value rather than a literal palette.
    const CSS = `
.dsh-notes-panel{display:flex;flex:1 1 auto;flex-direction:column;min-width:0;height:100%;min-height:0;box-sizing:border-box;color:var(--dsw-alias-label-primary);font-size:var(--dsh-content-font-size-secondary,13px);line-height:1.5}
.dsh-notes-panel-head{display:flex;align-items:center;gap:8px;flex:none;padding:10px 10px 6px}
.dsh-notes-subline{display:block;flex:none;padding:0 12px 6px;color:var(--dsw-alias-label-caption);font-size:12px;line-height:1.4;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.dsh-notes-sr{position:absolute;width:1px;height:1px;margin:-1px;padding:0;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap;border:0}
.dsh-notes-panel-title{font-size:13px;font-weight:600;line-height:1;white-space:nowrap}
.dsh-notes-panel-count{color:var(--dsw-alias-label-caption);font-size:12px;line-height:1}
.dsh-notes-panel-spacer{flex:1 1 auto}
.dsh-notes-rows{flex:1 1 auto;min-height:0;overflow-y:auto;display:flex;flex-direction:column;gap:2px;padding:2px 8px 8px}
.dsh-notes-row{display:flex;align-items:stretch;gap:2px;border-radius:var(--dsw-radius-md,8px);flex:none}
.dsh-notes-row:hover{background:var(--dsw-alias-interactive-bg-hover)}
.dsh-notes-row[data-active="true"]{background:var(--dsw-alias-interactive-bg-hover-solid,var(--dsw-alias-interactive-bg-hover))}
.dsh-notes-row-main{flex:1 1 auto;min-width:0;display:flex;flex-direction:column;gap:3px;padding:7px 8px;border:none;border-radius:inherit;background:transparent;color:inherit;font:inherit;text-align:left;cursor:pointer}
.dsh-notes-row-main:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-brand-primary));outline-offset:-2px}
.dsh-notes-row-title{font-size:13px;line-height:1.35;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.dsh-notes-row-preview{font-size:12px;line-height:1.35;color:var(--dsw-alias-label-secondary);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.dsh-notes-row-delete{flex:none;min-width:26px;padding:0 6px;border:none;border-radius:var(--dsw-radius-sm,6px);background:transparent;color:var(--dsw-alias-label-caption);font:inherit;font-size:12px;line-height:1;cursor:pointer}
.dsh-notes-row-delete:hover{background:var(--dsw-alias-interactive-bg-hover-danger);color:var(--dsw-alias-state-error-primary)}
.dsh-notes-row-delete[data-armed="true"]{color:var(--dsw-alias-state-error-primary)}
.dsh-notes-empty{margin:auto;display:flex;flex-direction:column;align-items:center;gap:10px;padding:28px 16px;text-align:center;color:var(--dsw-alias-label-secondary);font-size:12px;line-height:1.5}
.dsh-notes-empty-title{font-size:13px;color:var(--dsw-alias-label-primary)}
.dsh-notes-panel-foot{flex:none;display:flex;align-items:center;gap:6px;padding:6px 12px 10px;color:var(--dsw-alias-label-caption);font-size:12px;line-height:1.4}
.dsh-notes-foot-text{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dsh-notes-btn{display:inline-flex;align-items:center;gap:5px;height:24px;padding:0 8px;border:none;border-radius:var(--dsw-radius-sm,6px);background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:12px;line-height:1;white-space:nowrap;cursor:pointer}
.dsh-notes-btn:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.dsh-notes-btn:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-brand-primary));outline-offset:1px}
.dsh-notes-btn[data-danger="true"]{color:var(--dsw-alias-state-error-primary)}
.dsh-notes-btn[data-danger="true"]:hover{background:var(--dsw-alias-interactive-bg-hover-danger);color:var(--dsw-alias-state-error-primary)}
.dsh-notes-page{display:flex;flex:1 1 auto;flex-direction:column;min-width:0;height:100%;min-height:0;box-sizing:border-box;color:var(--dsw-alias-label-primary);font-size:var(--dsh-content-font-size-secondary,13px);line-height:1.5}
.dsh-notes-page-head{display:flex;align-items:center;gap:4px;flex:none;padding:8px 8px 6px 12px;border-bottom:1px solid var(--dsw-alias-border-l1)}
.dsh-notes-page-title{flex:1 1 auto;min-width:0;font-size:13px;font-weight:600;line-height:1.3;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.dsh-notes-page-body{flex:1 1 auto;min-height:0;display:flex;min-width:0}
.dsh-notes-surface{flex:1 1 auto;min-width:0;min-height:0;display:flex;flex-direction:column;position:relative}
.dsh-notes-menu{position:absolute;z-index:6;display:flex;flex-direction:column;min-width:200px;padding:4px;box-sizing:border-box;border:1px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-md,8px);background:var(--dsw-alias-bg-overlay,var(--dsw-alias-bg-layer-1));box-shadow:var(--dsw-elevation-panel,0 10px 28px rgba(0,0,0,.28))}
.dsh-notes-menu-item{display:flex;align-items:center;gap:10px;width:100%;height:26px;padding:0 8px;border:none;border-radius:var(--dsw-radius-sm,6px);background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:12px;line-height:1;text-align:left;cursor:pointer}
.dsh-notes-menu-item:hover{background:var(--dsw-alias-interactive-bg-hover)}
.dsh-notes-menu-item:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-brand-primary));outline-offset:-2px}
.dsh-notes-menu-label{flex:1 1 auto;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.dsh-notes-menu-hint{flex:none;color:var(--dsw-alias-label-caption);font-size:11px}
.dsh-notes-menu-sep{height:1px;margin:4px 6px;background:var(--dsw-alias-border-l1)}
.dsh-notes-menu-input{width:100%;box-sizing:border-box;height:26px;padding:0 8px;border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-sm,6px);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font:inherit;font-size:12px}
.dsh-notes-menu-input:focus{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-brand-primary));outline-offset:-1px}
.dsh-notes-tree{flex:none;width:172px;display:flex;flex-direction:column;min-height:0;border-right:1px solid var(--dsw-alias-border-l1)}
.dsh-notes-tree-head{display:flex;align-items:center;gap:5px;flex:none;padding:6px 4px 4px 10px}
.dsh-notes-tree-title{min-width:0;font-size:12px;font-weight:600;line-height:1;color:var(--dsw-alias-label-secondary);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.dsh-notes-tree-rows{flex:1 1 auto;min-height:0;overflow-y:auto;display:flex;flex-direction:column;gap:1px;padding:0 6px 6px}
.dsh-notes-tree-row{display:block;width:100%;flex:none;box-sizing:border-box;padding:5px 8px;border:none;border-radius:var(--dsw-radius-sm,6px);background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:12px;line-height:1.4;text-align:left;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;cursor:pointer}
.dsh-notes-tree-row:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.dsh-notes-tree-row[data-active="true"]{background:var(--dsw-alias-interactive-bg-hover-solid,var(--dsw-alias-interactive-bg-hover));color:var(--dsw-alias-label-primary);font-weight:600}
.dsh-notes-tree-row:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-brand-primary));outline-offset:-2px}
.dsh-notes-tree-empty{padding:8px;color:var(--dsw-alias-label-caption);font-size:12px;line-height:1.4}
.dsh-notes-tree-foot{flex:none;padding:4px 6px 8px}
.dsh-notes-iconbtn{display:inline-flex;align-items:center;justify-content:center;width:24px;height:24px;padding:0;border:none;border-radius:var(--dsw-radius-sm,6px);background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer;flex:none}
.dsh-notes-iconbtn:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.dsh-notes-iconbtn:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-brand-primary));outline-offset:1px}
.dsh-notes-rich{flex:1 1 auto;min-height:0;overflow-y:auto;padding:12px 14px 48px;font-size:var(--dsh-content-font-size,14px);line-height:1.75;overflow-wrap:anywhere;outline:none;cursor:text;caret-color:var(--dsw-alias-label-primary)}
.dsh-notes-rich:focus{outline:none}
.dsh-notes-rich :is(h1,h2,h3,h4,h5,h6){margin:14px 0 6px}
.dsh-notes-rich :is(ul,ol){margin:0 0 8px;padding-left:22px}
.dsh-notes-rich table{border-collapse:collapse;table-layout:fixed;width:100%;margin:8px 0;font-size:inherit}
.dsh-notes-rich :is(th,td){box-sizing:border-box;min-width:3em;padding:5px 8px;border:1px solid var(--dsw-alias-border-l1);vertical-align:top;text-align:left;overflow-wrap:anywhere}
.dsh-notes-rich th{background:var(--dsw-alias-bg-layer-2);font-weight:600}
.dsh-notes-rich :is(th,td):empty{min-height:1.75em}
.dsh-notes-rich thead tr:first-child th{border-top-width:1px}
.dsh-notes-rich blockquote{margin:8px 0;padding-left:12px;border-left:2px solid var(--dsw-alias-border-l2)}
.dsh-notes-rich pre{margin:8px 0;padding:10px 12px;border-radius:var(--dsw-radius-sm,6px);background:var(--dsw-alias-markdown-code-block,var(--dsw-alias-bg-layer-2));overflow-x:auto;font-family:var(--dsw-font-markdown-code-block-font-family,ui-monospace,SFMono-Regular,Menlo,monospace);font-size:12px}
.dsh-notes-source{flex:1 1 auto;width:100%;min-height:0;box-sizing:border-box;resize:none;border:none;background:transparent;color:var(--dsw-alias-label-primary);font-family:inherit;font-size:var(--dsh-content-font-size,14px);line-height:1.75;padding:12px 14px}
.dsh-notes-source:focus{outline:none}
.dsh-notes-source::placeholder{color:var(--dsw-alias-label-caption)}
.dsh-notes-page-foot{flex:none;display:flex;align-items:center;gap:8px;padding:6px 12px 8px;color:var(--dsw-alias-label-caption);font-size:12px;line-height:1.4}
.dsh-notes-pick{margin:auto;display:flex;flex-direction:column;align-items:center;gap:10px;padding:28px 16px;text-align:center;color:var(--dsw-alias-label-secondary);font-size:12px}
.dsh-notes-rich a{color:var(--dsw-alias-link);text-decoration:none}
.dsh-notes-rich a:hover{text-decoration:underline}
`

    // ------------------------------------------------------------------ model

    /** localStorage bucket key for a Session: its Workspace, else its directory. */
    function bucketKeyFor(sessionId, workspaceId, cwd) {
      if (sessionId === undefined) return undefined
      if (workspaceId !== undefined) return `workspace:${workspaceId}`
      if (typeof cwd === 'string' && cwd !== '') return `cwd:${cwd.toLowerCase()}`
      // Neither the Workspace list nor the directory is known yet: no bucket,
      // rather than one the settled key would abandon (and a note with it).
      return undefined
    }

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

    function noteTitle(body, fallback) {
      const lines = noteLines(body)
      return lines.length === 0 ? fallback : truncate(lines[0], 42)
    }

    function noteSnippet(body) {
      const lines = noteLines(body)
      return lines.length <= 1 ? '' : truncate(lines.slice(1).join(' '), 96)
    }

    /**
     * Newest first, in the order notes were created: the directory must not
     * reshuffle under the pointer every time the open note is edited.
     */
    function sortedByCreation(notes) {
      return [...notes].sort((a, b) => ((b.createdAt ?? b.updatedAt) - (a.createdAt ?? a.updatedAt))
        || a.id.localeCompare(b.id))
    }

    /** Most recently edited first; the id keeps equal timestamps stable. */
    function sortedNotes(notes) {
      return [...notes].sort((a, b) => (b.updatedAt - a.updatedAt) || a.id.localeCompare(b.id))
    }

    // ------------------------------------------------------------------ hooks

    /** One module-level lifecycle hook: flush and follow other tabs while any surface is mounted. */
    function installSharedStorage() {
      const onPageHide = () => { flushWrite() }
      const onStorage = (event) => {
        if (event.key === null || event.key === STORAGE_KEY) {
          // A write still pending here is newer than what that tab saw.
          if (writeTimer === 0) adoptStore(readStore())
          return
        }
        if (event.key === OPEN_KEY) {
          uiState = { ...uiState, open: readOpen().open }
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

    /** The Workspace (or directory) the Session in view belongs to. */
    function useWorkspace(sessionId, useSessions, useWorkspaces) {
      const cwd = useSessions((list) => (sessionId === undefined ? undefined : list.byId[sessionId]?.cwd))
      const workspaces = useWorkspaces((snapshot) => snapshot)
      const workspace = sessionId === undefined || workspaces.phase !== 'ready'
        ? undefined
        : workspaces.items.find((item) => item.sessionIds.includes(sessionId))
      const folder = typeof cwd === 'string' && cwd !== ''
        ? cwd.split(/[\\/]/).filter((part) => part !== '').pop()
        : undefined
      // The Workspace id wins whenever it is known; a directory is the stand-in
      // only for Sessions that no Workspace owns, so the key never flips from one
      // form to the other and orphans a note.
      const key = workspace !== undefined
        ? `workspace:${workspace.workspaceId}`
        : workspaces.phase === 'ready' && typeof cwd === 'string' && cwd !== ''
          ? `cwd:${cwd.toLowerCase()}`
          : undefined
      return { key, label: workspace?.title ?? folder, loading: key === undefined }
    }

    // ------------------------------------------------------------- list page

    /**
     * The right-Sidebar list page: notes of the current Workspace, with new,
     * delete, and select. Selecting a note reveals the note page beside it.
     */
    function NotesPanel({ t, sessionId, useSessions, useWorkspaces, openNoteTab, useTabInfo }) {
      const workspace = useWorkspace(sessionId, useSessions, useWorkspaces)
      const store = useNotebook()
      const ui = useNotesUi()
      const tabInfo = useTabInfo()
      const [armedId, setArmedId] = useState(undefined)
      const [storageDegraded, setStorageDegraded] = useState(degraded)
      const armedAt = useRef(0)

      useEffect(() => {
        const onDegraded = () => { setStorageDegraded(true) }
        degradedListeners.add(onDegraded)
        return () => { degradedListeners.delete(onDegraded) }
      }, [])

      // Arming belongs to one note and one workspace.
      useEffect(() => {
        setArmedId(undefined)
        armedAt.current = 0
      }, [workspace.key])

      useEffect(() => {
        if (armedId === undefined) return
        const timer = window.setTimeout(() => {
          setArmedId(undefined)
          armedAt.current = 0
        }, 5000)
        return () => { window.clearTimeout(timer) }
      }, [armedId])

      if (workspace.key === undefined) {
        return h('div', { className: 'dsh-notes-panel' },
          h('style', null, CSS),
          h('div', { className: 'dsh-notes-panel-head' },
            h('span', { className: 'dsh-notes-panel-title' }, t('panelTitle'))),
          h('div', { className: 'dsh-notes-empty' },
            h('span', null, workspace.loading ? t('loading') : t('noWorkspace'))))
      }

      const notebook = store.buckets[workspace.key] ?? EMPTY_BUCKET
      const notes = sortedNotes(notebook.notes)
      const key = workspace.key

      const reveal = (id) => {
        openNote(sessionId, key, id, workspace.label)
        openNoteTab(tabInfo.tab.id)
      }

      const addNote = () => {
        setArmedId(undefined)
        // An untouched blank note is the note the user means to write in:
        // reuse it instead of stacking identical "Untitled note" rows.
        const blank = notes.find((note) => note.body.trim() === '')
        if (blank !== undefined) {
          reveal(blank.id)
          return
        }
        reveal(createNoteIn(key))
      }

      const removeNote = (id) => {
        setArmedId(id)
        if (armedId !== id) {
          armedAt.current = Date.now()
          return
        }
        // A double-click must not confirm its own arming click.
        if (Date.now() - armedAt.current < 400) return
        setArmedId(undefined)
        armedAt.current = 0
        deleteNoteIn(key, id)
      }

      const head = h('div', { className: 'dsh-notes-panel-head' },
        h('span', { className: 'dsh-notes-panel-title' }, t('panelTitle')),
        notes.length > 0 ? h('span', { className: 'dsh-notes-panel-count' }, t('panelCount', { n: notes.length })) : null,
        h('span', { className: 'dsh-notes-panel-spacer' }),
        h('button', { type: 'button', className: 'dsh-notes-btn', onClick: addNote, title: t('newNote') },
          h(PlusIcon, null), h('span', null, t('newNote'))))

      const list = h('div', { className: 'dsh-notes-rows', role: notes.length === 0 ? undefined : 'list' },
        notes.length === 0
          ? h('div', { className: 'dsh-notes-empty' },
            h('span', { className: 'dsh-notes-empty-title' }, t('emptyTitle')),
            h('span', null, t('emptyHint')))
          : notes.map((note) => {
            const title = noteTitle(note.body, t('untitled'))
            const snippet = noteSnippet(note.body)
            const active = ui.open !== undefined
              && ui.open.sessionId === sessionId
              && ui.open.key === key
              && ui.open.id === note.id
            const armed = armedId === note.id
            // A notebook's primary action is writing: a row opens the editor.
            return h('div', {
              key: note.id,
              className: 'dsh-notes-row',
              role: 'listitem',
              'data-active': active ? 'true' : 'false',
            },
            h('button', {
              type: 'button',
              className: 'dsh-notes-row-main',
              'aria-current': active ? 'true' : undefined,
              onClick: () => { reveal(note.id) },
            },
            h('span', { className: 'dsh-notes-row-title' }, title),
            snippet === '' ? null : h('span', { className: 'dsh-notes-row-preview' }, snippet)),
            h('button', {
              type: 'button',
              className: 'dsh-notes-row-delete',
              'data-armed': armed ? 'true' : 'false',
              'aria-label': armed ? t('confirmDeleteNote', { title }) : t('deleteNote', { title }),
              onClick: () => { removeNote(note.id) },
            }, armed ? t('confirmDelete') : '×'))
          }))

      const subline = workspace.label === undefined
        ? null
        : h('span', { className: 'dsh-notes-subline' }, t('panelWorkspace', { name: workspace.label }))

      const foot = h('div', { className: 'dsh-notes-panel-foot' },
        h('span', { className: 'dsh-notes-foot-text' },
          storageDegraded ? t('memoryOnly') : t('panelPersist')))

      return h('div', { className: 'dsh-notes-panel' },
        h('style', null, CSS), head, subline, list, foot)
    }

    // ------------------------------------------------------------ live surface

    function domToMarkdown(root) {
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
          default: return inner()
        }
      }

      const listItem = (item, marker) => {
        const parts = [...item.childNodes]
        // The first child is the item's own line; later block children are
        // indented continuation lines.
        let first = true
        const buffer = []
        for (const child of parts) {
          const blockish = child.nodeType === 1
            && ['div', 'p', 'ul', 'ol', 'blockquote', 'pre', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6'].includes(child.tagName.toLowerCase())
          if (!blockish) {
            buffer.push(child)
            continue
          }
          const text = inline(child).trim()
          if (first) { buffer.splice(0, buffer.length); first = 'extra'; lines.push(`${marker} ${text}`) }
          else if (text !== '') lines.push(`  ${text}`)
        }
        const text = [...buffer].map(inline).join('').trim()
        if (text !== '') lines.push(`${marker} ${text}`)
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
            const items = [...node.children].filter((child) => child.tagName.toLowerCase() === 'li')
            items.forEach((item, index) => {
              listItem(item, name === 'ul' ? '-' : `${Number(node.getAttribute('start') ?? 1) + index}.`)
            })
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
              let align = []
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
            lines.push('```', ...code.split('\n'), '```')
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
      const text = line.textContent
      const match = /^(#{1,6}|>|[-*+]|\d{1,9}[.)])\s$/.exec(text)
      if (match === null) return false
      const marker = match[1]
      const rest = text.slice(match[0].length)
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
      const range = doc.createRange()
      const target = replacement.tagName.toLowerCase() === 'ul' || replacement.tagName.toLowerCase() === 'ol'
        ? replacement.firstChild
        : replacement
      range.selectNodeContents(target ?? replacement)
      range.collapse(false)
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



    /** A fresh 2×2 table, with its header cells ready to be typed over. */
    function tableSkeleton() {
      return '<table><thead><tr><th>&nbsp;</th><th>&nbsp;</th></tr></thead>'
        + '<tbody><tr><td>&nbsp;</td><td>&nbsp;</td></tr>'
        + '<tr><td>&nbsp;</td><td>&nbsp;</td></tr></tbody></table><p><br></p>'
    }

    // ---------------------------------------------------------- rich surface

    /**
     * The single, live view: one continuous editing surface for the whole note,
     * like Typora — Markdown markers become formatting as they are typed, and
     * a right-click menu offers the formats the serializer understands.
     */
    function NoteRich({ t, noteId, body, onChange }) {
      const rootRef = useRef(null)
      const composing = useRef(false)
      const lastSerialized = useRef(body)
      const seededFor = useRef(undefined)
      const seededMarkdown = useRef(body)
      const [seed, setSeed] = useState(0)
      const [menu, setMenu] = useState(undefined)
      const [link, setLink] = useState(undefined)
      const menuRef = useRef(null)
      const savedRange = useRef(undefined)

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

        const document = root.ownerDocument
        const target = root.lastElementChild ?? root
        const range = document.createRange()
        range.selectNodeContents(target)
        range.collapse(false)
        const selection = document.getSelection()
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
        const markdown = domToMarkdown(root)
        if (markdown === lastSerialized.current) return
        lastSerialized.current = markdown
        seededMarkdown.current = markdown
        onChange(markdown)
      }

      const onInput = () => {
        if (composing.current) return
        applyRules()
        commit()
      }

      /** Run one editing command, then store the result and close the menu. */
      const run = (command, value) => {
        const root = rootRef.current
        if (root === null) return
        const document = root.ownerDocument
        root.focus({ preventScroll: true })
        try {
          document.execCommand('styleWithCSS', false, false)
        } catch {
          // Not every engine has it; tags are the default anyway.
        }
        try {
          document.execCommand(command, false, value)
        } catch {
          // A refused command leaves the note untouched.
        }
        commit()
        closeMenu()
      }

      /** Wrap the selection in an inline element (code has no native command). */
      const wrapSelection = (tag) => {
        const root = rootRef.current
        if (root === null) return
        const document = root.ownerDocument
        const selection = document.getSelection()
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
        const document = root.ownerDocument
        const selection = document.getSelection()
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
        { id: 'pre', label: t('fmtPre'), hint: '', run: () => run('formatBlock', '<pre>') },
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
            // Rich clipboard content would smuggle foreign markup into a
            // Markdown document; take the text and let the rules re-format it.
            event.preventDefault()
            const text = event.clipboardData?.getData('text/plain') ?? ''
            if (text === '') return
            const selection = event.currentTarget.ownerDocument.getSelection()
            if (selection === null || selection.rangeCount === 0) return
            const range = selection.getRangeAt(0)
            range.deleteContents()
            const lines = text.replace(/\r\n?/g, '\n').split('\n')
            const fragment = event.currentTarget.ownerDocument.createDocumentFragment()
            lines.forEach((line, index) => {
              if (index > 0) fragment.append(event.currentTarget.ownerDocument.createElement('br'))
              fragment.append(event.currentTarget.ownerDocument.createTextNode(line))
            })
            range.insertNode(fragment)
            range.collapse(false)
            commit()
          },
          onKeyDown: (event) => {
            if (event.nativeEvent?.isComposing === true) return
            if (onShortcut(event)) return
            if (event.key === 'Tab') {
              // Tab walks the table, the way a note-taking editor is expected to.
              const root = event.currentTarget
              const selection = root.ownerDocument.getSelection()
              const anchor = selection?.anchorNode ?? null
              const host = anchor === null ? null : (anchor.nodeType === 3 ? anchor.parentNode : anchor)
              const cellNode = typeof host?.closest === 'function' ? host.closest('td, th') : null
              const table = cellNode === null ? null : cellNode.closest('table')
              if (cellNode === null || table === null) return
              event.preventDefault()
              const cells = [...table.querySelectorAll('td, th')]
              const next = cells[cells.indexOf(cellNode) + (event.shiftKey ? -1 : 1)]
              if (next === undefined) return
              const range = root.ownerDocument.createRange()
              range.selectNodeContents(next)
              range.collapse(false)
              if (selection !== null) {
                selection.removeAllRanges()
                selection.addRange(range)
              }
              return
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
            const document = root.ownerDocument
            const place = (node) => {
              const range = document.createRange()
              range.selectNodeContents(node)
              range.collapse(false)
              selection.removeAllRanges()
              selection.addRange(range)
            }
            if (item.textContent.trim() === '') {
              const paragraph = document.createElement('p')
              paragraph.append(document.createElement('br'))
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
              const next = document.createElement('li')
              next.append(document.createElement('br'))
              item.after(next)
              place(next)
            }
            commit()
          },
        }),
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

    // ------------------------------------------------------------- note page

    /**
     * The note page: a full-height writing surface that takes the right
     * Sidebar's pane, so the conversation keeps its narrowed width. The panel
     * itself is pushed out from the right by the host whenever the column is
     * not already open; clicking the pushed-aside conversation collapses it
     * again (see the module-level gesture below).
     */
    function NotePage({ t, sessionId, openListTab, collapseSidebar, useTabInfo }) {
      const store = useNotebook()
      const ui = useNotesUi()
      const tabInfo = useTabInfo()
      const [armedDelete, setArmedDelete] = useState(0)
      const [storageDegraded, setStorageDegraded] = useState(degraded)

      const open = ui.open !== undefined && ui.open.sessionId === sessionId ? ui.open : undefined
      const bucket = open === undefined ? undefined : store.buckets[open.key]
      const note = bucket === undefined || open === undefined
        ? undefined
        : bucket.notes.find((item) => item.id === open.id)

      useEffect(() => {
        const onDegraded = () => { setStorageDegraded(true) }
        degradedListeners.add(onDegraded)
        return () => { degradedListeners.delete(onDegraded) }
      }, [])

      // Another note starts with its delete button unarmed.
      useEffect(() => {
        setArmedDelete(0)
      }, [open?.id])

      useEffect(() => {
        if (armedDelete === 0) return
        const timer = window.setTimeout(() => { setArmedDelete(0) }, 5000)
        return () => { window.clearTimeout(timer) }
      }, [armedDelete])

      // A note removed elsewhere leaves this page with nothing to show.
      useEffect(() => {
        if (open === undefined) return
        if (store.buckets[open.key]?.notes.some((item) => item.id === open.id) === true) return
        if (ui.open?.sessionId === sessionId) closeNote()
      }, [store, open, sessionId])

      const goToList = () => {
        openListTab(tabInfo.tab.id)
      }

      // A restored note tab with nothing open (a reload, or a note deleted
      // while closed) falls back to the list rather than an empty column.
      const recovered = useRef(false)
      useEffect(() => {
        if (open !== undefined || recovered.current) return
        recovered.current = true
        openListTab(tabInfo.tab.id)
      }, [])

      if (open === undefined || note === undefined) {
        return h('div', { className: 'dsh-notes-page', 'data-dsh-note-page': '' },
          h('style', null, CSS),
          h('div', { className: 'dsh-notes-pick' },
            h('span', { className: 'dsh-notes-empty-title' }, t('pickNote')),
            h('button', { type: 'button', className: 'dsh-notes-btn', onClick: goToList },
              h(ListIcon, null), h('span', null, t('openList')))))
      }

      const title = noteTitle(note.body, t('untitled'))
      const live = ui.mode !== 'source'
      const notes = sortedByCreation(bucket.notes)
      const treeOpen = ui.treeOpen !== false

      const switchTo = (id) => {
        setArmedDelete(0)
        openNote(sessionId, open.key, id, open.workspaceLabel)
      }

      const addNote = () => {
        setArmedDelete(0)
        const blank = notes.find((item) => item.body.trim() === '')
        switchTo(blank !== undefined ? blank.id : createNoteIn(open.key))
      }

      const changeBody = (next) => {
        setArmedDelete(0)
        commitStore((previous) => withBucket(previous, open.key, (current) => ({
          ...current,
          notes: current.notes.map((item) => (item.id === open.id
            ? { ...item, body: next, updatedAt: Date.now() }
            : item)),
        })))
      }

      const removeNote = () => {
        if (armedDelete === 0) {
          setArmedDelete(Date.now())
          return
        }
        if (Date.now() - armedDelete < 400) return
        setArmedDelete(0)
        const remaining = notes.filter((item) => item.id !== open.id)
        deleteNoteIn(open.key, open.id)
        // The directory stays put: continue with the next note, or fall back to
        // the list page when that was the last one.
        if (remaining.length > 0) {
          openNote(sessionId, open.key, remaining[0].id, open.workspaceLabel)
        } else {
          openListTab(tabInfo.tab.id)
        }
      }

      const toggleMode = () => {
        setArmedDelete(0)
        setUi({ mode: live ? 'source' : 'live' })
      }

      const toggleTree = () => {
        setUi({ treeOpen: !treeOpen })
      }

      // The directory lives in the page, so switching notes never leaves it.
      const directory = treeOpen
        ? h('div', { className: 'dsh-notes-tree', role: 'navigation', 'aria-label': t('treeLabel') },
          h('div', { className: 'dsh-notes-tree-head' },
            h('span', { className: 'dsh-notes-tree-title' }, t('panelTitle')),
            notes.length > 0
              ? h('span', { className: 'dsh-notes-panel-count' }, t('panelCount', { n: notes.length }))
              : null,
            h('span', { className: 'dsh-notes-panel-spacer' }),
            h('button', {
              type: 'button',
              className: 'dsh-notes-iconbtn',
              'aria-label': t('newNote'),
              title: t('newNote'),
              onClick: addNote,
            }, h(PlusIcon, null))),
          h('div', { className: 'dsh-notes-tree-rows', role: 'list' },
            notes.length === 0
              ? h('div', { className: 'dsh-notes-tree-empty' }, t('emptyTitle'))
              : notes.map((item) => {
                const active = item.id === open.id
                const label = noteTitle(item.body, t('untitled'))
                return h('button', {
                  key: item.id,
                  type: 'button',
                  role: 'listitem',
                  className: 'dsh-notes-tree-row',
                  'data-active': active ? 'true' : 'false',
                  'aria-current': active ? 'true' : undefined,
                  title: label,
                  onClick: () => { switchTo(item.id) },
                }, label)
              })),
          h('div', { className: 'dsh-notes-tree-foot' },
            h('button', {
              type: 'button',
              className: 'dsh-notes-btn',
              onClick: goToList,
            }, h(ListIcon, null), h('span', null, t('openList')))))
        : null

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
        h('button', {
          type: 'button',
          className: 'dsh-notes-btn',
          'aria-pressed': live ? 'true' : 'false',
          title: t('modeHint'),
          onClick: toggleMode,
        }, h('span', null, live ? t('liveMode') : t('sourceMode'))),
        h('button', {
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

      const surface = live
        ? h(NoteRich, {
          t,
          key: `${open.key}/${open.id}`,
          noteId: `${open.key}/${open.id}`,
          body: note.body,
          onChange: changeBody,
        })
        : h(NoteSource, { t, key: `${open.key}/${open.id}/source`, body: note.body, onChange: changeBody })

      const foot = h('div', { className: 'dsh-notes-page-foot' },
        h('span', { className: 'dsh-notes-foot-text' },
          storageDegraded
            ? t('memoryOnly')
            : open.workspaceLabel === undefined
              ? t('savedHint')
              : t('savedHintWorkspace', { name: open.workspaceLabel })),
        // Announced instead of renaming the focused button's own label.
        h('span', { className: 'dsh-notes-sr', 'aria-live': 'polite' },
          armedDelete === 0 ? '' : t('confirmDeleteNote', { title })))

      return h('div', { className: 'dsh-notes-page', 'data-dsh-note-page': '' },
        h('style', null, CSS), head,
        h('div', { className: 'dsh-notes-page-body' },
          directory,
          h('div', { className: 'dsh-notes-surface' }, surface)),
        foot)
    }

    // ---------------------------------------------------------- the gesture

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
     * back, exactly as in the reference notebook app. It runs on `click`, so
     * the click that triggers it still lands on its own target, and it ignores
     * the surfaces that are logically "inside": the Sidebar itself, either
     * column's resize handle, the expand/toggle controls, and portalled menus,
     * dialogs, and overlays.
     */
    function isOutsideSidebar(target) {
      if (!(target instanceof Element)) return false
      if (target.closest('[data-sidebar-right-session]') !== null) return false
      if (target.closest('[data-sidebar-right-expand], [data-sidebar-right-toggle]') !== null) return false
      if (target.closest('[data-side]') !== null) return false
      if (target.closest('[role="menu"], [role="dialog"], [role="listbox"], [role="tooltip"]') !== null) return false
      if (target.closest('[data-shell-overlay]') !== null) return false
      return true
    }

    /** Whether the note page is on screen, i.e. whether that gesture is meaningful. */
    function notePageIsMounted() {
      return document.querySelector('[data-dsh-note-page]') !== null
    }

    /** Live tab title: a title registration follows a language switch, the captured one does not. */
    function NotesTabTitle({ t }) {
      return t('tabTitle')
    }

    /** The note page's chip follows the note it shows, not the address it opened with. */
    function NoteTabTitle({ t }) {
      const store = useNotebook()
      const ui = useNotesUi()
      const open = ui.open
      const note = open === undefined
        ? undefined
        : store.buckets[open.key]?.notes.find((item) => item.id === open.id)
      return note === undefined ? t('noteTab') : noteTitle(note.body, t('untitled'))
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
            guideDescription: 'Markdown notes saved per workspace',
            panelTitle: 'Notes',
            panelCount: '{n}',
            newNote: 'New note',
            deleteNote: 'Delete {title}',
            delete: 'Delete',
            confirmDelete: 'Delete?',
            confirmDeleteNote: 'Confirm deleting {title}',
            liveMode: 'Live',            sourceMode: 'Source',
            modeHint: 'Switch between the live view and the Markdown source',
            treeLabel: 'Notes in this workspace',
            treeShow: 'Show the note list',
            treeHide: 'Hide the note list',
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
            noteTab: 'Note',
            openList: 'All notes',
            collapseNote: 'Collapse notes',
            pickNote: 'No note is open',
            loading: 'Loading this workspace…',
            noWorkspace: 'This session has no workspace yet',
            untitled: 'Untitled note',
            emptyTitle: 'No notes yet',
            emptyHint: 'Use New note to start writing',
            panelWorkspace: 'Workspace: {name}',
            panelPersist: 'Per workspace · this browser only',
            memoryOnly: 'Page only — reload loses changes',
            savedHint: 'Saved automatically in this browser',
            savedHintWorkspace: 'Saved automatically · {name}',
            placeholder: 'Write Markdown here…',
            editorLabel: 'Note content',
          }),
          'dsh-notes: English dictionary',
        )
        ctx.effect(
          () => ctx.locale.register(NS, 'zh', {
            tabTitle: '笔记',
            guideTitle: '笔记',
            guideDescription: '按工作区保存的 Markdown 笔记',
            panelTitle: '笔记',
            panelCount: '{n} 条',
            newNote: '新建笔记',
            deleteNote: '删除 {title}',
            delete: '删除',
            confirmDelete: '确认删除',
            confirmDeleteNote: '确认删除「{title}」',
            liveMode: '实时',
            sourceMode: '源码',
            modeHint: '在实时视图和 Markdown 源码之间切换',
            treeLabel: '本工作区的笔记',
            treeShow: '显示笔记列表',
            treeHide: '隐藏笔记列表',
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
            noteTab: '笔记内容',
            openList: '笔记列表',
            collapseNote: '收起笔记',
            pickNote: '还没有打开笔记',
            loading: '正在加载工作区…',
            noWorkspace: '这个会话还没有工作区',
            untitled: '未命名笔记',
            emptyTitle: '还没有笔记',
            emptyHint: '点「新建笔记」开始写',
            panelWorkspace: '工作区：{name}',
            panelPersist: '按工作区保存 · 仅本机浏览器',
            memoryOnly: '仅本页保存，刷新会丢失',
            savedHint: '自动保存在本机浏览器',
            savedHintWorkspace: '自动保存 · {name}',
            placeholder: '在这里写 Markdown…',
            editorLabel: '笔记内容',
          }),
          'dsh-notes: Chinese dictionary',
        )

        // Two page types share one notebook: the list (with its guide card)
        // and the note it shows beside the conversation.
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

        guard('list type', () => ctx.sidebarRightTabs.register({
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
          title: () => t('noteTab'),
        }))

        // The list page hands the pane to the note page: the list tab is
        // replaced, so the switch reads as one column transition rather than a
        // chip swap, and the column expands whenever it was collapsed.
        guard('list page', () => ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
          name: 'sidebar.right.pane.tab',
          key: LIST_ID,
          locale: NS,
          inject: () => ({
            openNoteTab: (replaceTabId) => {
              try {
                ctx.sidebarRight.openTab(NOTE_KIND, replaceTabId === undefined ? {} : { replaceTab: replaceTabId })
              } catch {
                // No Session on screen: nothing to reveal.
              }
            },
          }),
        }, NotesPanel)))

        guard('note page', () => ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
          name: 'sidebar.right.pane.tab',
          key: NOTE_ID,
          locale: NS,
          inject: () => ({
            openListTab: (replaceTabId) => {
              try {
                ctx.sidebarRight.openTab(LIST_KIND, replaceTabId === undefined ? {} : { replaceTab: replaceTabId })
              } catch {
                // No Session on screen: nothing to reveal.
              }
            },
            collapseSidebar: () => { collapseNotesColumn(ctx) },
          }),
        }, NotePage)))

        // Storage lifecycle belongs to the plugin, not to a mounted page: a
        // collapsed column unmounts its bodies, and the last keystrokes still
        // have to reach disk before a reload.
        guard('storage lifecycle', () => installSharedStorage())

        // One gesture for the whole page, not per page body: it must keep
        // working while the list tab is the one in front. It is armed only
        // while a note is open.
        ctx.effect(() => {
          const onPointerDown = (event) => {
            armedPress = false
            if (event.button !== 0) return
            if (uiState.open === undefined) return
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

        ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab.title', () => ctx.slots.register({
          name: 'sidebar.right.pane.tab.title',
          key: LIST_ID,
          locale: NS,
        }, NotesTabTitle)), 'dsh-notes: list tab title')

        ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab.title', () => ctx.slots.register({
          name: 'sidebar.right.pane.tab.title',
          key: NOTE_ID,
          locale: NS,
        }, NoteTabTitle)), 'dsh-notes: note tab title')
      },
    }
  },
})
