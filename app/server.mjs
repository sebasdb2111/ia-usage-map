#!/usr/bin/env node
/**
 * IA Usage Map — local server, started by the Orca plugin's worker.
 *
 * Incrementally reads the sessions Claude Code (~/.claude/projects/**.jsonl) and Gemini CLI
 * (~/.gemini/tmp/<project>/chats) keep on this machine, and Orca's usage readings; keeps every
 * model call in memory and serves a page with the live map. It reads no credential and sends
 * nothing anywhere: it listens on 127.0.0.1 only, and answers only requests for its own host
 * names. Notes, marks, thresholds and limit samples are saved in ~/.ia-usage-map/
 * (USAGE_MAP_DATA_DIR).
 *
 * Usage: node server.mjs [--days 7] [--port 4378]
 *
 * The counting rules follow those of the session-report plugin's analyser:
 *  - one API response arrives split across several `assistant` entries with the same
 *    requestId; it is counted once, with the largest output_tokens;
 *  - resumed sessions repeat entries: they are deduplicated by `uuid`;
 *  - subagents live in <project>/<session>/subagents/*.jsonl with a *.meta.json.
 */

import fs from 'fs'
import os from 'os'
import path from 'path'
import http from 'http'
import { fileURLToPath } from 'url'
import { ALL_DAYS, createLimits, normalizeSchedule } from './limits.mjs'
import { createTranscriptCache } from './transcript-cache.mjs'
import { createExtractPool } from './transcript-pool.mjs'
import { extractLine, preview } from './transcript-lines.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const argv = process.argv.slice(2)
const arg = (name, dflt) => {
  const i = argv.indexOf(name)
  return i === -1 || argv[i + 1] === undefined ? dflt : argv[i + 1]
}

const ROOT = process.env.CLAUDE_PROJECTS_DIR || path.join(os.homedir(), '.claude', 'projects')
// Gemini CLI keeps a folder per project here, each with its sessions in chats/
const GEMINI_ROOT = process.env.GEMINI_SESSIONS_DIR || path.join(os.homedir(), '.gemini', 'tmp')
const PORT = parseInt(arg('--port', process.env.PORT || '4378'), 10)
const HOST = '127.0.0.1'
// Name the page is served under. Browsers resolve any *.localhost name to this
// machine without touching /etc/hosts, so it needs no setup.
const HOSTNAME = (process.env.USAGE_MAP_HOSTNAME || 'usage-map.localhost').toLowerCase()
// Version of the plugin this server ships with, so the plugin can replace an
// older server still running after an update.
const APP_VERSION = (() => {
  try {
    return JSON.parse(fs.readFileSync(path.join(HERE, '..', 'orca-plugin.json'), 'utf8')).version || 'dev'
  } catch {
    return 'dev'
  }
})()
const PUBLIC_DIR = path.join(HERE, 'public')
// The app's own data (notes, marks, thresholds, limit samples), kept outside
// the app folder so it survives plugin updates.
const DATA_DIR = process.env.USAGE_MAP_DATA_DIR || path.join(os.homedir(), '.ia-usage-map')
// the folder had another name before the plugin was renamed: keep its notes and history
if (!process.env.USAGE_MAP_DATA_DIR) {
  const before = path.join(os.homedir(), '.orca-usage-map')
  try {
    if (!fs.existsSync(DATA_DIR) && fs.existsSync(before)) fs.renameSync(before, DATA_DIR)
  } catch {
    /* it starts empty */
  }
}
// Orca's own usage readings (its config folder differs per platform)
function orcaReadingsPath() {
  if (process.env.USAGE_MAP_ORCA_READINGS) return process.env.USAGE_MAP_ORCA_READINGS
  const home = os.homedir()
  const base =
    process.platform === 'darwin'
      ? path.join(home, 'Library', 'Application Support', 'orca')
      : process.platform === 'win32'
        ? path.join(process.env.APPDATA || path.join(home, 'AppData', 'Roaming'), 'orca')
        : path.join(process.env.XDG_CONFIG_HOME || path.join(home, '.config'), 'orca')
  return path.join(base, 'orca-usage-readings.json')
}
const STATE_FILE = path.join(DATA_DIR, 'state.json')
// What was already read from each transcript (transcript-cache.mjs). A new version of the plugin
// starts it afresh, as its records may differ.
const CACHE = createTranscriptCache({ dir: path.join(DATA_DIR, 'cache', 'claude'), version: `2:${APP_VERSION}` })
// a transcript unchanged this long is quiet: what was read from it goes to the cache
const QUIET_MS = 5 * 60 * 1000
const LIMITS_FILE = process.env.LIMITS_FILE || path.join(DATA_DIR, 'limits.json')
const POLL_MS = 2000
// Each poll checks only the sessions active lately, and their folders for new files (another
// session in the same project, a new subagent); every session on disk is checked every
// FULL_SCAN_MS. A stat per file of the whole history, every 2 s, kept a tenth of a core busy.
const FULL_SCAN_MS = 30_000
const HOT_MS = 10 * 60 * 1000
let lastFullScan = 0
const IDLE_GAP_MS = 5 * 60 * 1000
const ACTIVE_MS = 5 * 60 * 1000
const BREAK_MIN = 100000
const SLOTS = 6
const HOME_PREFIX = os.homedir().replace(/[/.]/g, '-')

let historyDays = clampDays(parseInt(arg('--days', process.env.HISTORY_DAYS || '7'), 10))

function clampDays(d) {
  return Number.isFinite(d) && d >= 1 ? Math.min(d, 365) : 7
}

// ---------------------------------------------------------------------------
// In-memory state
// ---------------------------------------------------------------------------
let S = null
function resetStore() {
  S = {
    cutoff: Date.now() - historyDays * 86400000,
    files: new Map(), // path -> file state
    calls: new Map(), // request key -> call
    prompts: new Map(), // key -> human message
    sessionPrompts: new Map(), // session -> [prompt key]
    sessions: new Map(), // session -> {project, first, last, files:Set}
    toolUseOwner: new Map(), // tool_use id -> {prompt} | {agent}
    toolUseType: new Map(), // tool_use id -> subagent_type
    agentToolUse: new Map(), // agentId -> tool_use id
    agentMeta: new Map(), // agentId -> {type, description, toolUseId, model}
    agentHint: new Map(), // agentId -> type inferred from the file name
    skillEvents: [], // {ts, project, session, name}
    seenUuids: new Set(),
    loading: true,
    progress: { done: 0, total: 0 },
    slotOf: new Map(), // project -> stable colour index
  }
}
let version = 0
let lastChange = Date.now()

// ---------------------------------------------------------------------------
// File discovery
// ---------------------------------------------------------------------------
function* walk(dir) {
  let ents
  try {
    ents = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const e of ents) {
    const p = path.join(dir, e.name)
    if (e.isDirectory()) {
      if (e.name === 'tool-results') continue
      yield* walk(p)
    } else if (e.isFile() && e.name.endsWith('.jsonl')) yield p
  }
}

function classify(p) {
  const parts = path.relative(ROOT, p).split(path.sep)
  const project = parts[0]
  const subIdx = parts.indexOf('subagents')
  if (subIdx !== -1) {
    const base = path.basename(p, '.jsonl')
    const agentId = base.replace(/^agent-/, '')
    const m = /^agent-a([a-zA-Z_][\w-]*?)-[0-9a-f]{6,}$/.exec(base)
    return { project, session: parts[subIdx - 1], kind: 'subagent', agentId, hint: m ? m[1] : null }
  }
  if (parts.includes('workflows')) {
    const base = path.basename(p, '.jsonl')
    return { project, session: parts[1], kind: 'subagent', agentId: 'wf-' + base, hint: 'workflow' }
  }
  return { project, session: path.basename(p, '.jsonl'), kind: 'main', agentId: null, hint: null }
}

function readMeta(f) {
  if (f.info.kind !== 'subagent' || S.agentMeta.has(f.info.agentId)) return
  try {
    const m = JSON.parse(fs.readFileSync(f.path.replace(/\.jsonl$/, '.meta.json'), 'utf8'))
    if (m && typeof m === 'object') {
      S.agentMeta.set(f.info.agentId, {
        type: typeof m.agentType === 'string' ? m.agentType : null,
        description: typeof m.description === 'string' ? m.description : '',
        toolUseId: typeof m.toolUseId === 'string' ? m.toolUseId : null,
        model: typeof m.model === 'string' ? m.model : null,
      })
    }
  } catch {
    /* no meta yet */
  }
}

// ---------------------------------------------------------------------------
// Incremental reading
// ---------------------------------------------------------------------------
// Small chunks, so the initial load can yield often.
const CHUNK = 2 * 1024 * 1024

function newFileState(p, st) {
  const info = classify(p)
  return {
    path: p,
    info,
    offset: 0,
    size: 0,
    mtime: st.mtimeMs,
    birth: st.birthtimeMs || st.ctimeMs,
    partial: null,
    ts: [],
    skill: null,
    prompt: null,
    // records read since `cacheOffset`, the part of the file its cache entry holds; null once
    // they can't be added to it (then the next start reads the file again)
    pending: [],
    cacheOffset: 0,
  }
}

// Reads what is new in the file. With `deadline`, it stops once that time has
// passed and returns false, so the caller can yield and come back later; it
// returns true once it has reached the end (or the file cannot be read).
function readNew(f, deadline = Infinity) {
  let fd
  try {
    fd = fs.openSync(f.path, 'r')
    const st = fs.fstatSync(fd)
    if (st.size < f.offset) {
      // file rewritten: read it again from the start (deduplication prevents double counting)
      f.offset = 0
      f.partial = null
      f.pending = []
      f.cacheOffset = 0
    }
    while (f.offset < st.size) {
      if (Date.now() >= deadline) return false
      const len = Math.min(CHUNK, st.size - f.offset)
      const buf = Buffer.allocUnsafe(len)
      const n = fs.readSync(fd, buf, 0, len, f.offset)
      if (n <= 0) break
      f.offset += n
      let data = buf.subarray(0, n)
      if (f.partial) {
        data = Buffer.concat([f.partial, data])
        f.partial = null
      }
      const last = data.lastIndexOf(0x0a)
      if (last === -1) {
        f.partial = Buffer.from(data)
        continue
      }
      if (last < data.length - 1) f.partial = Buffer.from(data.subarray(last + 1))
      const text = data.subarray(0, last).toString('utf8')
      for (const line of text.split('\n')) {
        const r = line && extractLine(line, f.info.kind)
        if (!r) continue
        f.pending?.push(r)
        applyRecord(f, r)
      }
    }
    f.size = st.size
    f.mtime = st.mtimeMs
  } catch {
    /* file gone or unreadable: ignore it */
  } finally {
    if (fd !== undefined) fs.closeSync(fd)
  }
  return true
}

// Applies one transcript line, as extractLine() reduced it, to the store. Order matters
// (deduplication, the skill and the prompt a line belongs to), so a file's records are applied
// in the order of its lines, whether they come from the file or from the cache.
function applyRecord(f, r) {
  if (r.u) {
    if (S.seenUuids.has(r.u)) return
    S.seenUuids.add(r.u)
  }
  const ts = r.t ?? NaN
  if (!isNaN(ts)) {
    if (ts < S.cutoff) return
    f.ts.push(ts)
    const s = sessionOf(f)
    if (!s.cwd && r.c !== undefined) s.cwd = r.c
    if (s.first === null || ts < s.first) s.first = ts
    if (s.last === null || ts > s.last) s.last = ts
  }
  const info = f.info
  if (r.y === 'u') {
    if (r.ag) S.agentToolUse.set(r.ag, r.tu)
    if (r.s) return
    if (r.x) {
      if (r.sl) {
        S.skillEvents.push({ ts, project: info.project, session: info.session, name: r.sl })
        f.skill = r.sl
      } else f.skill = null
      if (r.ir) return
    }
    if (r.sc || isNaN(ts)) return
    const pk = r.u || `${info.session}:${r.k}`
    if (!S.prompts.has(pk)) {
      S.prompts.set(pk, { pk, ts, project: info.project, session: info.session, text: r.pv })
      let list = S.sessionPrompts.get(info.session)
      if (!list) S.sessionPrompts.set(info.session, (list = []))
      list.push(pk)
    }
    f.prompt = pk
    return
  }
  if (r.y !== 'a') return
  if (r.tl) {
    for (const c of r.tl) {
      if (c.sk) {
        S.skillEvents.push({ ts, project: info.project, session: info.session, name: c.sk })
        f.skill = c.sk
      }
      if (c.ag) {
        if (c.st) S.toolUseType.set(c.id, c.st)
        if (info.kind === 'main') {
          if (f.prompt) S.toolUseOwner.set(c.id, { prompt: f.prompt })
        } else {
          S.toolUseOwner.set(c.id, { agent: info.agentId })
        }
      }
    }
  }
  if (!r.us || isNaN(ts)) return
  const key = r.rq || `${f.path}:${r.u || ''}`
  const usage = { i: r.us[0], cc: r.us[1], cr: r.us[2], o: r.us[3] }
  const prev = S.calls.get(key)
  if (prev) {
    if (usage.o >= prev.o) Object.assign(prev, usage)
    return
  }
  S.calls.set(key, {
    ts,
    project: info.project,
    session: info.session,
    agentId: info.agentId,
    skill: f.skill,
    prompt: info.kind === 'main' ? f.prompt : null,
    model: r.m,
    ...usage,
  })
}

// What was read from a quiet transcript goes to its cache entry; if that entry can't take it,
// the file stops collecting records and the next start reads it again.
function persist(f) {
  if (!f.pending?.length) return
  const end = f.offset - (f.partial ? f.partial.length : 0)
  if (CACHE.save(f.path, end, f.pending, f.cacheOffset)) {
    f.cacheOffset = end
    f.pending = []
  } else f.pending = null
}

function sessionOf(f) {
  let s = S.sessions.get(f.info.session)
  if (!s) {
    s = { id: f.info.session, project: f.info.project, provider: f.info.provider || 'claude', cwd: null, first: null, last: null, files: new Set() }
    S.sessions.set(f.info.session, s)
  }
  s.files.add(f.path)
  return s
}

// ---------------------------------------------------------------------------
// Gemini CLI sessions
// ---------------------------------------------------------------------------
// One file per session: <GEMINI_ROOT>/<project>/chats/session-*.jsonl, with a line per change (a
// message is written again as it grows, and its last line counts), or an older session-*.json
// holding the whole session. The files are small, so a change re-reads the whole file; calls and
// prompts are keyed by session and message ids, so reading a file again replaces, never adds.
// Project keys start with "gemini." (Claude's start with "-"), which notes accept as they are.
const GEMINI_PREFIX = 'gemini.'
const providerOfProject = project => (project.startsWith(GEMINI_PREFIX) ? 'gemini' : 'claude')

function geminiCandidates() {
  const out = []
  let projects
  try {
    projects = fs.readdirSync(GEMINI_ROOT, { withFileTypes: true })
  } catch {
    return out
  }
  for (const d of projects) {
    if (!d.isDirectory()) continue
    const dir = path.join(GEMINI_ROOT, d.name, 'chats')
    let names
    try {
      names = fs.readdirSync(dir)
    } catch {
      continue
    }
    for (const name of names) {
      if (!/^session-.*\.jsonl?$/.test(name)) continue
      const p = path.join(dir, name)
      try {
        out.push({ p, st: fs.statSync(p), project: GEMINI_PREFIX + d.name })
      } catch {
        /* gone meanwhile */
      }
    }
  }
  return out
}

function geminiMessages(p) {
  const text = fs.readFileSync(p, 'utf8')
  if (p.endsWith('.json')) {
    const o = JSON.parse(text)
    return { sessionId: typeof o.sessionId === 'string' ? o.sessionId : null, messages: Array.isArray(o.messages) ? o.messages : [] }
  }
  let sessionId = null
  const byId = new Map() // first appearance keeps the order; the last line keeps the content
  for (const line of text.split('\n')) {
    if (!line) continue
    let o
    try {
      o = JSON.parse(line)
    } catch {
      continue // a line still being written
    }
    if (!sessionId && typeof o.sessionId === 'string') sessionId = o.sessionId
    if (o.id && o.type) byId.set(o.id, o)
  }
  return { sessionId, messages: [...byId.values()] }
}

// Gemini's counts: `input` includes the cached part, and thinking tokens are paid as output.
function readGemini(c) {
  let parsed
  try {
    parsed = geminiMessages(c.p)
  } catch {
    return false
  }
  const sessionId = parsed.sessionId || path.basename(c.p).replace(/\.jsonl?$/, '')
  let f = S.files.get(c.p)
  if (!f) {
    f = { path: c.p, info: { project: c.project, session: sessionId, kind: 'main', agentId: null, hint: null, provider: 'gemini' }, ts: [] }
    S.files.set(c.p, f)
  }
  f.size = c.st.size
  f.mtime = c.st.mtimeMs
  const ts = []
  let prompt = null
  for (const m of parsed.messages) {
    const at = Date.parse(m.timestamp)
    if (isNaN(at) || at < S.cutoff) continue
    ts.push(at)
    const s = sessionOf(f)
    if (s.first === null || at < s.first) s.first = at
    if (s.last === null || at > s.last) s.last = at
    const key = `${GEMINI_PREFIX}${sessionId}:${m.id}`
    if (m.type === 'user') {
      const parts = Array.isArray(m.content) ? m.content : typeof m.content === 'string' ? [{ text: m.content }] : []
      if (!parts.length || parts.some(x => x && x.functionResponse)) continue // a tool's answer, not a person
      if (!S.prompts.has(key)) {
        const text = parts.map(x => (x && typeof x.text === 'string' ? x.text : '')).join(' ')
        S.prompts.set(key, { pk: key, ts: at, project: c.project, session: sessionId, provider: 'gemini', text: preview(text, null) })
        let list = S.sessionPrompts.get(sessionId)
        if (!list) S.sessionPrompts.set(sessionId, (list = []))
        list.push(key)
      }
      prompt = key
      continue
    }
    const tk = m.tokens
    if (!tk || typeof tk !== 'object') continue
    const cached = Number(tk.cached) || 0
    S.calls.set(key, {
      ts: at,
      project: c.project,
      session: sessionId,
      agentId: null,
      skill: null,
      prompt,
      model: typeof m.model === 'string' ? m.model : 'unknown',
      i: Math.max(0, (Number(tk.input) || 0) - cached) + (Number(tk.tool) || 0),
      cc: 0,
      cr: cached,
      o: (Number(tk.output) || 0) + (Number(tk.thoughts) || 0),
      provider: 'gemini',
    })
  }
  f.ts = ts
  return true
}

// Providers whose usage history this server reads, when their CLI has left it on this machine.
function usageProviders() {
  const out = []
  if (fs.existsSync(ROOT)) out.push('claude')
  if (fs.existsSync(GEMINI_ROOT)) out.push('gemini')
  return out
}

// Tokens per provider in the last 24 hours and 7 days, for the Orca panel.
function usageByProvider() {
  const now = Date.now()
  const day = now - 86400000
  const week = now - 7 * 86400000
  const out = {}
  const sessions = {}
  for (const p of usageProviders()) {
    out[p] = { tokens_24h: 0, tokens_7d: 0, sessions_24h: 0 }
    sessions[p] = new Set()
  }
  for (const c of S.calls.values()) {
    if (c.ts < week) continue
    const p = c.provider || 'claude'
    if (!out[p]) continue
    const tok = t(c)
    out[p].tokens_7d += tok
    if (c.ts >= day) {
      out[p].tokens_24h += tok
      sessions[p].add(c.session)
    }
  }
  for (const p of Object.keys(out)) out[p].sessions_24h = sessions[p].size
  return { history_days: historyDays, loading: S.loading, by_provider: out }
}

// ---------------------------------------------------------------------------
// Lazy resolution (the order in which files arrive does not matter)
// ---------------------------------------------------------------------------
function toolUseOfAgent(agentId) {
  return S.agentMeta.get(agentId)?.toolUseId || S.agentToolUse.get(agentId) || null
}

function agentType(agentId) {
  if (!agentId) return '(main)'
  const meta = S.agentMeta.get(agentId)
  if (meta && meta.type) return meta.type
  const hint = S.agentHint.get(agentId)
  if (hint) return hint
  const tu = toolUseOfAgent(agentId)
  return (tu && S.toolUseType.get(tu)) || 'fork'
}

function promptOf(call) {
  if (call.prompt) return call.prompt
  let agent = call.agentId
  for (let depth = 0; agent && depth < 12; depth++) {
    const owner = S.toolUseOwner.get(toolUseOfAgent(agent))
    if (!owner) return null
    if (owner.prompt) return owner.prompt
    agent = owner.agent
  }
  return null
}

// ---------------------------------------------------------------------------
// Read loop: initial load + polling
// ---------------------------------------------------------------------------
let polling = false

function listCandidates() {
  const out = []
  for (const p of walk(ROOT)) {
    let st
    try {
      st = fs.statSync(p)
    } catch {
      continue
    }
    out.push({ p, st })
  }
  return out
}

// The initial load works in SLICE_MS slices and yields between them, so the
// server keeps answering the page while it reads.
const SLICE_MS = 40
const BUMP_MS = 1000
const yieldTurn = () => new Promise(r => setImmediate(r))

// While loading, colours are assigned by each project's size on disk, so they
// do not change as data comes in. Once done, computeSlots() keeps the colour
// of every project that is still among the top ones.
function presetSlots(order) {
  const bytes = new Map()
  for (const c of order) {
    const p = classify(c.p).project
    bytes.set(p, (bytes.get(p) || 0) + c.st.size)
  }
  const top = [...bytes.entries()].sort((a, b) => b[1] - a[1]).slice(0, SLOTS)
  S.slotOf = new Map(top.map(([p], i) => [p, i]))
}

async function initialLoad() {
  const gen = ++loadGeneration
  resetStore()
  CACHE.begin()
  bump()
  const cands = listCandidates().filter(c => c.st.mtimeMs >= S.cutoff)
  const order = cands
    .map(c => ({ ...c, kind: classify(c.p).kind }))
    .sort((a, b) =>
      a.kind !== b.kind ? (a.kind === 'main' ? -1 : 1) : (a.st.birthtimeMs || 0) - (b.st.birthtimeMs || 0),
    )
  S.progress = { done: 0, total: order.length, bytes: 0, total_bytes: order.reduce((s, c) => s + c.st.size, 0) }
  presetSlots(order)
  // Gemini's sessions first: few and small, they show while Claude's history loads
  for (const c of geminiCandidates()) if (c.st.mtimeMs >= S.cutoff) readGemini(c)
  bump()
  let deadline = Date.now() + SLICE_MS
  let lastBump = Date.now()
  // yields; returns false if another load has started in the meantime
  const pause = async () => {
    if (Date.now() - lastBump >= BUMP_MS) {
      bump()
      lastBump = Date.now()
    }
    await yieldTurn()
    deadline = Date.now() + SLICE_MS
    return gen === loadGeneration
  }
  let bytesDone = 0
  // Each file: what its cache entry holds, then what was added since, parsed by the pool's
  // threads a few files ahead of the one being applied; applied in the order of the files.
  const pool = createExtractPool()
  const ahead = []
  const prepare = c => {
    const cached = CACHE.load(c.p, c.st)
    const offset = cached ? cached.offset : 0
    return { cached, job: pool && offset < c.st.size ? pool.extract(c.p, offset, classify(c.p).kind) : null }
  }
  try {
    for (let i = 0; i < order.length; i++) {
      if (gen !== loadGeneration) return
      for (let j = i; j < Math.min(order.length, i + (pool ? pool.size * 3 : 1)); j++) ahead[j] ??= prepare(order[j])
      const { cached, job } = ahead[i]
      ahead[i] = null
      const c = order[i]
      const f = newFileState(c.p, c.st)
      S.files.set(c.p, f)
      if (f.info.hint) S.agentHint.set(f.info.agentId, f.info.hint)
      readMeta(f)
      if (cached) {
        for (const r of cached.recs) applyRecord(f, r)
        f.offset = f.cacheOffset = cached.offset
      }
      if (job) {
        const { recs, end } = await job
        if (gen !== loadGeneration) return
        for (const r of recs) applyRecord(f, r)
        f.pending = recs
        f.offset = end
        deadline = Date.now() + SLICE_MS
      }
      // the rest (a line still being written, what was added meanwhile, or all of it without
      // threads); a large file is read over several slices. A file the cache holds whole isn't
      // opened at all.
      if (f.offset === c.st.size) f.size = c.st.size
      else
        while (!readNew(f, deadline)) {
          S.progress.bytes = bytesDone + f.offset
          if (!(await pause())) return
        }
      if (Date.now() - f.mtime >= QUIET_MS) persist(f)
      bytesDone += c.st.size
      S.progress.done++
      S.progress.bytes = bytesDone
      if (Date.now() >= deadline && !(await pause())) return
    }
  } finally {
    pool?.close()
  }
  computeSlots()
  S.loading = false
  lastFullScan = Date.now()
  CACHE.prune()
  bump()
}
let loadGeneration = 0

// The Claude sessions modified in the last HOT_MS, and the files their folders hold that the
// store doesn't know yet.
function hotCandidates(now) {
  const out = new Map()
  const dirs = new Set()
  for (const f of S.files.values()) {
    if (f.info.provider === 'gemini' || now - f.mtime > HOT_MS) continue
    try {
      out.set(f.path, { p: f.path, st: fs.statSync(f.path) })
    } catch {
      continue
    }
    const dir = path.dirname(f.path)
    dirs.add(dir)
    if (f.info.kind === 'main') dirs.add(path.join(dir, f.info.session, 'subagents'))
  }
  for (const dir of dirs) {
    let names
    try {
      names = fs.readdirSync(dir)
    } catch {
      continue
    }
    for (const n of names) {
      const p = path.join(dir, n)
      if (!n.endsWith('.jsonl') || S.files.has(p)) continue
      try {
        const st = fs.statSync(p)
        if (st.isFile()) out.set(p, { p, st })
      } catch {
        /* gone meanwhile */
      }
    }
  }
  return out.values()
}

// The Gemini sessions modified in the last HOT_MS (new ones come with the full scan).
function hotGemini(now) {
  const out = []
  for (const f of S.files.values()) {
    if (f.info.provider !== 'gemini' || now - f.mtime > HOT_MS) continue
    try {
      out.push({ p: f.path, st: fs.statSync(f.path), project: f.info.project })
    } catch {
      /* gone */
    }
  }
  return out
}

function poll() {
  if (!S || S.loading || polling) return
  polling = true
  let changed = false
  try {
    const now = Date.now()
    const full = now - lastFullScan >= FULL_SCAN_MS
    if (full) lastFullScan = now
    for (const { p, st } of full ? listCandidates() : hotCandidates(now)) {
      let f = S.files.get(p)
      if (!f) {
        if (st.mtimeMs < S.cutoff) continue
        f = newFileState(p, st)
        S.files.set(p, f)
        if (f.info.hint) S.agentHint.set(f.info.agentId, f.info.hint)
      }
      if (st.size !== f.size || st.mtimeMs !== f.mtime) {
        readMeta(f)
        readNew(f)
        changed = true
      }
    }
    for (const c of full ? geminiCandidates() : hotGemini(now)) {
      const f = S.files.get(c.p)
      if (!f && c.st.mtimeMs < S.cutoff) continue
      if (!f || c.st.size !== f.size || c.st.mtimeMs !== f.mtime) changed = readGemini(c) || changed
    }
    for (const f of S.files.values()) if (f.pending?.length && now - f.mtime >= QUIET_MS) persist(f)
  } finally {
    polling = false
  }
  if (changed) {
    computeSlots()
    bump()
  }
}

function bump() {
  version++
  lastChange = Date.now()
  broadcast()
}

// Stable colour per project: the SLOTS projects with the most tokens across the
// whole loaded history. It does not depend on the filters, so a filter never repaints.
// Each provider has its own: picking a provider shows its own projects in colour, Gemini's too.
function computeSlots() {
  const tot = new Map()
  for (const c of S.calls.values()) tot.set(c.project, (tot.get(c.project) || 0) + t(c))
  const byProvider = new Map()
  for (const entry of tot) {
    const k = providerOfProject(entry[0])
    if (!byProvider.has(k)) byProvider.set(k, [])
    byProvider.get(k).push(entry)
  }
  const next = new Map()
  for (const list of byProvider.values()) {
    const top = list.sort((a, b) => b[1] - a[1]).slice(0, SLOTS)
    const used = new Set()
    // keep the colour of projects that already had one and are still in the top
    for (const [p] of top) {
      const was = S.slotOf.get(p)
      if (was !== undefined && !used.has(was)) {
        next.set(p, was)
        used.add(was)
      }
    }
    for (const [p] of top) {
      if (next.has(p)) continue
      let i = 0
      while (used.has(i)) i++
      next.set(p, i)
      used.add(i)
    }
  }
  S.slotOf = next
}

const t = c => c.i + c.cc + c.cr + c.o

// ---------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------
const RANGES = {
  '1h': { ms: 3600000, bucket: 2 * 60000 },
  '6h': { ms: 6 * 3600000, bucket: 15 * 60000 },
  '24h': { ms: 86400000, bucket: 3600000 },
  '7d': { ms: 7 * 86400000, bucket: 6 * 3600000 },
  '30d': { ms: 30 * 86400000, bucket: 86400000 },
  all: { ms: null, bucket: 86400000 },
}

function displayName(project) {
  if (project.startsWith(GEMINI_PREFIX)) return `${project.slice(GEMINI_PREFIX.length)} · Gemini`
  let n = project
  if (n.startsWith(HOME_PREFIX)) n = n.slice(HOME_PREFIX.length)
  if (n === '') return '~'
  n = n.replace(/^-/, '')
  return n.startsWith('-') ? '.' + n.slice(1) : n
}

function alignStart(from, bucket) {
  const d = new Date(from)
  if (bucket >= 86400000) {
    d.setHours(0, 0, 0, 0)
  } else if (bucket >= 3600000) {
    const h = bucket / 3600000
    d.setMinutes(0, 0, 0)
    d.setHours(Math.floor(d.getHours() / h) * h)
  } else {
    const m = bucket / 60000
    d.setSeconds(0, 0)
    d.setMinutes(Math.floor(d.getMinutes() / m) * m)
  }
  return d.getTime()
}

function emptyAgg() {
  return { i: 0, cc: 0, cr: 0, o: 0, calls: 0, sessions: new Set(), agents: new Set(), breaks: 0 }
}
function addAgg(a, c) {
  a.i += c.i
  a.cc += c.cc
  a.cr += c.cr
  a.o += c.o
  a.calls++
  a.sessions.add(c.session)
  if (c.agentId) a.agents.add(c.agentId)
  if (c.i + c.cc > BREAK_MIN) a.breaks++
}
function outAgg(a, extra = {}) {
  const input = a.i + a.cc + a.cr
  return {
    tokens: input + a.o,
    input,
    output: a.o,
    cache_pct: input > 0 ? +((100 * a.cr) / input).toFixed(1) : null,
    calls: a.calls,
    sessions: a.sessions.size,
    subagent_runs: a.agents.size,
    breaks: a.breaks,
    ...extra,
  }
}

function activeMs(arr, from) {
  let total = 0
  let prev = null
  for (const ts of arr) {
    if (ts < from) continue
    if (prev !== null) {
      const g = ts - prev
      if (g > 0 && g < IDLE_GAP_MS) total += g
    }
    prev = ts
  }
  return total
}

function summary(q) {
  const now = Date.now()
  const r = RANGES[q.range] || RANGES['24h']
  const from = r.ms ? Math.max(now - r.ms, S.cutoff) : S.cutoff
  const bucket = r.ms ? r.bucket : Math.max(86400000, Math.ceil((now - from) / 60 / 86400000) * 86400000)
  const start = alignStart(from, bucket)
  const nb = Math.max(1, Math.ceil((now - start) / bucket))
  const notes = state.notes

  const total = emptyAgg()
  const byProject = new Map()
  const byAgent = new Map()
  const bySkill = new Map()
  const byModel = new Map()
  const bySession = new Map()
  const byPrompt = new Map()
  const byRun = new Map() // agentId -> agg (one subagent run)
  const buckets = Array.from({ length: nb }, () => new Map())
  // the same tokens by provider: with no provider filter and more than one in the period, the
  // timeline is stacked by provider (each in its own colour) instead of by project
  const providerBuckets = Array.from({ length: nb }, () => new Map())
  const providerTotals = new Map()
  const breaks = []
  const recentMs = now - 10 * 60000

  for (const c of S.calls.values()) {
    if (c.ts < from) continue
    if (q.project && c.project !== q.project) continue
    if (q.provider && (c.provider || 'claude') !== q.provider) continue
    const at = agentType(c.agentId)
    if (q.agent && at !== q.agent) continue
    if (q.skill && c.skill !== q.skill) continue
    if (q.model && c.model !== q.model) continue
    const tok = t(c)
    addAgg(total, c)
    const get = (m, k) => {
      let a = m.get(k)
      if (!a) m.set(k, (a = emptyAgg()))
      return a
    }
    addAgg(get(byProject, c.project), c)
    addAgg(get(byAgent, at), c)
    if (c.skill) addAgg(get(bySkill, c.skill), c)
    addAgg(get(byModel, c.model), c)
    const sa = get(bySession, c.session)
    addAgg(sa, c)
    sa.project = c.project
    if (c.agentId) sa.subTokens = (sa.subTokens || 0) + tok
    if (c.ts >= recentMs) sa.recent = (sa.recent || 0) + tok
    if (sa.lastCall === undefined || c.ts > sa.lastCall) sa.lastCall = c.ts
    if (sa.firstCall === undefined || c.ts < sa.firstCall) sa.firstCall = c.ts
    if (c.agentId) {
      const ra = get(byRun, c.agentId)
      addAgg(ra, c)
      ra.session = c.session
      ra.project = c.project
    }
    const pk = promptOf(c)
    if (pk) {
      const pa = get(byPrompt, pk)
      addAgg(pa, c)
    }
    const bi = Math.floor((c.ts - start) / bucket)
    if (bi >= 0 && bi < nb) {
      const key = S.slotOf.has(c.project) ? c.project : '__others'
      buckets[bi].set(key, (buckets[bi].get(key) || 0) + tok)
      const pkey = 'provider:' + (c.provider || 'claude')
      providerBuckets[bi].set(pkey, (providerBuckets[bi].get(pkey) || 0) + tok)
    }
    providerTotals.set(c.provider || 'claude', (providerTotals.get(c.provider || 'claude') || 0) + tok)
    if (c.i + c.cc > BREAK_MIN) {
      breaks.push({
        ts: c.ts,
        project: c.project,
        session: c.session,
        agent: at,
        uncached: c.i + c.cc,
        total: c.i + c.cc + c.cr,
        prompt: pk ? S.prompts.get(pk)?.text || null : null,
      })
    }
  }

  // Human messages and skills invoked in the period (only the project filter applies)
  let human = 0
  for (const p of S.prompts.values()) {
    if (p.ts >= from && (!q.project || p.project === q.project) && (!q.provider || (p.provider || 'claude') === q.provider)) human++
  }
  const skillCount = new Map()
  for (const ev of S.skillEvents) {
    if (ev.ts >= from && (!q.project || ev.project === q.project) && (!q.provider || q.provider === 'claude')) {
      skillCount.set(ev.name, (skillCount.get(ev.name) || 0) + 1)
    }
  }

  const sortTok = arr => arr.sort((a, b) => b.tokens - a.tokens)

  const sessions = sortTok(
    [...bySession.entries()].map(([id, a]) => {
      const s = S.sessions.get(id)
      const plist = S.sessionPrompts.get(id) || []
      const lastPk = plist.length ? plist[plist.length - 1] : null
      let act = 0
      if (s) for (const fp of s.files) act += activeMs(S.files.get(fp)?.ts || [], from)
      return outAgg(a, {
        id,
        project: s?.project || a.project,
        first: s?.first ?? a.firstCall,
        last: s?.last ?? a.lastCall,
        active: !!(s && s.last && now - s.last < ACTIVE_MS),
        active_min: Math.round(act / 60000),
        recent_tokens: a.recent || 0,
        subagent_tokens: a.subTokens || 0,
        prompts: plist.filter(pk => (S.prompts.get(pk)?.ts || 0) >= from).length,
        last_prompt: lastPk ? S.prompts.get(lastPk)?.text || null : null,
        note: notes['session:' + id] || null,
      })
    }),
  )

  const prompts = sortTok(
    [...byPrompt.entries()].map(([pk, a]) => {
      const p = S.prompts.get(pk)
      return outAgg(a, { id: pk, ts: p?.ts, project: p?.project, session: p?.session, text: p?.text || '' })
    }),
  )

  const runs = sortTok(
    [...byRun.entries()].map(([id, a]) => {
      const meta = S.agentMeta.get(id)
      return outAgg(a, {
        id,
        type: agentType(id),
        description: meta?.description || '',
        model: meta?.model || null,
        session: a.session,
        project: a.project,
      })
    }),
  )

  const stack = !q.provider && providerTotals.size > 1 ? 'provider' : 'project'
  const series =
    stack === 'provider'
      ? [...providerTotals.keys()]
          .sort((a, b) => (a === 'claude' ? -1 : b === 'claude' ? 1 : a.localeCompare(b)))
          .map(p => ({ key: 'provider:' + p, name: p, provider: p, slot: 'p:' + p }))
      : [...S.slotOf.entries()].sort((a, b) => a[1] - b[1]).map(([p, slot]) => ({ key: p, name: displayName(p), slot }))
  if (stack === 'project') series.push({ key: '__others', name: 'Other projects', slot: null })

  const result = {
    now,
    version,
    range: q.range,
    from,
    filters: { provider: q.provider || null, project: q.project || null, agent: q.agent || null, skill: q.skill || null, model: q.model || null },
    totals: outAgg(total, { human_messages: human, active_sessions: sessions.filter(s => s.active).length }),
    projects: sortTok(
      [...byProject.entries()].map(([k, a]) =>
        outAgg(a, { id: k, name: displayName(k), slot: S.slotOf.get(k) ?? null, note: notes['project:' + k] || null }),
      ),
    ),
    agents: sortTok(
      [...byAgent.entries()].map(([k, a]) =>
        outAgg(a, { id: k, avg_per_run: a.agents.size ? Math.round((a.i + a.cc + a.cr + a.o) / a.agents.size) : null }),
      ),
    ),
    skills: sortTok(
      [...bySkill.entries()].map(([k, a]) => outAgg(a, { id: k, invocations: skillCount.get(k) || 0 })),
    ),
    models: sortTok([...byModel.entries()].map(([k, a]) => outAgg(a, { id: k }))),
    sessions: sessions.slice(0, 400),
    sessions_total: sessions.length,
    prompts: prompts.slice(0, 60),
    runs: runs.slice(0, 60),
    breaks: breaks.sort((a, b) => b.uncached - a.uncached).slice(0, 60),
    breaks_total: breaks.length,
    timeline: {
      start,
      bucket,
      stack,
      series,
      values: (stack === 'provider' ? providerBuckets : buckets).map((m, i) => ({ t: start + i * bucket, v: Object.fromEntries(m) })),
    },
  }
  result.alerts = evaluateAlerts(result, now)
  return result
}

function evaluateAlerts(r, now) {
  const th = state.thresholds
  const out = []
  const sev = (value, limit, lowerIsWorse = false) =>
    lowerIsWorse ? (value < limit - 5 ? 'critical' : 'warning') : value >= 2 * limit ? 'critical' : 'warning'
  for (const s of r.sessions) {
    const pname = displayName(s.project || '')
    if (th.sessionTokens && s.tokens >= th.sessionTokens)
      out.push({
        id: 'session-tokens:' + s.id,
        kind: 'Very large session',
        severity: sev(s.tokens, th.sessionTokens),
        target: { type: 'session', id: s.id },
        project: pname,
        value: s.tokens,
        limit: th.sessionTokens,
        unit: 'tokens',
      })
    if (th.minCachePct && s.tokens >= 5e6 && s.cache_pct !== null && s.cache_pct < th.minCachePct)
      out.push({
        id: 'session-cache:' + s.id,
        kind: 'Low cache',
        severity: sev(s.cache_pct, th.minCachePct, true),
        target: { type: 'session', id: s.id },
        project: pname,
        value: s.cache_pct,
        limit: th.minCachePct,
        unit: '%',
      })
    if (th.burn10min && s.active && s.recent_tokens >= th.burn10min)
      out.push({
        id: 'session-burn:' + s.id,
        kind: 'High pace (10 min)',
        severity: sev(s.recent_tokens, th.burn10min),
        target: { type: 'session', id: s.id },
        project: pname,
        value: s.recent_tokens,
        limit: th.burn10min,
        unit: 'tokens',
      })
  }
  for (const p of r.prompts) {
    if (th.promptTokens && p.tokens >= th.promptTokens)
      out.push({
        id: 'prompt:' + p.id,
        kind: 'Very expensive message',
        severity: sev(p.tokens, th.promptTokens),
        target: { type: 'session', id: p.session },
        project: displayName(p.project || ''),
        text: p.text,
        value: p.tokens,
        limit: th.promptTokens,
        unit: 'tokens',
      })
  }
  for (const run of r.runs) {
    if (th.subagentRunTokens && run.tokens >= th.subagentRunTokens)
      out.push({
        id: 'run:' + run.id,
        kind: 'Very expensive subagent',
        severity: sev(run.tokens, th.subagentRunTokens),
        target: { type: 'session', id: run.session },
        project: displayName(run.project || ''),
        text: `${run.type}${run.description ? ' · ' + run.description : ''}`,
        value: run.tokens,
        limit: th.subagentRunTokens,
        unit: 'tokens',
      })
  }
  const order = { critical: 0, warning: 1 }
  return out.sort((a, b) => order[a.severity] - order[b.severity] || b.value / b.limit - a.value / a.limit)
}

function sessionDetail(id, range) {
  const s = S.sessions.get(id)
  if (!s) return null
  const now = Date.now()
  const r = RANGES[range] || RANGES['24h']
  const from = r.ms ? Math.max(now - r.ms, S.cutoff) : S.cutoff
  const total = emptyAgg()
  const byPrompt = new Map()
  const byRun = new Map()
  const byModel = new Map()
  for (const c of S.calls.values()) {
    if (c.session !== id || c.ts < from) continue
    addAgg(total, c)
    const pk = promptOf(c) || '__none'
    let a = byPrompt.get(pk)
    if (!a) byPrompt.set(pk, (a = emptyAgg()))
    addAgg(a, c)
    if (c.agentId) {
      let ra = byRun.get(c.agentId)
      if (!ra) byRun.set(c.agentId, (ra = emptyAgg()))
      addAgg(ra, c)
      ra.prompt = pk
    }
    let ma = byModel.get(c.model)
    if (!ma) byModel.set(c.model, (ma = emptyAgg()))
    addAgg(ma, c)
  }
  let act = 0
  for (const fp of s.files) act += activeMs(S.files.get(fp)?.ts || [], from)
  const plist = (S.sessionPrompts.get(id) || []).filter(pk => (S.prompts.get(pk)?.ts || 0) >= from)
  const prompts = plist.map(pk => {
    const p = S.prompts.get(pk)
    const a = byPrompt.get(pk)
    return a ? outAgg(a, { id: pk, ts: p.ts, text: p.text }) : { id: pk, ts: p.ts, text: p.text, tokens: 0, calls: 0, subagent_runs: 0 }
  })
  if (byPrompt.has('__none'))
    prompts.unshift(outAgg(byPrompt.get('__none'), { id: '__none', ts: null, text: '(no associated message: compactions, background tasks…)' }))
  return {
    id,
    project: s.project,
    project_name: displayName(s.project),
    slot: S.slotOf.get(s.project) ?? null,
    cwd: s.cwd,
    first: s.first,
    last: s.last,
    active: !!(s.last && now - s.last < ACTIVE_MS),
    active_min: Math.round(act / 60000),
    totals: outAgg(total),
    models: [...byModel.entries()].map(([k, a]) => outAgg(a, { id: k })).sort((a, b) => b.tokens - a.tokens),
    prompts,
    runs: [...byRun.entries()]
      .map(([aid, a]) => {
        const meta = S.agentMeta.get(aid)
        return outAgg(a, {
          id: aid,
          type: agentType(aid),
          description: meta?.description || '',
          model: meta?.model || null,
          prompt: a.prompt && a.prompt !== '__none' ? S.prompts.get(a.prompt)?.text || null : null,
        })
      })
      .sort((a, b) => b.tokens - a.tokens),
    note: state.notes['session:' + id] || null,
  }
}

function meta() {
  const projects = new Map()
  const agents = new Set()
  const skills = new Set()
  const models = new Set()
  for (const c of S.calls.values()) {
    projects.set(c.project, (projects.get(c.project) || 0) + t(c))
    agents.add(agentType(c.agentId))
    if (c.skill) skills.add(c.skill)
    models.add(c.model)
  }
  return {
    version,
    last_change: lastChange,
    loading: S.loading,
    progress: S.progress,
    history_days: historyDays,
    cutoff: S.cutoff,
    files: S.files.size,
    calls: S.calls.size,
    projects: [...projects.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([id]) => ({ id, name: displayName(id), provider: providerOfProject(id), slot: S.slotOf.get(id) ?? null })),
    agents: [...agents].sort(),
    skills: [...skills].sort(),
    models: [...models].sort(),
    providers: usageProviders(),
  }
}

// ---------------------------------------------------------------------------
// Notes, marks and thresholds (state.json in the data folder)
// ---------------------------------------------------------------------------
const DEFAULT_THRESHOLDS = {
  sessionTokens: 200e6,
  promptTokens: 50e6,
  subagentRunTokens: 20e6,
  minCachePct: 90,
  burn10min: 20e6,
}
const MARKS = new Set(['review', 'important', 'close', 'done'])
// Mark ids from before the English translation, still found in older state.json files.
const LEGACY_MARKS = new Map([
  ['revisar', 'review'],
  ['importante', 'important'],
  ['cerrar', 'close'],
  ['hecho', 'done'],
])
let state = { notes: {}, thresholds: { ...DEFAULT_THRESHOLDS }, activeDays: ALL_DAYS, activeHours: null }

function loadState() {
  let migrated = false
  try {
    const raw = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'))
    state = {
      notes: raw.notes && typeof raw.notes === 'object' ? raw.notes : {},
      thresholds: { ...DEFAULT_THRESHOLDS, ...(raw.thresholds || {}) },
      ...(({ days, hours }) => ({ activeDays: days, activeHours: hours }))(normalizeSchedule({ days: raw.activeDays, hours: raw.activeHours })),
    }
    for (const note of Object.values(state.notes)) {
      if (note && typeof note === 'object' && LEGACY_MARKS.has(note.mark)) {
        note.mark = LEGACY_MARKS.get(note.mark)
        migrated = true
      }
    }
  } catch {
    /* first start */
  }
  if (migrated) {
    try {
      saveState()
    } catch (e) {
      console.warn(`Could not save the migrated note marks: ${e.message}`)
    }
  }
}

function saveState() {
  fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true })
  const tmp = STATE_FILE + '.tmp'
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2))
  fs.renameSync(tmp, STATE_FILE)
}

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------
const clients = new Set()
let broadcastTimer = null

function broadcast() {
  if (broadcastTimer) return
  broadcastTimer = setTimeout(() => {
    broadcastTimer = null
    const payload = `event: update\ndata: ${JSON.stringify({
      version,
      loading: S.loading,
      progress: S.progress,
      last_change: lastChange,
    })}\n\n`
    for (const res of clients) res.write(payload)
  }, 800)
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
}

function send(res, code, body, type = 'application/json; charset=utf-8') {
  res.writeHead(code, {
    'Content-Type': type,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
  })
  res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body))
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', c => {
      size += c.length
      if (size > 64 * 1024) {
        reject(new Error('too large'))
        req.destroy()
      } else chunks.push(c)
    })
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'))
      } catch (e) {
        reject(e)
      }
    })
    req.on('error', reject)
  })
}

const ALLOWED_HOSTS = new Set([`127.0.0.1:${PORT}`, `localhost:${PORT}`, `${HOSTNAME}:${PORT}`])

const server = http.createServer(async (req, res) => {
  // Protection against DNS rebinding and requests from other websites
  if (!ALLOWED_HOSTS.has((req.headers.host || '').toLowerCase())) return send(res, 403, { error: 'host not allowed' })
  const url = new URL(req.url, `http://${req.headers.host}`)
  const p = url.pathname

  if (req.method !== 'GET') {
    if (req.headers['x-usage-map'] !== '1' || !(req.headers['content-type'] || '').startsWith('application/json'))
      return send(res, 403, { error: 'request not allowed' })
  }

  try {
    if (req.method === 'GET' && p === '/api/events') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-store',
        Connection: 'keep-alive',
      })
      res.write(`event: update\ndata: ${JSON.stringify({ version, loading: S.loading, progress: S.progress, last_change: lastChange })}\n\n`)
      clients.add(res)
      req.on('close', () => clients.delete(res))
      return
    }
    if (req.method === 'GET' && p === '/api/meta') return send(res, 200, meta())
    if (req.method === 'GET' && p === '/api/summary') {
      const q = Object.fromEntries(['range', 'provider', 'project', 'agent', 'skill', 'model'].map(k => [k, url.searchParams.get(k) || '']))
      return send(res, 200, summary(q))
    }
    if (req.method === 'GET' && p.startsWith('/api/session/')) {
      const d = sessionDetail(decodeURIComponent(p.slice('/api/session/'.length)), url.searchParams.get('range'))
      return d ? send(res, 200, d) : send(res, 404, { error: 'session not found' })
    }
    if (req.method === 'GET' && p === '/api/state') return send(res, 200, state)
    if (req.method === 'GET' && p === '/api/limits') {
      // every provider with limits or with a usage history here, and each one's recent usage
      const v = limits.view()
      return send(res, 200, { ...v, providers: [...new Set([...(v.providers || []), ...usageProviders()])], usage: usageByProvider() })
    }

    if (req.method === 'PUT' && p === '/api/note') {
      const b = await readBody(req)
      const key = String(b.key || '')
      if (!/^(session|project):[\w.\-]{1,200}$/.test(key)) return send(res, 400, { error: 'invalid key' })
      const text = String(b.text || '').slice(0, 4000)
      const mark = MARKS.has(b.mark) ? b.mark : null
      if (!text.trim() && !mark) delete state.notes[key]
      else state.notes[key] = { text, mark, updated: Date.now() }
      saveState()
      bump()
      return send(res, 200, { ok: true, note: state.notes[key] || null })
    }
    if (req.method === 'PUT' && p === '/api/thresholds') {
      const b = await readBody(req)
      const next = { ...state.thresholds }
      for (const k of Object.keys(DEFAULT_THRESHOLDS)) {
        if (b[k] === null || b[k] === '' || b[k] === 0) next[k] = 0
        else if (b[k] !== undefined) {
          const v = Number(b[k])
          if (!Number.isFinite(v) || v < 0) return send(res, 400, { error: `invalid value for ${k}` })
          next[k] = v
        }
      }
      state.thresholds = next
      saveState()
      bump()
      return send(res, 200, { ok: true, thresholds: next })
    }
    // when AI is used: the days, and optionally each one's hours ({ "1": [480, 1020] }: minutes
    // after midnight, from < to); weekly forecasts count only that time
    if (req.method === 'PUT' && p === '/api/active-days') {
      const b = await readBody(req)
      const days = Array.isArray(b.days) ? b.days : null
      if (!days?.length || days.some(d => !Number.isInteger(d) || d < 0 || d > 6))
        return send(res, 400, { error: 'days must list at least one weekday, 0 (Sunday) to 6 (Saturday)' })
      const hours = b.hours ?? null
      if (hours !== null && (typeof hours !== 'object' || Object.entries(hours).some(([d, v]) => !/^[0-6]$/.test(d) || !Array.isArray(v) || v.length !== 2 || !v.every(Number.isInteger) || v[0] < 0 || v[1] > 1440 || v[0] >= v[1])))
        return send(res, 400, { error: 'hours must map weekdays to [from, to] minutes after midnight, from before to' })
      const sched = normalizeSchedule({ days, hours })
      state.activeDays = sched.days
      state.activeHours = sched.hours
      saveState()
      bump()
      return send(res, 200, { ok: true, active_days: sched.days, active_hours: sched.hours })
    }
    if (req.method === 'GET' && p === '/api/health') return send(res, 200, { app: 'ia-usage-map', version: APP_VERSION, pid: process.pid })
    if (req.method === 'POST' && p === '/api/shutdown') {
      // the plugin asks an older server to step aside for its own version
      send(res, 200, { ok: true })
      setTimeout(() => process.exit(0), 100)
      return
    }
    if (req.method === 'POST' && p === '/api/rescan') {
      poll()
      limits.refresh()
      return send(res, 200, { ok: true, version })
    }
    if (req.method === 'POST' && p === '/api/history') {
      const b = await readBody(req)
      historyDays = clampDays(parseInt(b.days, 10))
      initialLoad()
      return send(res, 200, { ok: true, history_days: historyDays })
    }

    if (req.method === 'GET') {
      const rel = p === '/' ? 'index.html' : p.slice(1)
      const file = path.resolve(PUBLIC_DIR, rel)
      if (!file.startsWith(PUBLIC_DIR + path.sep)) return send(res, 404, 'not found', 'text/plain')
      fs.readFile(file, (err, buf) => {
        if (err) return send(res, 404, 'not found', 'text/plain; charset=utf-8')
        send(res, 200, buf, MIME[path.extname(file)] || 'application/octet-stream')
      })
      return
    }
    send(res, 404, { error: 'not found' })
  } catch (e) {
    send(res, 400, { error: String(e.message || e) })
  }
})

setInterval(() => {
  for (const res of clients) res.write(': ping\n\n')
}, 25000)

loadState()
resetStore()
const limits = createLimits({ file: LIMITS_FILE, onChange: bump, orcaReadings: orcaReadingsPath(), schedule: () => ({ days: state.activeDays, hours: state.activeHours }) })

// Started by the plugin's worker: exit when that worker is gone, so no server is
// left behind after a reload, a crash or Orca quitting.
const PARENT_PID = parseInt(process.env.USAGE_MAP_PARENT_PID || '', 10)
if (PARENT_PID > 0)
  setInterval(() => {
    try {
      process.kill(PARENT_PID, 0)
    } catch {
      process.exit(0)
    }
  }, 5000).unref()
// Another map server already answers on this port (two Orcas start one each): that one serves.
server.on('error', err => {
  if (err.code !== 'EADDRINUSE') throw err
  console.log(`Port ${PORT} is already in use: leaving it to the map server there.`)
  process.exit(0)
})
server.listen(PORT, HOST, () => {
  console.log(`IA Usage Map ${APP_VERSION} at http://${HOSTNAME}:${PORT}  (history: ${historyDays} day${historyDays === 1 ? '' : 's'})`)
  const t0 = Date.now()
  initialLoad().then(() => {
    console.log(`Initial load: ${S.files.size} files, ${S.calls.size} calls in ${((Date.now() - t0) / 1000).toFixed(1)} s`)
  })
  setInterval(poll, POLL_MS)
})
