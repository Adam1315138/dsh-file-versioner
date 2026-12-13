/**
 * dsh-file-versioner — automatic version management for generated documents.
 *
 * Rules
 * - A completed agent turn that changes a tracked document creates the next
 *   major version beside it: `报告.docx` -> `报告_v1.0.docx`, `报告_v2.0.docx`, ...
 * - A tracked file edited outside the agent (editor save, sync, other tool)
 *   becomes the next minor version: `报告_v2.0.docx` edited -> `报告_v2.1.docx`.
 * - Content is compared by SHA-256, so re-saving identical bytes creates nothing.
 * - Every snapshot is also stored content-addressed under `.dsh-versioner/objects`
 *   so an in-place edited version file stays recoverable.
 */

import { promises as fsp } from 'node:fs'
import { createReadStream, existsSync } from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'

export const inject = ['tools']

const STATE_DIR = '.dsh-versioner'
const SKIP_DIRS = new Set(['node_modules', '.git', STATE_DIR, '$RECYCLE.BIN', 'System Volume Information'])
/** This package's own directory: never version the versioner itself. */
const SELF_DIR = path.dirname(fileURLToPath(import.meta.url))

const DEFAULT_EXTENSIONS = [
  'docx', 'doc', 'xlsx', 'xls', 'pptx', 'ppt', 'pdf', 'csv', 'md', 'txt', 'rtf',
  'html', 'htm', 'png', 'jpg', 'jpeg', 'svg',
]

const DEFAULTS = {
  enabled: true,
  extensions: DEFAULT_EXTENSIONS,
  includeDefaultDirectory: true,
  extraDirs: [],
  maxDepth: 3,
  scanIntervalMs: 5000,
  settleMs: 5000,
  versionSeparator: '_',
  backupObjects: true,
  versionTag: '', // '' = auto: follow an existing `_V`/`_v` style, otherwise `v`
  ignoreDirs: [],
}

/** Parse a document file name into its version lineage. */
function parseVersion(rel) {
  const dirRel = path.posix.dirname(rel)
  const ext = path.posix.extname(rel)
  const stem = path.posix.basename(rel, ext)
  const match = /^(.*?)[ _-]?[vV](\d+)[._](\d+)$/.exec(stem)
  if (match && match[1]) {
    return { isVersion: true, base: match[1], major: Number(match[2]), minor: Number(match[3]), dirRel, ext }
  }
  return { isVersion: false, base: stem, dirRel, ext }
}

function toRel(root, abs) {
  return path.relative(root, abs).split(path.sep).join('/')
}

/** True when `child` is `parent` or a descendant of it. */
function isInside(parent, child) {
  const rel = path.relative(parent, child)
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

function docKeyOf(parsed) {
  return (parsed.dirRel === '.' || parsed.dirRel === '' ? '' : parsed.dirRel + '/') + parsed.base
}

function maxMajor(doc) {
  let major = 0
  for (const v of doc.versions) if (v.major > major) major = v.major
  return major
}

function maxMinor(doc, major) {
  let minor = -1
  for (const v of doc.versions) if (v.major === major && v.minor > minor) minor = v.minor
  return minor
}

function latestVersion(doc) {
  let best
  for (const v of doc.versions) {
    if (!best || v.major > best.major || (v.major === best.major && v.minor > best.minor)) best = v
  }
  return best
}

async function sha256File(abs) {
  const hash = crypto.createHash('sha256')
  for await (const chunk of createReadStream(abs)) hash.update(chunk)
  return hash.digest('hex')
}

async function safeStat(abs) {
  try {
    return await fsp.stat(abs)
  } catch {
    return undefined
  }
}

function formatBytes(bytes) {
  if (!bytes && bytes !== 0) return ''
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

function formatTime(ms) {
  try {
    return new Date(ms).toLocaleString('zh-CN', { hour12: false })
  } catch {
    return String(ms)
  }
}

export function apply(ctx, config) {
  const opts = { ...DEFAULTS, ...(config || {}) }
  if (opts.enabled === false) return

  const extensions = new Set(
    (Array.isArray(opts.extensions) && opts.extensions.length ? opts.extensions : DEFAULT_EXTENSIONS)
      .map((ext) => String(ext).toLowerCase().replace(/^\./, '')),
  )
  const maxDepth = Math.max(0, Number(opts.maxDepth ?? DEFAULTS.maxDepth))
  const scanIntervalMs = Math.max(1000, Number(opts.scanIntervalMs ?? DEFAULTS.scanIntervalMs))
  const settleMs = Math.max(0, Number(opts.settleMs ?? DEFAULTS.settleMs))
  const ignoreDirs = new Set(
    (Array.isArray(opts.ignoreDirs) ? opts.ignoreDirs : [])
      .map((entry) => String(entry).replace(/[\\/]+$/, ''))
      .filter(Boolean),
  )

  /** @type {Map<string, DirState>} */
  const dirs = new Map()
  /** Sessions whose turn is running. */
  const busySessions = new Set()
  /** sessionId -> working directory. */
  const sessionDirs = new Map()

  // ---------------------------------------------------------------- dir state

  function ensureDir(dir) {
    if (!dir || typeof dir !== 'string') return undefined
    const abs = path.resolve(dir)
    const existing = dirs.get(abs)
    if (existing) return existing
    // Reuse a watched root that already contains this directory so nested
    // folders share one state namespace and one version lineage.
    for (const candidate of dirs.values()) {
      if (isInside(candidate.dir, abs)) return candidate
    }
    // A state file further up proves an earlier instance already tracks that
    // root; attach to it instead of starting a second lineage below it.
    const ancestor = findStateAncestor(abs)
    if (ancestor) {
      const ds = {
        dir: ancestor,
        state: null,
        loaded: null,
        queue: Promise.resolve(),
        pending: new Map(),
        lastError: 0,
      }
      ds.loaded = loadState(ds)
      dirs.set(ancestor, ds)
      return ds
    }
    const ds = {
      dir: abs,
      state: null,
      loaded: null,
      queue: Promise.resolve(),
      pending: new Map(),
      lastError: 0,
    }
    ds.loaded = loadState(ds)
    dirs.set(abs, ds)
    return ds
  }

  function findStateAncestor(abs) {
    let current = abs
    for (;;) {
      if (existsSync(path.join(current, STATE_DIR, 'state.json'))) return current
      const parent = path.dirname(current)
      if (parent === current) return undefined
      current = parent
    }
  }

  async function loadState(ds) {
    const file = path.join(ds.dir, STATE_DIR, 'state.json')
    try {
      const parsed = JSON.parse(await fsp.readFile(file, 'utf8'))
      if (parsed && parsed.format === 1 && parsed.docs && parsed.observed) {
        ds.state = parsed
        return parsed
      }
    } catch {
      /* first run */
    }
    ds.state = { format: 1, docs: {}, observed: {}, seeded: false }
    return ds.state
  }

  async function saveState(ds) {
    const dir = path.join(ds.dir, STATE_DIR)
    await fsp.mkdir(dir, { recursive: true })
    const file = path.join(dir, 'state.json')
    const tmp = `${file}.${process.pid}.tmp`
    await fsp.writeFile(tmp, JSON.stringify(ds.state, null, 2), 'utf8')
    await fsp.rename(tmp, file)
  }

  function enqueue(ds, task) {
    ds.queue = ds.queue.then(task, task).catch((error) => {
      const now = Date.now()
      if (now - ds.lastError > 60000) {
        ds.lastError = now
        try {
          ctx.logger?.('file-versioner')?.warn?.(`扫描 ${ds.dir} 失败: ${error?.message ?? error}`)
        } catch {
          /* logging must never break versioning */
        }
      }
    })
    return ds.queue
  }

  // ------------------------------------------------------------- file listing

  async function listDocuments(root, depth = 0) {
    const out = []
    let entries
    try {
      entries = await fsp.readdir(root, { withFileTypes: true })
    } catch {
      return out
    }
    for (const entry of entries) {
      const name = entry.name
      if (entry.isDirectory()) {
        if (depth >= maxDepth) continue
        if (SKIP_DIRS.has(name) || name.startsWith('.')) continue
        if (isIgnoredDirectory(path.join(root, name), name)) continue
        out.push(...(await listDocuments(path.join(root, name), depth + 1)))
      } else if (entry.isFile()) {
        if (name.startsWith('~$') || name.startsWith('.')) continue
        if (name.endsWith('.tmp') || name.endsWith('.lock')) continue
        const ext = path.extname(name).slice(1).toLowerCase()
        if (!extensions.has(ext)) continue
        out.push(path.join(root, name))
      }
    }
    return out
  }

  function isIgnoredDirectory(abs, name) {
    if (ignoreDirs.has(name)) return true
    const rel = path.relative(SELF_DIR, abs)
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
  }

  function ensureDoc(state, parsed) {
    const key = docKeyOf(parsed)
    let doc = state.docs[key]
    if (!doc) {
      doc = { base: parsed.base, dirRel: parsed.dirRel, versions: [] }
      state.docs[key] = doc
    }
    return doc
  }

  function observe(state, rel, hash, stat) {
    state.observed[rel] = {
      hash,
      mtimeMs: stat?.mtimeMs ?? Date.now(),
      size: stat?.size ?? 0,
    }
  }

  /** True when a running agent session owns `abs` or one of its ancestors. */
  function isPathBusy(abs) {
    for (const id of busySessions) {
      const dir = sessionDirs.get(id)
      if (dir && isInside(dir, abs)) return true
    }
    return false
  }

  // --------------------------------------------------------------- versioning

  async function createVersion(ds, state, input) {
    const { abs, rel, hash, kind, parsed } = input
    const doc = ensureDoc(state, parsed)
    const ext = parsed.ext
    const dirAbs = path.join(ds.dir, parsed.dirRel === '.' ? '' : parsed.dirRel)
    const tag = opts.versionTag || detectTag(doc)

    let major
    let minor
    if (kind === 'agent') {
      major = maxMajor(doc) + 1
      minor = 0
    } else if (parsed.isVersion) {
      major = parsed.major
      minor = maxMinor(doc, major) + 1
    } else if (doc.versions.length) {
      const latest = latestVersion(doc)
      major = latest.major
      minor = latest.minor + 1
    } else {
      major = 1
      minor = 0
    }

    let target
    let name
    for (let guard = 0; guard < 1000; guard += 1) {
      name = `${parsed.base}${opts.versionSeparator}${tag}${major}.${minor}${ext}`
      target = path.join(dirAbs, name)
      if (!existsSync(target)) break
      if ((await sha256File(target).catch(() => '')) === hash) {
        // Identical bytes already stored under this name: record, do not duplicate.
        if (!doc.versions.some((v) => v.name === name)) {
          doc.versions.push({ name, major, minor, hash, source: kind, at: Date.now() })
        }
        observe(state, toRel(ds.dir, abs), hash, await safeStat(abs))
        return { name, created: false }
      }
      minor += 1
    }

    if (!target || existsSync(target)) return undefined

    await fsp.copyFile(abs, target)
    if (opts.backupObjects !== false) {
      try {
        const objects = path.join(ds.dir, STATE_DIR, 'objects')
        await fsp.mkdir(objects, { recursive: true })
        const object = path.join(objects, `${hash.slice(0, 16)}${ext.toLowerCase()}`)
        if (!existsSync(object)) await fsp.copyFile(abs, object)
      } catch {
        /* the backup is best effort */
      }
    }

    const stat = await safeStat(target)
    doc.versions.push({ name, major, minor, hash, source: kind, at: Date.now() })
    observe(state, toRel(ds.dir, target), hash, stat)
    observe(state, toRel(ds.dir, abs), hash, await safeStat(abs))
    return { name, created: true, major, minor }
  }

  function detectTag(doc) {
    for (const v of doc.versions) {
      if (/[ _-]V\d/.test(v.name)) return 'V'
    }
    return 'v'
  }

  // --------------------------------------------------------------- scan logic

  async function seed(ds, state) {
    const files = await listDocuments(ds.dir)
    for (const abs of files) {
      const rel = toRel(ds.dir, abs)
      const stat = await safeStat(abs)
      if (!stat) continue
      const hash = await sha256File(abs).catch(() => undefined)
      if (!hash) continue
      const parsed = parseVersion(rel)
      if (parsed.isVersion) {
        const doc = ensureDoc(state, parsed)
        const name = path.posix.basename(rel)
        if (!doc.versions.some((v) => v.name === name)) {
          doc.versions.push({ name, major: parsed.major, minor: parsed.minor, hash, source: 'existing', at: stat.mtimeMs })
        }
      }
      observe(state, rel, hash, stat)
    }
    state.seeded = true
    await saveState(ds)
  }

  async function processFile(ds, state, abs, rel) {
    const stat = await safeStat(abs)
    if (!stat) return false
    const known = state.observed[rel]
    if (known && known.mtimeMs === stat.mtimeMs && known.size === stat.size) return false

    const hash = await sha256File(abs).catch(() => undefined)
    if (!hash) return false
    if (known && known.hash === hash) {
      observe(state, rel, hash, stat)
      return true
    }

    const parsed = parseVersion(rel)
    const busy = isPathBusy(abs)

    if (parsed.isVersion) {
      if (!known) {
        observe(state, rel, hash, stat)
        return true
      }
      if (!busy) {
        ds.pending.delete(rel)
        const created = await createVersion(ds, state, { abs, rel, hash, kind: 'human', parsed })
        if (created) return true
      }
      observe(state, rel, hash, stat)
      return true
    }

    if (busy) {
      // Agent is mid-turn: leave it unobserved so the turn end snapshots it.
      return false
    }

    const pending = ds.pending.get(rel)
    if (pending && pending.hash === hash && Date.now() - pending.since >= settleMs) {
      ds.pending.delete(rel)
      const created = await createVersion(ds, state, { abs, rel, hash, kind: 'human', parsed })
      if (created) return true
      observe(state, rel, hash, stat)
      return true
    }
    if (!pending || pending.hash !== hash) ds.pending.set(rel, { hash, since: Date.now() })
    return false
  }

  async function scanDir(ds, mode = 'poll') {
    const state = ds.state || (await ds.loaded)
    if (!state) return
    if (!state.seeded) {
      await seed(ds, state)
      return
    }

    const files = await listDocuments(ds.dir)
    const flush = mode === 'flush'
    let mutated = false

    for (const abs of files) {
      const rel = toRel(ds.dir, abs)
      try {
        if (flush) {
          const parsed = parseVersion(rel)
          if (parsed.isVersion) {
            // Version files are not agent output; only refresh the observation.
            const stat = await safeStat(abs)
            if (stat) {
              const hash = await sha256File(abs).catch(() => undefined)
              if (hash) {
                const known = state.observed[rel]
                if (!known || known.hash !== hash) observe(state, rel, hash, stat)
              }
            }
            continue
          }
          const stat = await safeStat(abs)
          if (!stat) continue
          const known = state.observed[rel]
          if (known && known.mtimeMs === stat.mtimeMs && known.size === stat.size) continue
          const hash = await sha256File(abs).catch(() => undefined)
          if (!hash) continue
          if (known && known.hash === hash) {
            observe(state, rel, hash, stat)
            mutated = true
            continue
          }
          const created = await createVersion(ds, state, {
            abs, rel, hash, kind: 'agent', parsed: parseVersion(rel),
          })
          if (created) mutated = true
          else observe(state, rel, hash, stat)
        } else if (await processFile(ds, state, abs, rel)) {
          mutated = true
        }
      } catch {
        /* a file may be locked by an editor; retry on the next scan */
      }
    }

    if (!flush) prunePending(ds, files)
    if (mutated) await saveState(ds)
  }

  function prunePending(ds, files) {
    const live = new Set(files.map((abs) => toRel(ds.dir, abs)))
    for (const rel of ds.pending.keys()) if (!live.has(rel)) ds.pending.delete(rel)
  }

  async function flushDir(ds) {
    await enqueue(ds, () => scanDir(ds, 'flush'))
  }

  // ------------------------------------------------------------------- events

  function resolveDirOfSession(session) {
    if (!session) return undefined
    try {
      const wd = ctx.get('workingDirectory')
      if (wd) {
        const dir = wd.get(session)
        if (dir) return dir
      }
    } catch {
      /* fall through to the recorded directory */
    }
    return session.header?.cwd
  }

  ctx.on('session/created', (session) => {
    const dir = resolveDirOfSession(session)
    if (dir) {
      ensureDir(dir)
      sessionDirs.set(session.id, path.resolve(dir))
    }
  })

  ctx.on('session/event', (session, event) => {
    if (!session || !event) return
    const dir = resolveDirOfSession(session)
    if (dir) {
      const abs = path.resolve(dir)
      sessionDirs.set(session.id, abs)
      ensureDir(abs)
    }
    if (event.type === 'turn/start') {
      busySessions.add(session.id)
    } else if (event.type === 'turn/end') {
      busySessions.delete(session.id)
      const abs = sessionDirs.get(session.id)
      const ds = abs ? ensureDir(abs) : undefined
      if (ds && event.data?.reason?.kind !== 'error') void flushDir(ds)
    }
  })

  ctx.on('session/disposed', (session) => {
    if (!session) return
    busySessions.delete(session.id)
    sessionDirs.delete(session.id)
  })

  // -------------------------------------------------------------- background

  ctx.effect(() => {
    const timer = setInterval(() => {
      for (const ds of dirs.values()) void enqueue(ds, () => scanDir(ds, 'poll'))
    }, scanIntervalMs)
    return () => clearInterval(timer)
  })

  // Watch the deployment default right away, plus any configured extra folders.
  if (opts.includeDefaultDirectory !== false) {
    try {
      const wd = ctx.get('workingDirectory')
      if (wd?.defaultDirectory) ensureDir(wd.defaultDirectory)
    } catch {
      /* optional service */
    }
  }
  // Sessions already open when the plugin activates do not announce themselves
  // again; adopt their directories so those workspaces keep being tracked.
  try {
    const agents = ctx.get('agents')
    for (const agent of agents?.list?.() ?? []) {
      const dir = resolveDirOfSession(agent?.session)
      if (dir) {
        ensureDir(dir)
        if (agent?.id) sessionDirs.set(agent.id, path.resolve(dir))
      }
    }
  } catch {
    /* optional service */
  }
  for (const extra of Array.isArray(opts.extraDirs) ? opts.extraDirs : []) ensureDir(extra)

  // -------------------------------------------------------------------- tools

  function dirForExec(exec) {
    try {
      const session = exec?.agent?.session
      const dir = resolveDirOfSession(session)
      if (dir) return path.resolve(dir)
    } catch {
      /* optional */
    }
    const mapped = exec?.agent?.id ? sessionDirs.get(exec.agent.id) : undefined
    if (mapped) return mapped
    try {
      const wd = ctx.get('workingDirectory')
      if (wd?.defaultDirectory) return path.resolve(wd.defaultDirectory)
    } catch {
      /* optional */
    }
    return process.cwd()
  }

  async function refreshDir(dir) {
    const target = path.resolve(dir)
    const ds = ensureDir(target)
    if (!ds) return undefined
    await enqueue(ds, () => scanDir(ds, 'poll'))
    return { ds, target }
  }

  function describeDoc(doc) {
    const latest = latestVersion(doc)
    return latest ? `v${latest.major}.${latest.minor}` : '无版本'
  }

  const tool = {
    name: 'file_versions',
    description:
      'Inspect or trigger automatic document versioning. Tracked documents are versioned automatically: each completed agent turn that changes a document creates the next major version (name_v1.0, name_v2.0, ...), and a version file edited outside the agent, for example in Word, becomes the next minor version (name_v1.1, name_v2.1, ...). Write deliverables to their plain file name and never add version suffixes yourself; the plugin creates the versioned copy. Use action "list" for tracked documents and their latest version, "history" for one document\'s versions, and "snapshot" to capture a version immediately.',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['list', 'history', 'snapshot'],
          description: 'list tracked documents; history one document; snapshot capture now.',
        },
        file: {
          type: 'string',
          description: 'Document file name or relative path, required for history and snapshot.',
        },
        dir: {
          type: 'string',
          description: 'Directory to inspect. Defaults to the session working directory.',
        },
        source: {
          type: 'string',
          enum: ['agent', 'human'],
          description: 'snapshot only: agent (major version, default) or human (minor version).',
        },
      },
      required: ['action'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          text: { type: 'string' },
        },
        required: ['ok', 'text'],
        additionalProperties: false,
      },
      render: (_args, value) => [{ type: 'text', text: String(value?.text ?? '') }],
    },
    async execute(args, exec) {
      const action = args?.action ?? 'list'
      if (action === 'list') return listAction(args, exec)
      if (action === 'history') return historyAction(args, exec)
      if (action === 'snapshot') return snapshotAction(args, exec)
      return { ok: false, text: `未知动作：${action}` }
    },
  }

  async function listAction(args, exec) {
    const baseDir = dirForExec(exec)
    const requested = args?.dir ? path.resolve(baseDir, args.dir) : baseDir
    const resolved = await refreshDir(requested)
    if (!resolved) return { ok: false, text: `无法读取目录：${requested}` }
    const { ds, target } = resolved
    const state = ds.state || (await ds.loaded)
    const relRoot = toRel(ds.dir, target)
    const prefix = relRoot === '.' || relRoot === '' ? '' : relRoot + '/'
    const inScope = (key) => prefix === '' || key.startsWith(prefix)
    const docs = Object.entries(state.docs ?? {})
      .filter(([key, doc]) => inScope(key) && doc.versions.length > 0)
      .map(([, doc]) => doc)
    if (!docs.length) {
      return { ok: true, text: `目录：${target}\n暂无受管文档。生成文档后，完成一轮对话即会产生 v1.0。` }
    }
    const lines = [`目录：${target}`, '']
    for (const doc of docs) {
      const latest = latestVersion(doc)
      lines.push(
        `- ${doc.base}${doc.dirRel === '.' ? '' : `（${doc.dirRel}）`} → 最新 ${describeDoc(doc)}` +
          `（${doc.versions.length} 个版本，来源：${sourceLabel(latest?.source)}）`,
      )
    }
    const others = Object.keys(state.docs ?? {}).filter((key) => inScope(key) && !state.docs[key].versions.length)
    if (others.length) lines.push('', `另有 ${others.length} 个受管文件还没有版本记录（例如刚创建的草稿）。`)
    return { ok: true, text: lines.join('\n') }
  }

  function sourceLabel(source) {
    if (source === 'agent') return '代理生成'
    if (source === 'human') return '人工修改'
    if (source === 'existing') return '已有版本'
    return '未知'
  }

  async function historyAction(args, exec) {
    if (!args?.file) return { ok: false, text: '请提供 file（文档文件名或相对路径）。' }
    const baseDir = dirForExec(exec)
    const requested = args?.dir ? path.resolve(baseDir, args.dir) : baseDir
    const resolved = await refreshDir(requested)
    if (!resolved) return { ok: false, text: '无法读取目录。' }
    const { ds, target } = resolved
    const state = ds.state || (await ds.loaded)
    const fileAbs = path.isAbsolute(args.file) ? args.file : path.join(target, args.file)
    const rel = toRel(ds.dir, fileAbs)
    const parsed = parseVersion(rel)
    const doc = state.docs[docKeyOf(parsed)]
    if (!doc || !doc.versions.length) {
      return { ok: false, text: `没有找到受管文档：${args.file}` }
    }
    const versions = [...doc.versions].sort((a, b) =>
      b.major - a.major || b.minor - a.minor)
    const lines = [`文档：${parsed.base}${parsed.ext}`, '']
    for (const version of versions) {
      const abs = path.join(ds.dir, doc.dirRel === '.' ? '' : doc.dirRel, version.name)
      let flag = ''
      const stat = await safeStat(abs)
      if (!stat) flag = '（文件已不存在）'
      else if (stat.size !== 0) {
        const hash = await sha256File(abs).catch(() => '')
        if (hash && hash !== version.hash) flag = '（快照后被就地修改）'
      }
      lines.push(
        `- v${version.major}.${version.minor}  来源：${sourceLabel(version.source)}  ` +
          `${formatTime(version.at)}  ${stat ? formatBytes(stat.size) : ''}${flag}`,
      )
    }
    return { ok: true, text: lines.join('\n') }
  }

  async function snapshotAction(args, exec) {
    if (!args?.file) return { ok: false, text: '请提供 file（要生成版本的文件）。' }
    const baseDir = dirForExec(exec)
    const requested = args?.dir ? path.resolve(baseDir, args.dir) : baseDir
    const resolved = await refreshDir(requested)
    if (!resolved) return { ok: false, text: '无法读取目录。' }
    const { ds, target: scopeDir } = resolved
    const fileAbs = path.isAbsolute(args.file) ? args.file : path.join(scopeDir, args.file)
    const stat = await safeStat(fileAbs)
    if (!stat) return { ok: false, text: `文件不存在：${fileAbs}` }
    const state = ds.state || (await ds.loaded)
    if (!state.seeded) await seed(ds, state)
    const rel = toRel(ds.dir, fileAbs)
    const hash = await sha256File(fileAbs).catch(() => '')
    if (!hash) return { ok: false, text: `无法读取文件：${fileAbs}` }
    const doc = state.docs[docKeyOf(parseVersion(rel))]
    const latest = doc ? latestVersion(doc) : undefined
    if (latest && latest.hash === hash) {
      return {
        ok: true,
        text: `${path.basename(fileAbs)} 的内容与最新版本 v${latest.major}.${latest.minor} 一致，未重复创建。`,
      }
    }
    const kind = args?.source === 'human' ? 'human' : 'agent'
    const created = await createVersion(ds, state, {
      abs: fileAbs, rel, hash, kind, parsed: parseVersion(rel),
    })
    await saveState(ds)
    if (!created) return { ok: false, text: `无法为 ${path.basename(fileAbs)} 生成版本。` }
    if (!created.created) {
      return { ok: true, text: `${path.basename(fileAbs)} 的内容已存在于 ${created.name}，未重复创建。` }
    }
    return {
      ok: true,
      text: `已生成版本：${created.name}（v${created.major}.${created.minor}，${kind === 'agent' ? '代理生成' : '人工修改'}）`,
    }
  }

  const dispose = ctx.tools.register(tool)
  ctx.effect(() => () => dispose())
}
