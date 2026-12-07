/**
 * Host half of the notes bundle.
 *
 * The notes themselves live in the browser's localStorage, so this half renders
 * nothing. It exists for the one operation the page cannot do itself: writing
 * the notes into a Git repository. The page calls the `notes/git` endpoint on
 * the shared `/api` channel; this module validates the request, mirrors the
 * note tree into files under the repository, and runs pull / add / commit /
 * push with `git` as a child process.
 *
 * The endpoint is reachable only through `ctx.connection`, which admits owner
 * browsers only, so the browser session that wrote the notes is the caller.
 */
import { execFile } from 'node:child_process'
import { access, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

/**
 * The plugin's own RPC channel. The shared `/api` channel accepts exactly one
 * interceptor and the API gateway owns it, so this plugin serves its endpoint
 * from a channel of its own.
 */
const CHANNEL = '/notes-git'

/** The endpoint name inside that channel. */
const ENDPOINT = 'git'

/** Written beside the notes so files this plugin stopped producing are removed. */
const MANIFEST = '.dsh-notes-manifest.json'

/** A field that cannot become a file or folder name. */
const UNSAFE = /[\\/:*?"<>|\u0000-\u001f]/g

const GIT_TIMEOUT_MS = 120000

/**
 * Run one git command and settle with its outcome instead of throwing.
 * @param args - arguments after the executable.
 * @param cwd - working directory, or undefined for the process default.
 * @returns exit code, stdout, and stderr; a missing git is reported as code 127.
 */
function git(args, cwd) {
  return new Promise((resolve) => {
    execFile('git', args, {
      cwd,
      timeout: GIT_TIMEOUT_MS,
      windowsHide: true,
      maxBuffer: 16 * 1024 * 1024,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: 'echo' },
    }, (error, stdout, stderr) => {
      const code = error === null || error === undefined
        ? 0
        : typeof error.code === 'number'
          ? error.code
          : error.code === 'ENOENT'
            ? 127
            : 1
      resolve({
        code,
        stdout: String(stdout ?? '').trim(),
        stderr: String(stderr ?? '').trim(),
        missing: error?.code === 'ENOENT',
      })
    })
  })
}

/** The last meaningful line of a git failure, for the button's message. */
function reason(result) {
  const text = result.stderr !== '' ? result.stderr : result.stdout
  const lines = text.split('\n').filter((line) => line.trim() !== '')
  return lines.length === 0 ? `git exited with ${result.code}` : lines[lines.length - 1].trim()
}

function failure(message, code = 'notes/git-failed') {
  return { ok: false, error: { code, message, details: {} } }
}

/**
 * One path segment that is safe on every platform, without collapsing to nothing.
 * @param raw - user text: a folder name or a note title.
 * @param fallback - used when the text has no usable characters left.
 * @returns a segment of at most 60 characters.
 */
function segment(raw, fallback) {
  const cleaned = String(raw ?? '')
    .replace(UNSAFE, '-')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[.\s]+|[.\s]+$/g, '')
    .slice(0, 60)
    .trim()
  return cleaned === '' ? fallback : cleaned
}

/** A repository URL, as opposed to a local path. */
function isRemote(repo) {
  return /^(https?:\/\/|ssh:\/\/|git:\/\/|git@|github:|gitlab:)/i.test(repo)
}

/** Where a cloned repository is kept: beside the DSH home, not in the Workspace. */
function cloneRoot() {
  const home = process.env.DSH_HOME !== undefined && process.env.DSH_HOME !== ''
    ? process.env.DSH_HOME
    : path.join(os.homedir(), '.dsh')
  return path.join(home, 'notes-git')
}

function slugOf(repo) {
  return segment(repo.replace(/\.git$/i, '').split(/[/:]/).filter(Boolean).pop() ?? 'notes', 'notes')
}

async function exists(target) {
  try {
    await access(target)
    return true
  } catch {
    return false
  }
}

/**
 * Resolve the configured repository to a work tree, cloning a URL when needed.
 * @param repo - local path or clone URL.
 * @returns the work tree root, or a failure result.
 */
async function resolveRepo(repo) {
  if (typeof repo !== 'string' || repo.trim() === '') {
    return failure('No repository is configured.', 'notes/git-unconfigured')
  }
  const value = repo.trim()
  let root
  if (isRemote(value)) {
    root = path.join(cloneRoot(), slugOf(value))
    if (!(await exists(path.join(root, '.git')))) {
      await mkdir(cloneRoot(), { recursive: true })
      const clone = await git(['clone', value, root])
      if (clone.code !== 0) {
        if (clone.missing) return failure('The git executable was not found on PATH.', 'notes/git-missing')
        return failure(`git clone failed: ${reason(clone)}`, 'notes/git-clone')
      }
    }
  } else {
    root = path.resolve(value)
    if (!(await exists(root))) return failure(`The repository path does not exist: ${root}`, 'notes/git-missing-repo')
    const inside = await git(['rev-parse', '--is-inside-work-tree'], root)
    if (inside.code !== 0 || inside.stdout !== 'true') {
      if (inside.missing) return failure('The git executable was not found on PATH.', 'notes/git-missing')
      return failure(`Not a Git work tree: ${root}`, 'notes/git-not-repo')
    }
  }
  const top = await git(['rev-parse', '--show-toplevel'], root)
  return { ok: true, value: top.code === 0 && top.stdout !== '' ? top.stdout : root }
}

/** Current branch, or an empty string on a detached HEAD. */
async function currentBranch(root) {
  const branch = await git(['rev-parse', '--abbrev-ref', 'HEAD'], root)
  const name = branch.code === 0 ? branch.stdout : ''
  return name === 'HEAD' ? '' : name
}

/**
 * Read the manifest of files this plugin wrote last time.
 * @param base - absolute directory holding the notes.
 * @returns the recorded relative paths, or an empty list.
 */
async function readManifest(base) {
  try {
    const parsed = JSON.parse(await readFile(path.join(base, MANIFEST), 'utf8'))
    return Array.isArray(parsed?.files) ? parsed.files.filter((item) => typeof item === 'string') : []
  } catch {
    return []
  }
}

/**
 * Write the note files under one directory and remove the ones that disappeared.
 * @param base - absolute notes directory inside the work tree.
 * @param files - relative paths and their Markdown bodies.
 * @returns the relative paths written, or a failure for an escaping path.
 */
async function writeNotes(base, files) {
  const written = []
  const prefix = path.resolve(base) + path.sep
  for (const file of files) {
    if (file === null || typeof file !== 'object') continue
    const relative = String(file.path ?? '').replace(/\\/g, '/')
    if (relative === '' || relative.includes('\u0000')) continue
    const parts = relative.split('/').filter((part) => part !== '' && part !== '.')
    // A caller that climbs out of the notes directory is refused, not repaired.
    if (parts.some((part) => part === '..') || parts.length === 0) {
      return failure(`A note path escapes the notes directory: ${relative}`, 'notes/git-path')
    }
    const target = path.resolve(base, ...parts)
    if (!target.startsWith(prefix)) return failure(`A note path escapes the notes directory: ${relative}`, 'notes/git-path')
    await mkdir(path.dirname(target), { recursive: true })
    await writeFile(target, `${String(file.body ?? '').replace(/\r\n?/g, '\n')}\n`, 'utf8')
    written.push(parts.join('/'))
  }
  const keep = new Set(written)
  for (const previous of await readManifest(base)) {
    if (keep.has(previous)) continue
    const stale = path.resolve(base, ...previous.split('/'))
    if (stale.startsWith(prefix)) await rm(stale, { force: true })
  }
  // Remove directories that the deleted files left empty, deepest first.
  const directories = new Set(written.map((item) => path.dirname(path.join(base, item))))
  for (const directory of [...directories].sort((a, b) => b.length - a.length)) {
    let cursor = directory
    while (cursor.startsWith(prefix) && cursor !== path.resolve(base)) {
      try {
        const entries = await readdir(cursor)
        if (entries.length > 0) break
        await rm(cursor, { recursive: true, force: true })
      } catch {
        break
      }
      cursor = path.dirname(cursor)
    }
  }
  await writeFile(path.join(base, MANIFEST), `${JSON.stringify({ version: 1, files: written }, null, 2)}\n`, 'utf8')
  return { ok: true, value: written }
}

/**
 * Keep this plugin's bookkeeping file out of the repository's history without
 * editing a tracked .gitignore: the pattern goes into the local exclude file.
 * @param root - work tree root.
 */
async function excludeManifest(root) {
  const resolved = await git(['rev-parse', '--git-path', 'info/exclude'], root)
  if (resolved.code !== 0 || resolved.stdout === '') return
  const target = path.resolve(root, resolved.stdout)
  try {
    const current = await readFile(target, 'utf8')
    if (current.split('\n').some((line) => line.trim() === MANIFEST)) return
    await mkdir(path.dirname(target), { recursive: true })
    await writeFile(target, `${current}${current === '' || current.endsWith('\n') ? '' : '\n'}${MANIFEST}\n`, 'utf8')
  } catch {
    // A repository that refuses the edit still works; the file is just tracked.
  }
}

/** Pull when the branch has an upstream; a repository without one is left alone. */
async function pull(root, branch) {
  const upstream = await git(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'], root)
  if (upstream.code !== 0) {
    return { ok: true, value: 'skipped: no upstream' }
  }
  const result = await git(branch === '' ? ['pull', '--ff-only'] : ['pull', '--ff-only', 'origin', branch], root)
  if (result.code !== 0) return failure(`git pull failed: ${reason(result)}`, 'notes/git-pull')
  return { ok: true, value: result.stdout === '' ? 'up to date' : result.stdout.split('\n')[0] }
}

/** Commit with the repository's identity, falling back to one for this plugin. */
async function commit(root, relative, message) {
  const added = await git(['add', '-A', '--', relative], root)
  if (added.code !== 0) return failure(`git add failed: ${reason(added)}`, 'notes/git-add')
  const staged = await git(['diff', '--cached', '--name-only', '--', relative], root)
  if (staged.code === 0 && staged.stdout === '') {
    return { ok: true, value: { committed: false, sha: '' } }
  }
  const identity = []
  const email = await git(['config', 'user.email'], root)
  if (email.code !== 0 || email.stdout === '') {
    identity.push('-c', 'user.name=DSH Notes', '-c', 'user.email=dsh-notes@localhost')
  }
  const result = await git([...identity, 'commit', '-m', message], root)
  if (result.code !== 0) return failure(`git commit failed: ${reason(result)}`, 'notes/git-commit')
  const sha = await git(['rev-parse', '--short', 'HEAD'], root)
  return { ok: true, value: { committed: true, sha: sha.code === 0 ? sha.stdout : '' } }
}

/** Push, setting the upstream on the first push of a branch. */
async function push(root, branch) {
  const upstream = await git(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'], root)
  const result = upstream.code === 0
    ? await git(['push'], root)
    : branch === ''
      ? await git(['push'], root)
      : await git(['push', '-u', 'origin', branch], root)
  if (result.code !== 0) return failure(`git push failed: ${reason(result)}`, 'notes/git-push')
  return { ok: true, value: result.stdout === '' ? 'pushed' : result.stdout.split('\n')[0] }
}

/**
 * Report whether the configured repository is usable, without writing anything.
 * @param repo - configured path or URL.
 * @returns the work tree, its branch, and whether it has an upstream.
 */
async function check(repo) {
  const resolved = await resolveRepo(repo)
  if (resolved.ok !== true) return resolved
  const root = resolved.value
  const branch = await currentBranch(root)
  const upstream = await git(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'], root)
  return {
    ok: true,
    value: {
      root,
      branch,
      remote: upstream.code === 0 ? upstream.stdout : '',
      cloned: isRemote(String(repo ?? '').trim()),
    },
  }
}

/**
 * Mirror the notes into the repository, then pull, commit, and push.
 * @param payload - repository settings plus the files to write.
 * @returns the per-step outcome, or the first failure.
 */
async function sync(payload) {
  const resolved = await resolveRepo(payload.repo)
  if (resolved.ok !== true) return resolved
  const root = resolved.value
  const requested = typeof payload.branch === 'string' ? payload.branch.trim() : ''
  const branch = requested === '' ? await currentBranch(root) : requested
  const directory = segment(payload.dir ?? 'notes', 'notes')
  const base = path.resolve(root, directory)
  if (!(base + path.sep).startsWith(path.resolve(root) + path.sep)) {
    return failure('The notes directory must stay inside the repository.', 'notes/git-path')
  }

  const steps = []
  if (requested !== '' && requested !== (await currentBranch(root))) {
    const switched = await git(['checkout', requested], root)
    if (switched.code !== 0) {
      const created = await git(['checkout', '-b', requested], root)
      if (created.code !== 0) return failure(`git checkout ${requested} failed: ${reason(created)}`, 'notes/git-branch')
    }
    steps.push(`branch ${requested}`)
  }

  await mkdir(base, { recursive: true })
  await excludeManifest(root)
  const pulled = await pull(root, branch)
  if (pulled.ok !== true) return pulled
  steps.push(`pull: ${pulled.value}`)

  const written = await writeNotes(base, Array.isArray(payload.files) ? payload.files : [])
  if (written.ok !== true) return written
  steps.push(`wrote ${written.value.length} file${written.value.length === 1 ? '' : 's'}`)

  const stamped = typeof payload.message === 'string' && payload.message.trim() !== ''
    ? payload.message.trim()
    : `notes: sync ${new Date().toISOString().slice(0, 16).replace('T', ' ')}`
  const committed = await commit(root, directory, stamped)
  if (committed.ok !== true) return committed
  steps.push(committed.value.committed ? `commit ${committed.value.sha}` : 'commit: nothing to commit')

  const pushed = await push(root, branch)
  if (pushed.ok !== true) return pushed
  steps.push(`push: ${pushed.value}`)

  return {
    ok: true,
    value: {
      root,
      branch,
      directory,
      files: written.value.length,
      committed: committed.value.committed,
      sha: committed.value.sha,
      steps,
    },
  }
}

/** Dispatch one request from the page. */
async function dispatch(payload) {
  if (payload === null || typeof payload !== 'object') {
    return failure('The request had no payload.', 'notes/git-bad-request')
  }
  if (payload.action === 'check') return check(payload.repo)
  if (payload.action === 'sync') return sync(payload)
  return failure(`Unknown action: ${String(payload.action)}`, 'notes/git-bad-request')
}

export function apply(ctx) {
  // The service arrives with the browser transport; until then the page simply
  // reports that Git is unavailable.
  if (typeof ctx.inject !== 'function') return
  ctx.inject(['connection'], (sub) => {
    const dispose = sub.connection.rpc.handle(
      CHANNEL,
      async (endpoint, payload) => {
        if (endpoint !== ENDPOINT) {
          return failure(`Unknown endpoint: ${String(endpoint)}`, 'notes/git-bad-request')
        }
        try {
          return await dispatch(payload)
        } catch (error) {
          return failure(error instanceof Error ? error.message : String(error), 'notes/git-internal')
        }
      },
    )
    sub.effect(function* registerGitEndpoint() {
      yield () => {
        void Promise.resolve(dispose()).catch((error) => {
          console.warn('[dsh-notes] releasing the git channel failed:', error)
        })
      }
    })
  })
}
