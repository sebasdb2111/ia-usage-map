// Usage limits of every provider and account Orca tracks (the 5-hour window, the
// week, per-model weekly limits...), from the readings Orca keeps itself
// (`orca-usage-readings.json`). Every reading is kept as a sample; from the
// samples the pace is measured and the value at each window's reset forecast.
// Nothing here reads a credential or talks to the network: the only file read
// is Orca's readings, the only one written is this plugin's own history.
import fs from 'node:fs'
import path from 'node:path'

const MIN = 60_000
const HOUR = 60 * MIN
const KEEP_MS = 8 * 24 * HOUR
const STALE_MS = 15 * MIN
const WINDOW_MS = { session: 5 * HOUR, weekly: 7 * 24 * HOUR }
// span the recent pace is measured over (and the minimum for the average
// pace, so a freshly opened window doesn't trigger the forecast)
const RECENT_MS = { session: HOUR, weekly: 24 * HOUR }
// traffic light, on the % forecast at the reset
export const LIGHTS = { yellow: 85, orange: 100, red: 120, redNow: 95 }

// When AI is used: the days of the week, as JS weekdays (0 Sunday … 6 Saturday), and optionally
// each one's hours, [from, to) in minutes after local midnight. Weekly forecasts count only that
// time; the rest stays flat. Every hour of every day by default.
export const ALL_DAYS = [0, 1, 2, 3, 4, 5, 6]
const FULL_DAY = [0, 24 * 60]
export const EVERY_HOUR = { days: ALL_DAYS, hours: null }
export function normalizeDays(days) {
  const set = [...new Set(Array.isArray(days) ? days : [])].filter(d => Number.isInteger(d) && d >= 0 && d <= 6).sort()
  return set.length ? set : ALL_DAYS
}
const validHours = v => Array.isArray(v) && Number.isInteger(v[0]) && Number.isInteger(v[1]) && v[0] >= 0 && v[1] <= 24 * 60 && v[0] < v[1]
// `hours` of a day that is used and has none, or bad ones: the whole day. null when every used
// day is whole.
export function normalizeSchedule({ days, hours } = {}) {
  const d = normalizeDays(days)
  if (!hours || typeof hours !== 'object') return { days: d, hours: null }
  const h = Object.fromEntries(d.map(day => [day, validHours(hours[day]) ? [hours[day][0], hours[day][1]] : FULL_DAY]))
  return { days: d, hours: d.every(day => h[day][0] === 0 && h[day][1] === 24 * 60) ? null : h }
}
const everyHour = s => s.days.length === 7 && !s.hours
// the average time counted in a day of use
export const dayOfUseMs = s =>
  s.hours ? (s.days.reduce((sum, d) => sum + s.hours[d][1] - s.hours[d][0], 0) / s.days.length) * MIN : 24 * HOUR

// [a, b) cut at local midnights and at each day's hours into [from, to, counts] pieces
// (DST-safe: every boundary comes from the calendar, not from adding hours). `schedule` null:
// one piece, every hour counts.
function spans(a, b, schedule) {
  if (!schedule) return b > a ? [[a, b, true]] : []
  const out = []
  const piece = (from, to, on) => {
    from = Math.max(a, from)
    to = Math.min(b, to)
    if (to <= from) return
    const last = out[out.length - 1]
    if (last && last[2] === on && last[1] === from) last[1] = to
    else out.push([from, to, on])
  }
  const d0 = new Date(a)
  for (let d = new Date(d0.getFullYear(), d0.getMonth(), d0.getDate()); d.getTime() < b; ) {
    const next = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1)
    const used = schedule.days.includes(d.getDay())
    const [h0, h1] = used ? (schedule.hours?.[d.getDay()] ?? FULL_DAY) : [0, 0]
    const at = min => new Date(d.getFullYear(), d.getMonth(), d.getDate(), 0, min).getTime()
    piece(d.getTime(), at(h0), false)
    piece(at(h0), at(h1), used)
    piece(at(h1), next.getTime(), false)
    d = next
  }
  return out
}
// the instant `ms` of counted time before `t` (looks back two weeks at most)
function rewind(t, ms, schedule) {
  if (!schedule) return t - ms
  const back = spans(t - 14 * 24 * HOUR, t, schedule)
  for (let i = back.length - 1; i >= 0; i--) {
    const [from, to, on] = back[i]
    if (!on) continue
    if (to - from >= ms) return to - ms
    ms -= to - from
  }
  return t - 14 * 24 * HOUR
}
// the instant `ms` of counted time after `t`, within the pieces `cut`
function advance(t, ms, cut) {
  for (const [from, to, on] of cut) {
    if (!on || to <= t) continue
    const a = Math.max(from, t)
    if (a + ms <= to) return a + ms
    ms -= to - a
  }
  return null
}

const ERRORS = {
  orca_missing: "Orca's usage readings were not found: open Orca's usage panel once so it starts recording them.",
}

const PROVIDERS = { claude: 'Claude', codex: 'Codex', gemini: 'Gemini', openai: 'OpenAI', cursor: 'Cursor' }
const providerName = p => PROVIDERS[p] || (p ? p.charAt(0).toUpperCase() + p.slice(1) : '')
const capitalize = s => (s ? s.charAt(0).toUpperCase() + s.slice(1) : s)

const num = v => (typeof v === 'number' && Number.isFinite(v) ? v : null)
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



// Pace and forecast of one limit from its samples. `at` is when the current %
// was measured; the forecast starts from that point. `schedule`: the time a weekly limit counts
// (its pace is per counted hour, its recent pace over the last day of use); the 5-hour window
// counts every hour.
export function project(l, samples, at, now, schedule = EVERY_HOUR) {
  const L = l.window_ms || WINDOW_MS[l.group]
  const u = l.percent
  if (!l.resets_at) return { status: u >= 100 ? 'blocked' : 'idle' }
  const R = l.resets_at
  // the reading belongs to a window that has already reset: no use for a forecast
  if (now >= R) return { status: 'reset' }
  const S = R - L
  const t = Math.max(at, S)
  const weekly = l.group === 'weekly'
  const sched = weekly && !everyHour(schedule) ? schedule : null
  const dayMs = dayOfUseMs(sched ?? EVERY_HOUR)
  const cut = spans(S, R, sched)
  const counted = (a, b) => cut.reduce((sum, [from, to, on]) => sum + (on ? Math.max(0, Math.min(b, to) - Math.max(a, from)) : 0), 0)
  const elapsed = counted(S, t)
  const remaining = counted(t, R)
  const total = counted(S, R) || L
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
  const X = l.window_ms ? (l.window_ms <= 24 * HOUR ? HOUR : dayMs) : weekly ? dayMs : RECENT_MS[l.group]
  const rateAvg = u / Math.max(elapsed, X)
  const rateRecent = Math.max(0, (u - valueAt(rewind(t, X, sched))) / X)
  // the higher of the two: better to err on the cautious side
  const rate = Math.max(rateAvg, rateRecent)
  const projected = u + rate * remaining
  const capAt = rate > 0 && u < 100 && projected >= 100 ? (advance(t, (100 - u) / rate, cut) ?? R) : null
  let status
  if (u >= 100) status = 'blocked'
  else if (u >= LIGHTS.redNow || projected >= LIGHTS.red) status = 'red'
  else if (projected >= LIGHTS.orange) status = 'orange'
  else if (projected >= LIGHTS.yellow) status = 'yellow'
  else status = 'green'
  // at most ~240 points for the chart
  const step = Math.max(1, Math.ceil(pts.length / 240))
  const points = pts.filter((_, i) => i % step === 0 || i === pts.length - 1)
  // the chart's even pace and forecast: both stay flat over the days that don't count
  const even = [[S, 0]]
  const forecast = [[t, u]]
  let done = 0
  let ahead = u
  for (const [from, to, on] of cut) {
    if (on) done += to - from
    even.push([to, (done / total) * 100])
    if (to <= t) continue
    if (on) ahead += rate * (to - Math.max(from, t))
    forecast.push([to, ahead])
  }
  return {
    status,
    start: S,
    window_ms: L,
    remaining_ms: R - t,
    rate_per_h: rate * HOUR,
    rate_basis: rateRecent > rateAvg ? 'recent' : 'avg',
    recent_ms: X,
    // the weekly pace reads per day of use: this long
    day_ms: weekly ? dayMs : undefined,
    projected,
    cap_at: capAt,
    budget_per_h: remaining > 0 ? (Math.max(0, 100 - u) / remaining) * HOUR : null,
    uniform: (elapsed / total) * 100,
    points,
    even,
    forecast,
    off: cut.filter(c => !c[2]).map(([from, to]) => [from, to]),
  }
}

function rankOf(l) {
  const provider = l.provider === 'claude' || !l.provider ? 0 : 1
  const kind = l.group === 'session' ? 0 : l.model || (!l.provider && l.key.includes(':')) ? 2 : 1
  return provider * 10 + kind
}

// orcaReadings: path of Orca's usage readings file, polled for changes.
// schedule: a getter of the time weekly limits count (normalizeSchedule).
export function createLimits({ file, onChange = () => {}, orcaReadings = null, schedule = () => EVERY_HOUR }) {
  let samples = []
  let current = null // {limits: [{key, group, percent, resets_at, at}]}
  let error = null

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



  // "Refresh now": reads Orca's readings again, even if the file looks unchanged.
  function refresh() {
    orcaMtime = 0
    readOrca()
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


  function view() {
    const now = Date.now()
    const limits = current?.limits || []
    const newest = limits.reduce((m, l) => Math.max(m, l.at || 0), 0) || null
    const stale = !newest || now - newest > STALE_MS
    const sched = schedule()
    // a problem only matters when there are no recent readings
    const shownError = error && (stale || !limits.length) ? error : null
    return {
      fetched_at: newest,
      stale,
      error: shownError,
      error_text: shownError ? ERRORS[shownError] : null,
      lights: LIGHTS,
      active_days: sched.days,
      active_hours: sched.hours,
      providers: [...new Set(limits.map(l => l.provider || 'claude'))],
      limits: limits.map(l => ({ ...l, provider: l.provider || 'claude', label: labelOf(l), ...project(l, samples, l.at, now, sched) })),
    }
  }

  return { refresh, view }
}
