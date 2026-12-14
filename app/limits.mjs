// Usage limits of every provider and account Orca tracks (the 5-hour window, the
// week, per-model weekly limits...). The main source is the readings Orca keeps
// itself (`orca-usage-readings.json`); readings handed over by the Claude Code
// plugin and, optionally, the Anthropic service Claude Code's `/usage` reads
// are also taken. Every reading is kept as a sample; from the samples the pace
// is measured and the value at each window's reset forecast.
//
// Credential: the Claude Code session token is read on every query (Claude
// Code refreshes it) and sent only to api.anthropic.com. It is never stored,
// logged, returned by the local API or refreshed from here: refreshing it
// would rotate the refresh token and could sign Claude Code out.
import fs from 'fs'
import os from 'os'
import path from 'path'

const ENDPOINT = 'https://api.anthropic.com/api/oauth/usage'
const MIN = 60_000
const HOUR = 60 * MIN
const POLL_MS = 5 * MIN
const MANUAL_GAP_MS = MIN // "Refresh now": at most one query per minute
const MAX_BACKOFF_MS = 30 * MIN
const KEEP_MS = 8 * 24 * HOUR
const STALE_MS = 15 * MIN
const WINDOW_MS = { session: 5 * HOUR, weekly: 7 * 24 * HOUR }
// span the recent pace is measured over (and the minimum for the average
// pace, so a freshly opened window doesn't trigger the forecast)
const RECENT_MS = { session: HOUR, weekly: 24 * HOUR }
// traffic light, on the % forecast at the reset
export const LIGHTS = { yellow: 85, orange: 100, red: 120, redNow: 95 }

const ERRORS = {
  no_credentials: 'Claude Code session not found (~/.claude/.credentials.json).',
  expired: 'The Claude Code session has expired; it will renew itself the next time you use Claude Code.',
  unauthorized: 'Anthropic rejected the Claude Code session; it will be retried once Claude Code renews it.',
  rate_limited: 'Anthropic asked to wait; it will be retried later.',
  network: 'Could not reach Anthropic.',
  bad_response: 'Unexpected response from Anthropic: the service may have changed.',
  orca_missing: "Orca's usage readings were not found: open Orca's usage panel once so it starts recording them.",
}

const PROVIDERS = { claude: 'Claude', codex: 'Codex', gemini: 'Gemini', openai: 'OpenAI', cursor: 'Cursor' }
const providerName = p => PROVIDERS[p] || (p ? p.charAt(0).toUpperCase() + p.slice(1) : '')
const capitalize = s => (s ? s.charAt(0).toUpperCase() + s.slice(1) : s)

function credentialsPath() {
  const base = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude')
  return path.join(base, '.credentials.json')
}

function readToken() {
  let o
  try {
    o = JSON.parse(fs.readFileSync(credentialsPath(), 'utf8')).claudeAiOauth
  } catch {
    return { error: 'no_credentials' }
  }
  if (!o || typeof o.accessToken !== 'string' || !o.accessToken) return { error: 'no_credentials' }
  if (typeof o.expiresAt === 'number' && o.expiresAt <= Date.now()) return { error: 'expired' }
  return { token: o.accessToken }
}

const num = v => (typeof v === 'number' && Number.isFinite(v) ? v : null)
// to the minute: the service sometimes answers 13:29:59.9 instead of 13:30
const when = v => {
  const t = typeof v === 'string' ? Date.parse(v) : NaN
  return Number.isFinite(t) ? Math.round(t / MIN) * MIN : null
}
const scopeName = s => (typeof s === 'string' ? s : s && typeof s.display_name === 'string' ? s.display_name : null)

// A limit's display label, from its key, so labels stored by an earlier
// version (or in another language) never leak through.
function labelOf(l) {
  if (l.provider) {
    const win = l.group === 'session' ? windowName(l.window_ms) : l.model ? `Week · ${capitalize(l.model)}` : 'Week'
    const who = [l.account && l.account !== 'default' ? l.account.slice(0, 12) : null, l.host && l.host !== 'local' ? `@${l.host}` : null]
      .filter(Boolean)
      .join(' ')
    return `${providerName(l.provider)} · ${win}${who ? ` (${who})` : ''}`
  }
  if (l.group === 'session') return '5-hour window'
  const extra = String(l.key).split(':').slice(1)
  return extra.length ? `Week · ${extra.join(' · ')}` : 'Week'
}
const windowName = ms => (ms && ms !== 5 * HOUR ? `${Math.round(ms / HOUR)}-hour window` : '5-hour window')

// Orca's own readings: series keyed `<host>|<provider>|<account>|<window>`, with
// points `[seconds, percent, reset in seconds]`. It is an internal Orca file,
// read as it is: anything that doesn't fit is skipped.
function parseOrcaReadings(raw) {
  const out = []
  const series = raw && typeof raw === 'object' ? raw.series : null
  if (!series || typeof series !== 'object') return out
  for (const [id, s] of Object.entries(series)) {
    const parts = id.split('|')
    const minutes = num(s?.windowMinutes)
    if (parts.length !== 4 || !minutes || minutes <= 0 || !Array.isArray(s.points)) continue
    const [host, provider, account, window] = parts
    const points = s.points
      .filter(p => Array.isArray(p) && num(p[0]) !== null && num(p[1]) !== null)
      .map(p => [p[0] * 1000, p[1], num(p[2]) !== null ? Math.round((p[2] * 1000) / MIN) * MIN : null])
      .sort((a, b) => a[0] - b[0])
    if (!points.length) continue
    const model = /^(.+)Weekly$/.exec(window)?.[1] ?? null
    out.push({
      limit: {
        key: `orca:${id}`,
        group: minutes <= 24 * 60 ? 'session' : 'weekly',
        window_ms: minutes * MIN,
        provider,
        account,
        host,
        window,
        model,
      },
      points,
    })
  }
  return out
}

// Service response → [{key, group, percent, resets_at}]
function normalize(body) {
  if (!body || typeof body !== 'object') return null
  const out = []
  if (Array.isArray(body.limits)) {
    for (const l of body.limits) {
      const group = l && (l.group === 'session' || l.group === 'weekly') ? l.group : null
      const percent = num(l?.percent_precise) ?? num(l?.percent)
      if (!group || percent === null) continue
      const model = scopeName(l.scope?.model)
      const surface = scopeName(l.scope?.surface)
      out.push({
        key: [String(l.kind || group), model, surface].filter(Boolean).join(':'),
        group,
        percent,
        resets_at: when(l.resets_at),
      })
    }
  }
  if (!out.length) {
    // older shape: five_hour / seven_day
    for (const [k, group] of [
      ['five_hour', 'session'],
      ['seven_day', 'weekly'],
    ]) {
      const w = body[k]
      const percent = num(w?.utilization_precise) ?? num(w?.utilization)
      if (percent !== null) out.push({ key: k, group, percent, resets_at: when(w.resets_at) })
    }
  }
  if (!out.length) return null
  return out.sort((a, b) => rankOf(a) - rankOf(b))
}

// Pace and forecast of one limit from its samples. `at` is when the current %
// was measured; the forecast starts from that point.
function project(l, samples, at, now) {
  const L = l.window_ms || WINDOW_MS[l.group]
  const u = l.percent
  if (!l.resets_at) return { status: u >= 100 ? 'blocked' : 'idle' }
  const R = l.resets_at
  // the reading belongs to a window that has already reset: no use for a forecast
  if (now >= R) return { status: 'reset' }
  const S = R - L
  const t = Math.max(at, S)
  const elapsed = t - S
  const remaining = R - t
  // known points of this window: its start (0 %), the samples, and now
  // Usage never goes down within a window: a lower reading is a stale or
  // less precise one (sources round differently), so it is skipped.
  const pts = [[S, 0]]
  for (const s of samples) {
    const v = s.v[l.key]
    if (v && Math.abs(v[1] - R) < 2 * MIN && s.ts > S && s.ts < t && v[0] >= pts[pts.length - 1][1]) pts.push([s.ts, v[0]])
  }
  pts.push([t, Math.max(u, pts[pts.length - 1][1])])
  const valueAt = ts => {
    if (ts <= S) return 0
    for (let i = pts.length - 1; i >= 0; i--) {
      if (pts[i][0] > ts) continue
      const a = pts[i]
      const b = pts[i + 1]
      return b ? a[1] + ((b[1] - a[1]) * (ts - a[0])) / (b[0] - a[0] || 1) : a[1]
    }
    return 0
  }
  const X = l.window_ms ? (l.window_ms <= 24 * HOUR ? HOUR : 24 * HOUR) : RECENT_MS[l.group]
  const rateAvg = u / Math.max(elapsed, X)
  const rateRecent = Math.max(0, (u - valueAt(t - X)) / X)
  // the higher of the two: better to err on the cautious side
  const rate = Math.max(rateAvg, rateRecent)
  const projected = u + rate * remaining
  const capAt = rate > 0 && u < 100 && projected >= 100 ? t + (100 - u) / rate : null
  let status
  if (u >= 100) status = 'blocked'
  else if (u >= LIGHTS.redNow || projected >= LIGHTS.red) status = 'red'
  else if (projected >= LIGHTS.orange) status = 'orange'
  else if (projected >= LIGHTS.yellow) status = 'yellow'
  else status = 'green'
  // at most ~240 points for the chart
  const step = Math.max(1, Math.ceil(pts.length / 240))
  const points = pts.filter((_, i) => i % step === 0 || i === pts.length - 1)
  return {
    status,
    start: S,
    window_ms: L,
    remaining_ms: remaining,
    rate_per_h: rate * HOUR,
    rate_basis: rateRecent > rateAvg ? 'recent' : 'avg',
    recent_ms: X,
    projected,
    cap_at: capAt,
    budget_per_h: remaining > 0 ? (Math.max(0, 100 - u) / remaining) * HOUR : null,
    uniform: (elapsed / L) * 100,
    points,
  }
}

// Readings Claude Code hands to plugins (`$.session.usage().rateLimits`): the
// 5-hour window and the week, no token. Stored under the same keys as the
// service's, so both sources form a single series.
const NATIVE = {
  five_hour: { key: 'session', group: 'session' },
  seven_day: { key: 'weekly_all', group: 'weekly' },
}
function rankOf(l) {
  const provider = l.provider === 'claude' || !l.provider ? 0 : 1
  const kind = l.group === 'session' ? 0 : l.model || (!l.provider && l.key.includes(':')) ? 2 : 1
  return provider * 10 + kind
}

// accountUsage: also query the account service with the Claude Code token
// (adds the per-model limits and keeps updating while Claude Code is idle).
// Without it, only the readings the plugin hands over count.
// orcaReadings: path of Orca's usage readings file, polled for changes.
export function createLimits({ file, onChange = () => {}, accountUsage = false, orcaReadings = null }) {
  let samples = []
  let current = null // {limits: [{key, group, percent, resets_at, at}]}
  let error = null
  let lastTry = 0
  let nextAt = 0
  let delay = POLL_MS
  let timer = null
  let inFlight = null

  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (Array.isArray(raw.samples)) samples = raw.samples.filter(s => s && typeof s.ts === 'number' && s.v)
    if (raw.current && Array.isArray(raw.current.limits))
      current = { limits: raw.current.limits.map(({ label, ...l }) => ({ ...l, at: l.at ?? raw.current.ts })) }
  } catch {
    /* no earlier data */
  }

  function save() {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true })
      const tmp = file + '.tmp'
      fs.writeFileSync(tmp, JSON.stringify({ samples, current }))
      fs.renameSync(tmp, file)
    } catch (e) {
      console.warn('Limits: could not save the history:', e.code || e.message)
    }
  }

  function setError(code) {
    if (code !== error) console.warn(`Limits: ${code ? ERRORS[code] : 'queries working again'}`)
    error = code
  }

  // Takes in readings measured at `ts`: updates the current ones and adds a
  // sample with those that changed (two sessions handing over the same
  // reading don't duplicate the series).
  function record(limits, ts) {
    const byKey = new Map((current?.limits || []).map(l => [l.key, l]))
    const v = {}
    for (const l of limits) {
      const prev = byKey.get(l.key)
      // same window and a lower %: a stale or less precise reading (usage never
      // goes down within a window). It only confirms the data is fresh.
      if (prev && prev.resets_at === l.resets_at && l.percent < prev.percent) {
        byKey.set(l.key, { ...prev, at: ts })
        continue
      }
      byKey.set(l.key, { ...l, at: ts })
      if (!prev || prev.percent !== l.percent || prev.resets_at !== l.resets_at || ts - prev.at >= 4 * MIN)
        v[l.key] = [l.percent, l.resets_at]
    }
    current = { limits: [...byKey.values()].sort((a, b) => rankOf(a) - rankOf(b)) }
    if (Object.keys(v).length) samples.push({ ts, v })
    samples = samples.filter(s => s.ts >= ts - KEEP_MS)
    save()
  }

  async function fetchNow() {
    lastTry = Date.now()
    const { token, error: tokErr } = readToken()
    if (tokErr) {
      setError(tokErr)
      delay = POLL_MS
      return
    }
    let res
    try {
      res = await fetch(ENDPOINT, {
        headers: {
          Authorization: `Bearer ${token}`,
          'anthropic-beta': 'oauth-2025-04-20',
          Accept: 'application/json',
          'User-Agent': 'claude-usage-map',
        },
        signal: AbortSignal.timeout(15_000),
      })
    } catch {
      setError('network')
      delay = Math.min(delay * 2, MAX_BACKOFF_MS)
      return
    }
    if (res.status === 401 || res.status === 403) {
      setError('unauthorized')
      delay = POLL_MS
      return
    }
    if (res.status === 429 || res.status >= 500) {
      setError(res.status === 429 ? 'rate_limited' : 'network')
      delay = Math.min(delay * 2, MAX_BACKOFF_MS)
      return
    }
    let limits = null
    try {
      limits = res.ok ? normalize(await res.json()) : null
    } catch {
      limits = null
    }
    if (!limits) {
      setError('bad_response')
      delay = POLL_MS
      return
    }
    record(limits, Date.now())
    setError(null)
    delay = POLL_MS
  }

  function schedule() {
    clearTimeout(timer)
    nextAt = Date.now() + delay
    timer = setTimeout(() => refresh(), delay)
  }

  // Queries the service now (unless a query is in flight) and schedules the next.
  function refresh({ manual = false } = {}) {
    if (!accountUsage) return Promise.resolve()
    if (inFlight) return inFlight
    if (manual && Date.now() - lastTry < MANUAL_GAP_MS) return Promise.resolve()
    inFlight = fetchNow()
      .catch(() => setError('network'))
      .finally(() => {
        inFlight = null
        schedule()
        onChange()
      })
    return inFlight
  }

  // Orca's readings: every point it kept goes into the history, and the latest
  // point of each series becomes the current value.
  // Orca only adds a point when a value changes, so between changes its latest
  // value still holds: each poll confirms it as of now.
  let orcaMtime = 0
  let orcaLatest = []
  function readOrca() {
    if (!orcaReadings) return
    let st
    try {
      st = fs.statSync(orcaReadings)
    } catch {
      if (!(current?.limits || []).some(l => l.provider)) setError('orca_missing')
      return
    }
    if (st.mtimeMs === orcaMtime) {
      if (orcaLatest.length) record(orcaLatest, Date.now())
      return
    }
    orcaMtime = st.mtimeMs
    let parsed
    try {
      parsed = parseOrcaReadings(JSON.parse(fs.readFileSync(orcaReadings, 'utf8')))
    } catch {
      return // being rewritten: the next poll reads it
    }
    if (!parsed.length) return
    if (error === 'orca_missing') setError(null)
    const known = new Set(samples.flatMap(s => Object.keys(s.v).map(k => `${k}@${s.ts}`)))
    orcaLatest = []
    for (const { limit, points } of parsed) {
      for (const [ts, pct, reset] of points.slice(0, -1))
        if (!known.has(`${limit.key}@${ts}`)) samples.push({ ts, v: { [limit.key]: [pct, reset] } })
      const [ts, pct, reset] = points[points.length - 1]
      const latest = { ...limit, percent: pct, resets_at: reset }
      record([latest], ts)
      orcaLatest.push(latest)
    }
    samples.sort((a, b) => a.ts - b.ts)
    record(orcaLatest, Date.now())
    onChange()
  }
  if (orcaReadings) {
    readOrca()
    setInterval(readOrca, 15_000).unref?.()
  }

  // Readings from Claude Code: [{kind, percentUsed, resetsAt}]. Returns how
  // many were accepted.
  function ingest(readings) {
    if (!Array.isArray(readings)) return 0
    const limits = []
    for (const r of readings.slice(0, 10)) {
      const n = r && NATIVE[r.kind]
      const percent = num(r?.percentUsed)
      if (!n || percent === null || percent < 0 || percent > 1000) continue
      limits.push({ ...n, percent, resets_at: when(r.resetsAt) })
    }
    if (!limits.length) return 0
    record(limits, Date.now())
    onChange()
    return limits.length
  }

  function view() {
    const now = Date.now()
    const limits = current?.limits || []
    const newest = limits.reduce((m, l) => Math.max(m, l.at || 0), 0) || null
    const stale = !newest || now - newest > STALE_MS
    // a service failure only matters when no other source has recent readings
    const shownError = error && (stale || !limits.length) ? error : null
    return {
      fetched_at: newest,
      next_at: accountUsage ? nextAt || null : null,
      stale,
      account_usage: accountUsage,
      error: shownError,
      error_text: shownError ? ERRORS[shownError] : null,
      lights: LIGHTS,
      providers: [...new Set(limits.map(l => l.provider || 'claude'))],
      limits: limits.map(l => ({ ...l, provider: l.provider || 'claude', label: labelOf(l), ...project(l, samples, l.at, now) })),
    }
  }

  return { start: () => refresh(), refresh, ingest, view }
}
