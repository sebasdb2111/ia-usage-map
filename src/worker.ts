// IA Usage Map worker. It starts the map server (app/server.mjs) with the Node.js that runs this
// worker, reads its forecast every 20 seconds, paints the traffic light in Orca's status bar, sends
// a notification when a limit gets worse, and answers the panel. The forecast itself is computed by
// the server (app/limits.mjs) from Orca's own usage readings; this file only words and draws it.
// The map opens in the browser from the panel, through Orca's own shell.openExternal.
import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { OrcaWorkerApi } from 'orca/worker'
import type { LimitStatus, LimitView, LimitsView } from './protocol'

const SERVER = fileURLToPath(new URL('../app/server.mjs', import.meta.url))
const MANIFEST = fileURLToPath(new URL('../orca-plugin.json', import.meta.url))
const TICK_MS = 20_000 // the panel's hint says "every 20 seconds": keep both in step
const STATUS_ID = 'limits'
const PANEL_ID = 'limits'

const LIGHT: Record<LimitStatus, { icon: string; label: string; rank: number; tone: LimitView['tone']; word?: string }> = {
  green: { icon: '🟢', label: 'On track', rank: 1, tone: 'success' },
  yellow: { icon: '🟡', label: 'Watch your pace', rank: 2, tone: 'warning', word: 'tight' },
  orange: { icon: '🟠', label: 'Will hit the limit', rank: 3, tone: 'warning', word: 'will hit the limit' },
  red: { icon: '🔴', label: 'Slow down: you will run out', rank: 4, tone: 'danger', word: 'slow down!' },
  blocked: { icon: '⛔', label: 'Limit reached', rank: 5, tone: 'danger', word: 'limit reached' },
  idle: { icon: '⚪', label: 'No window open', rank: 0, tone: 'neutral' },
  reset: { icon: '⚪', label: 'Already reset', rank: 0, tone: 'neutral' },
}
const PROVIDERS: Record<string, string> = { claude: 'Claude', codex: 'Codex', gemini: 'Gemini', openai: 'OpenAI', cursor: 'Cursor' }
const providerName = (p: string) => PROVIDERS[p] ?? (p ? p.charAt(0).toUpperCase() + p.slice(1) : '')

// --- Wording ----------------------------------------------------------------------------------
const nf0 = new Intl.NumberFormat('en-GB', { maximumFractionDigits: 0 })
const nf1 = new Intl.NumberFormat('en-GB', { maximumFractionDigits: 1 })
const pct0 = (n: number) => `${nf0.format(n)}%`
export function fmtDur(ms: number): string {
  const m = Math.max(0, Math.round(ms / 60000))
  if (m < 60) return `${m} min`
  const h = Math.floor(m / 60)
  const d = Math.floor(h / 24)
  if (d >= 1) return h % 24 ? `${d} d ${h % 24} h` : `${d} d`
  return m % 60 ? `${h} h ${m % 60} min` : `${h} h`
}
export function fmtWhen(ts: number, now: number): string {
  const d = new Date(ts)
  const day = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime()
  const diff = Math.round((day(d) - day(new Date(now))) / 86400000)
  const hm = d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })
  if (diff === 0) return `today at ${hm}`
  if (diff === 1) return `tomorrow at ${hm}`
  return `on ${d.toLocaleDateString('en-GB', { weekday: 'long' })} at ${hm}`
}
// weekly paces read per day of use (`day_ms`, 24 h unless hours are set)
const fmtRate = (perH: number, weekly: boolean, dayMs = 86400000) => (weekly ? `${nf1.format((perH * dayMs) / 3600000)}% per day` : `${nf1.format(perH)}% per hour`)

/** One limit as the map server's /api/limits returns it. */
export type ServerLimit = {
  key: string
  group: 'session' | 'weekly'
  label: string
  provider?: string
  model?: string | null
  window_ms?: number
  percent: number
  resets_at: number | null
  status: LimitStatus
  projected?: number
  cap_at?: number | null
  rate_per_h?: number
  rate_basis?: 'recent' | 'avg'
  budget_per_h?: number | null
  /** spans of the window when AI isn't used: the weekly pace skips them */
  off?: Array<[number, number]>
  /** a day of use, for weekly limits */
  day_ms?: number
}

export function limitView(l: ServerLimit, now: number): LimitView {
  const lt = LIGHT[l.status] ?? LIGHT.idle
  const weekly = l.group === 'weekly'
  let projection: string | null = null
  if (l.status === 'blocked' && l.resets_at) projection = `You have reached the limit. It resets ${fmtWhen(l.resets_at, now)}.`
  else if (l.projected !== undefined && l.rate_per_h !== undefined && l.resets_at) {
    const basis =
      l.rate_basis === 'recent'
        ? weekly ? (l.off?.length ? 'your pace over your last day of use' : 'your last 24 h pace') : "your last hour's pace"
        : weekly ? "this week's average pace" : "this window's average pace"
    const rate = `${basis} (${fmtRate(l.rate_per_h, weekly, l.day_ms)})`
    projection = l.cap_at
      ? `At ${rate} you would hit the limit ${fmtWhen(l.cap_at, now)}, ${fmtDur(l.resets_at - l.cap_at)} before the reset.`
      : `At ${rate} you would end around ${pct0(l.projected)} when it resets.`
  }
  const budget =
    l.budget_per_h === undefined || l.budget_per_h === null || l.status === 'blocked'
      ? null
      : `To stay within the limit: at most ${fmtRate(l.budget_per_h, weekly, l.day_ms)} on average until the reset.`
  const model = l.model ?? (l.key.startsWith('weekly_scoped:') ? l.key.split(':').slice(1).join(' ') : null)
  const hours = l.window_ms ? Math.round(l.window_ms / 3600000) : 5
  return {
    key: l.key,
    provider: l.provider ?? 'claude',
    label: l.label,
    short: l.group === 'session' ? `${hours}h` : model ? model.charAt(0).toUpperCase() + model.slice(1) : 'week',
    isMain: l.group === 'session' || !model,
    status: l.status,
    statusLabel: lt.label,
    tone: lt.tone,
    icon: lt.icon,
    percent: l.percent,
    projected: l.projected ?? null,
    resetsAt: l.resets_at,
    resetText: l.resets_at && l.status !== 'reset' ? `Resets ${fmtWhen(l.resets_at, now)} (in ${fmtDur(l.resets_at - now)})` : null,
    projection,
    budget,
  }
}

/** The status bar line: each provider's 5-hour window and week, plus any other limit that needs attention. */
export function statusText(limits: LimitView[]): string {
  const providers = [...new Set(limits.map(l => l.provider))]
  const parts: string[] = []
  for (const p of providers) {
    const shown = limits.filter(l => l.provider === p && (l.isMain || LIGHT[l.status].rank >= 2))
    const words = shown.map(l => {
      const word = LIGHT[l.status].word
      return `${l.icon} ${l.short} ${pct0(l.percent)}${word ? ` ${word}` : ''}`
    })
    if (words.length) parts.push(providers.length > 1 ? `${providerName(p)} ${words.join(' · ')}` : words.join(' · '))
  }
  return parts.join(' │ ')
}

// --- State ------------------------------------------------------------------------------------
type Config = { port: number; days: number; hostname: string; notify: boolean }
let cfg: Config = { port: 4378, days: 7, hostname: 'usage-map.localhost', notify: true }
let child: ChildProcess | null = null
let timer: ReturnType<typeof setInterval> | null = null
let view: LimitsView = { state: 'starting', message: 'Starting the map server…', updatedAt: null, isStale: false, providers: [], limits: [], url: '', raw: null }
let lastSig = ''
const myVersion = (() => {
  try {
    return String(JSON.parse(readFileSync(MANIFEST, 'utf8')).version ?? '')
  } catch {
    return ''
  }
})()

const base = () => `http://127.0.0.1:${cfg.port}`
const pageUrl = () => `http://${cfg.hostname}:${cfg.port}`

async function readConfig(orca: OrcaWorkerApi): Promise<void> {
  const s = (await orca.settings.get().catch(() => ({}))) as Record<string, unknown>
  const port = Math.round(Number(s.port ?? 4378))
  const days = Math.round(Number(s.days ?? 7))
  const hostname = String(s.hostname ?? '').trim().toLowerCase()
  cfg = {
    port: port > 1023 && port < 65536 ? port : 4378,
    days: Math.min(365, Math.max(1, days || 7)),
    hostname: /^[a-z0-9-]+(\.[a-z0-9-]+)*$/.test(hostname) ? hostname : 'usage-map.localhost',
    notify: s.notify !== false,
  }
}

async function getJson<T>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(base() + path, { ...init, signal: AbortSignal.timeout(3000) })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  return (await res.json()) as T
}

function compareVersions(a: string, b: string): number {
  const pa = a.split('.').map(Number)
  const pb = b.split('.').map(Number)
  if ([...pa, ...pb].some(n => !Number.isFinite(n))) return 0
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0)
    if (d) return d
  }
  return 0
}

// The map server: reused when one of this plugin is answering (an older one is asked to step
// aside), started otherwise. It exits by itself when this worker is gone.
async function ensureServer(orca: OrcaWorkerApi): Promise<void> {
  try {
    const health = await getJson<{ app?: string; version?: string }>('/api/health')
    // 'orca-usage-map': this plugin's server before it was renamed
    if (health.app !== 'ia-usage-map' && health.app !== 'orca-usage-map') {
      view = { ...view, state: 'error', message: `Port ${cfg.port} is taken by another program: change the port in the plugin's settings.` }
      return
    }
    if (health.app === 'ia-usage-map' && (!myVersion || compareVersions(String(health.version ?? '0'), myVersion) >= 0)) return
    await fetch(base() + '/api/shutdown', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Usage-Map': '1' },
      body: '{}',
      signal: AbortSignal.timeout(3000),
    }).catch(() => undefined)
    await new Promise(r => setTimeout(r, 800))
  } catch {
    /* nothing answering: start one */
  }
  if (child && child.exitCode === null) return
  const proc = spawn(process.execPath, [SERVER, '--port', String(cfg.port), '--days', String(cfg.days)], {
    env: serverEnv(),
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  child = proc
  proc.stdout?.on('data', d => orca.log(String(d).trim()))
  proc.stderr?.on('data', d => orca.log(String(d).trim()))
  proc.on('error', err => {
    orca.log(`map server: ${err.message}`)
    view = { ...view, state: 'error', message: 'Could not start the map server.' }
  })
  proc.on('exit', () => {
    if (child === proc) child = null
  })
}

// The server gets only what it needs from the environment, not all of Orca's: where the person's
// home and config folders are, the overrides it documents, and how it was started.
const PASS_ENV = ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'XDG_CONFIG_HOME', 'SystemRoot', 'TMPDIR', 'TEMP', 'TMP', 'LANG', 'TZ',
  'CLAUDE_PROJECTS_DIR', 'GEMINI_SESSIONS_DIR', 'USAGE_MAP_DATA_DIR', 'USAGE_MAP_ORCA_READINGS']
function serverEnv(): Record<string, string> {
  const env: Record<string, string> = {}
  for (const k of PASS_ENV) if (process.env[k]) env[k] = process.env[k] as string
  env.ELECTRON_RUN_AS_NODE = '1' // when this worker runs on Orca's own binary
  env.USAGE_MAP_HOSTNAME = cfg.hostname
  env.USAGE_MAP_PARENT_PID = String(process.pid)
  return env
}

async function refresh(orca: OrcaWorkerApi): Promise<LimitsView> {
  const now = Date.now()
  // on every tick: another Orca may have started an older server since
  await ensureServer(orca)
  try {
    type ServerView = { fetched_at: number | null; stale: boolean; error_text: string | null; providers?: string[]; limits: ServerLimit[] }
    const d = await getJson<ServerView>('/api/limits')
    const limits = d.limits.map(l => limitView(l, now))
    view = {
      state: 'ok',
      message: d.error_text,
      updatedAt: d.fetched_at,
      isStale: d.stale,
      providers: d.providers ?? [...new Set(limits.map(l => l.provider))],
      limits,
      url: pageUrl(),
      raw: d,
    }
  } catch {
    await ensureServer(orca)
    if (view.state !== 'error') view = { ...view, state: 'starting', message: 'Starting the map server…', url: pageUrl() }
  }
  await paint(orca)
  return view
}

async function paint(orca: OrcaWorkerApi): Promise<void> {
  const text = view.state === 'ok' ? statusText(view.limits) || 'Usage: no readings yet' : view.state === 'starting' ? 'Usage …' : 'Usage: unavailable'
  const worst = [...view.limits].sort((a, b) => LIGHT[b.status].rank - LIGHT[a.status].rank)[0]
  const tooltip = (
    view.state !== 'ok'
      ? (view.message ?? 'IA Usage Map')
      : worst
        ? `${worst.label}: ${worst.statusLabel}. ${worst.projection ?? ''}`
        : 'No usage readings yet'
  ).slice(0, 250)
  const sig = JSON.stringify([text, tooltip, view])
  if (sig === lastSig) return
  lastSig = sig
  await orca.host.call('statusBar.update', { id: STATUS_ID, text, icon: 'gauge', tooltip }).catch(() => undefined)
  orca.panels.post('limits.changed', view)
  if (cfg.notify) await notifyWorse(orca)
}

// A notification when a limit gets worse to orange or red, once per limit, window and level.
async function notifyWorse(orca: OrcaWorkerApi): Promise<void> {
  if (view.state !== 'ok' || view.isStale) return
  for (const l of view.limits) {
    const rank = LIGHT[l.status].rank
    if (rank < LIGHT.orange.rank || !l.resetsAt) continue
    const key = `notified:${l.key}:${Math.round(l.resetsAt / 60000)}`
    if (Number((await orca.storage.get(key)) ?? 0) >= rank) continue
    await orca.storage.set(key, rank)
    await orca.host.call('notifications.show', { title: `${l.label}: ${l.statusLabel}`, body: l.projection ?? `${pct0(l.percent)} used.` }).catch(() => undefined)
  }
}

async function pruneNotified(orca: OrcaWorkerApi): Promise<void> {
  const old = Date.now() - 8 * 86400000
  for (const key of await orca.storage.keys()) {
    const m = /^notified:.+:(\d+)$/.exec(key)
    if (m && Number(m[1]) * 60000 < old) await orca.storage.delete(key)
  }
}

// Orca's CLI, to show this plugin's panel (no host call does it from a worker).
function orcaCli(): string {
  const shim = process.env.ORCA_CLI_BIN_DIR ? join(process.env.ORCA_CLI_BIN_DIR, 'orca') : ''
  if (shim && existsSync(shim)) return shim
  const local = join(homedir(), '.local', 'bin', 'orca-ide')
  return existsSync(local) ? local : 'orca'
}
function run(cmd: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) =>
    execFile(cmd, args, { timeout: 15000 }, (err, stdout) => (err ? reject(err) : resolve(String(stdout)))),
  )
}
async function openPanel(): Promise<string> {
  const cli = orcaCli()
  try {
    const list = JSON.parse(await run(cli, ['plugin', 'list', '--json'])) as unknown
    const rows: Array<Record<string, unknown>> = Array.isArray(list) ? list : ((list as { plugins?: Array<Record<string, unknown>> }).plugins ?? [])
    const mine = rows.find(r => String(r.pluginKey ?? r.key ?? '').endsWith('.ia-usage-map') || r.id === 'ia-usage-map')
    const key = String(mine?.pluginKey ?? mine?.key ?? 'local.ia-usage-map')
    await run(cli, ['plugin', 'open', key, '--panel', PANEL_ID, '--json'])
    return 'Usage panel opened.'
  } catch {
    return 'Open the Usage panel from the right sidebar.'
  }
}

export default async function activate(orca: OrcaWorkerApi): Promise<void> {
  await readConfig(orca)
  view = { ...view, url: pageUrl() }
  orca.panels.handle('limits.get', async () => (view.state === 'ok' ? view : await refresh(orca)))
  orca.panels.handle('limits.refresh', async () => refresh(orca))
  orca.panels.handle('limits.setDays', async ({ days, hours }) => {
    const res = await fetch(base() + '/api/active-days', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'X-Usage-Map': '1' },
      body: JSON.stringify({ days, hours: hours ?? null }),
      signal: AbortSignal.timeout(3000),
    })
    if (!res.ok) throw Object.assign(new Error(`The map server refused the days (HTTP ${res.status}).`), { code: 'invalid_params' })
    return refresh(orca)
  })
  orca.commands.register('open', async () => openPanel())
  orca.commands.register('refresh', async () => {
    const v = await refresh(orca)
    return v.state === 'ok' ? statusText(v.limits) || 'No usage readings yet.' : (v.message ?? 'IA Usage Map is starting.')
  })
  orca.settings.onDidChange(() => void readConfig(orca).then(() => refresh(orca)))
  // agents working is when usage moves: refresh then too, at most every 10 s
  let lastEvent = 0
  orca.events.on('agent.status.changed', () => {
    if (Date.now() - lastEvent < 10_000) return
    lastEvent = Date.now()
    void refresh(orca)
  })
  void pruneNotified(orca)
  await refresh(orca)
  timer = setInterval(() => void refresh(orca), TICK_MS)
}

export function deactivate(): void {
  if (timer) clearInterval(timer)
  timer = null
  child?.kill()
  child = null
}
