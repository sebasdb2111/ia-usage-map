// Claude usage map — client. Any text that comes from the data is rendered with
// textContent: prompts and project names are never interpreted as HTML.
// Every UI string comes from i18n.js through t().

import { LANGS, has, locale, setLang, t, tn } from './i18n.js'

const $ = sel => document.querySelector(sel)
const SVG_NS = 'http://www.w3.org/2000/svg'
const UI_KEY = 'claude-usage-map-ui'

const ui = Object.assign(
  { range: '24h', provider: '', project: '', agent: '', skill: '', model: '', marked: false, tab: 'sessions', sort: {}, notify: false, lang: 'en' },
  JSON.parse(localStorage.getItem(UI_KEY) || '{}'),
)
const saveUi = () => localStorage.setItem(UI_KEY, JSON.stringify(ui))
ui.lang = setLang(ui.lang)

let data = null
let meta = null
let thresholds = null
let serverVersion = 0
let renderedVersion = -1
let lastChange = null
let loading = false
let fetching = false
let pending = false
let drawer = null // {type:'session'|'project', id}
let limitsData = null
let limitRanks = null // status of each limit at the last render, to notify only when it gets worse
let knownAlerts = null
let seedAlerts = false // true from when a load is seen until the first refresh after it finishes
let showTlTable = false
let lastLoadMsg = {} // last live/loading message, to repaint it on a language switch

// ---------------------------------------------------------------------------
// Utilities
// ---------------------------------------------------------------------------
// Number formatters for the current language; rebuilt on a language switch.
let nf0, nf1
function makeFormatters() {
  nf0 = new Intl.NumberFormat(locale, { maximumFractionDigits: 0, useGrouping: 'always' })
  nf1 = new Intl.NumberFormat(locale, { maximumFractionDigits: 1, useGrouping: 'always' })
}
makeFormatters()

function fmtTok(n) {
  if (n === null || n === undefined) return '—'
  if (n >= 1e8) return nf0.format(n / 1e6) + ' M'
  if (n >= 1e6) return nf1.format(n / 1e6) + ' M'
  if (n >= 1e3) return nf0.format(n / 1e3) + ' k'
  return nf0.format(n)
}
const fmtInt = n => (n === null || n === undefined ? '—' : nf0.format(n))
const fmtPct = n => (n === null || n === undefined ? '—' : t('fmt.pct', { n: nf1.format(n) }))
function fmtMin(m) {
  if (!m) return t('dur.min', { m: 0 })
  return m >= 60 ? t('dur.hmin', { h: Math.floor(m / 60), m: m % 60 }) : t('dur.min', { m })
}
function fmtTime(ts) {
  if (!ts) return '—'
  return new Date(ts).toLocaleString(locale, { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })
}
function rel(ts) {
  if (!ts) return '—'
  const s = Math.max(0, Math.round((Date.now() - ts) / 1000))
  if (s < 60) return t('rel.s', { n: s })
  if (s < 3600) return t('rel.min', { n: Math.round(s / 60) })
  if (s < 86400) return t('rel.h', { n: Math.round(s / 3600) })
  return t('rel.d', { n: Math.round(s / 86400) })
}
const color = slot => (slot === null || slot === undefined ? 'var(--other)' : `var(--s${slot})`)

function el(tag, props = {}, ...children) {
  const n = document.createElement(tag)
  for (const [k, v] of Object.entries(props)) {
    if (v === undefined || v === null || v === false) continue
    if (k === 'class') n.className = v
    else if (k === 'text') n.textContent = v
    else if (k === 'style') n.setAttribute('style', v)
    else if (k.startsWith('on')) n.addEventListener(k.slice(2), v)
    else n.setAttribute(k, v === true ? '' : v)
  }
  for (const c of children.flat()) {
    if (c === null || c === undefined || c === false) continue
    n.append(c instanceof Node ? c : document.createTextNode(String(c)))
  }
  return n
}
function svg(tag, attrs = {}, ...children) {
  const n = document.createElementNS(SVG_NS, tag)
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null) continue
    if (k === 'text') n.textContent = v
    else if (k.startsWith('on')) n.addEventListener(k.slice(2), v)
    else n.setAttribute(k, v)
  }
  for (const c of children.flat()) if (c) n.append(c)
  return n
}
const swatch = slot => el('span', { class: 'swatch', style: `background:${color(slot)}` })
const quote = text => t('quote', { text })

// Ids the server sends that the client displays localized.
const MAIN_AGENT = '(main)'
const OTHERS = '__others'
const NO_PROMPT = '__none'
const agentName = id => (id === MAIN_AGENT ? t('agent.main') : id)
const seriesName = s => (s.key === OTHERS ? t('otherProjects') : s.name)
const promptText = p => (p.id === NO_PROMPT ? t('prompt.none') : p.text)
// alert kind from the stable prefix of its id (`session-tokens:…`, `run:…`)
function alertKind(a) {
  const key = 'kind.' + String(a.id).split(':')[0]
  return has(key) ? t(key) : a.kind
}

function toast(msg) {
  const box = $('#toast')
  box.textContent = msg
  box.hidden = false
  clearTimeout(toast.timer)
  toast.timer = setTimeout(() => (box.hidden = true), 2600)
}

async function api(path, opts = {}) {
  const init = { ...opts, headers: { ...(opts.headers || {}) } }
  if (opts.body !== undefined) {
    init.headers['Content-Type'] = 'application/json'
    init.body = JSON.stringify(opts.body)
  }
  if (init.method && init.method !== 'GET') init.headers['X-Usage-Map'] = '1'
  const res = await fetch(path, init)
  const body = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`)
  return body
}

let stateNotes = {}
let lastAlertQuery = null

// ---------------------------------------------------------------------------
// Tooltip
// ---------------------------------------------------------------------------
const tip = $('#tooltip')
function showTip(evt, build) {
  tip.replaceChildren(...build())
  tip.hidden = false
  moveTip(evt)
}
function moveTip(evt) {
  if (tip.hidden) return
  let x, y
  if (evt.clientX !== undefined && evt.type !== 'focus') {
    x = evt.clientX
    y = evt.clientY
  } else {
    const r = evt.target.getBoundingClientRect()
    x = r.left + r.width / 2
    y = r.top
  }
  const w = tip.offsetWidth
  const h = tip.offsetHeight
  tip.style.left = Math.min(window.innerWidth - w - 8, x + 14) + 'px'
  tip.style.top = Math.max(8, y - h - 12) + 'px'
}
const hideTip = () => (tip.hidden = true)
function bindTip(node, build) {
  node.addEventListener('pointerenter', e => showTip(e, build))
  node.addEventListener('pointermove', moveTip)
  node.addEventListener('pointerleave', hideTip)
  node.addEventListener('focus', e => showTip(e, build))
  node.addEventListener('blur', hideTip)
}
const ttRow = (slot, value, label) =>
  el('div', { class: 'tt-row' }, el('span', { class: 'key', style: `background:${color(slot)}` }), el('b', { text: value }), el('span', { text: label }))

// ---------------------------------------------------------------------------
// Data loading
// ---------------------------------------------------------------------------
function query() {
  const p = new URLSearchParams({ range: ui.range })
  for (const k of ['project', 'agent', 'skill', 'model']) if (ui[k]) p.set(k, ui[k])
  return p.toString()
}

// live: automatic refresh. It does not dim the page and redraws only the
// sections whose data changed, keeping the scroll position of the lists.
// Anything the user asks for (filters, notes, "Refresh now") redraws everything.
async function refresh({ live = false } = {}) {
  if (fetching) {
    pending = true
    pendingFull ||= !live
    return
  }
  fetching = true
  lastRefreshAt = Date.now()
  try {
    const [m, d, st, lim] = await Promise.all([
      api('/api/meta'),
      api('/api/summary?' + query()),
      api('/api/state'),
      api('/api/limits'),
    ])
    meta = m
    limitsData = lim
    loading = m.loading
    if (m.loading) seedAlerts = true
    renderLive(m)
    renderLoadBanner(m)
    data = d
    thresholds = st.thresholds
    stateNotes = st.notes || {}
    renderedVersion = d.version
    keepScroll(() => renderAll(live))
    if (drawer) await keepScroll(() => openDrawer(drawer, true))
  } catch (e) {
    toast(t('err.load', { msg: e.message }))
  } finally {
    fetching = false
    if (pending) {
      const full = pendingFull
      pending = false
      pendingFull = false
      setTimeout(() => refresh({ live: !full }), 300)
    }
  }
}

// Keeps the scroll position of the areas that scroll on their own while they
// are redrawn.
const SCROLLERS = ['#alerts', '#table', '#tl-table', '#drawer-body']
function keepScroll(fn) {
  const saved = SCROLLERS.map(sel => [$(sel), $(sel)?.scrollTop ?? 0])
  const restore = () => {
    for (const [node, top] of saved) if (node && node.scrollTop !== top) node.scrollTop = top
  }
  const out = fn()
  if (out && typeof out.then === 'function') return out.finally(restore)
  restore()
  return out
}

// Automatic refresh: at most one every LIVE_EVERY_MS, so that changes show up
// live without feeling like a reload. Right away when the history finishes
// loading. If one is already pending, it is only brought forward.
const LIVE_EVERY_MS = 10000
let lastRefreshAt = 0
let pendingFull = false
let refreshTimer = null
let refreshAt = 0
function scheduleRefresh(urgent = false) {
  const delay = urgent ? 200 : Math.max(300, lastRefreshAt + LIVE_EVERY_MS - Date.now())
  const at = Date.now() + delay
  if (refreshTimer && refreshAt <= at) return
  clearTimeout(refreshTimer)
  refreshAt = at
  refreshTimer = setTimeout(() => {
    refreshTimer = null
    refresh({ live: true })
  }, delay)
}

function connect() {
  const es = new EventSource('/api/events')
  es.addEventListener('update', ev => {
    const msg = JSON.parse(ev.data)
    serverVersion = msg.version
    lastChange = msg.last_change
    const finished = loading && !msg.loading
    loading = msg.loading
    if (msg.loading) seedAlerts = true
    renderLive(msg)
    renderLoadBanner(msg)
    if (serverVersion === renderedVersion) return
    scheduleRefresh(finished)
  })
  es.addEventListener('open', () => renderLive({ loading }))
  es.onerror = () => {
    const live = $('#live')
    live.className = 'live down'
    $('#live-text').textContent = t('live.down')
  }
}

function renderLive(msg = {}) {
  const live = $('#live')
  if (msg.loading || loading) {
    live.className = 'live loading'
    const p = msg.progress || {}
    $('#live-text').textContent = t('live.loading', { done: fmtInt(p.done || 0), total: fmtInt(p.total || 0) })
  } else {
    live.className = 'live ok'
    $('#live-text').textContent = t('live.ok', { when: rel(lastChange) })
  }
}
setInterval(() => {
  if ($('#live').classList.contains('ok')) renderLive({})
}, 1000)

// Load-in-progress banner: the page's data is partial until the load finishes.
function renderLoadBanner(msg = {}) {
  lastLoadMsg = msg
  const banner = $('#load-banner')
  if (!msg.loading) {
    banner.hidden = true
    return
  }
  const p = msg.progress || {}
  const pct = p.total_bytes ? Math.min(100, Math.round(((p.bytes || 0) / p.total_bytes) * 100)) : 0
  banner.hidden = false
  $('#load-text').textContent = p.total
    ? t('load.progress', { done: fmtInt(p.done || 0), total: fmtInt(p.total), pct })
    : t('load.searching')
  $('#load-bar').setAttribute('aria-valuenow', String(pct))
  $('#load-fill').style.width = pct + '%'
}

// ---------------------------------------------------------------------------
// Render
// ---------------------------------------------------------------------------
// Signature of what each section painted last time. On a live refresh, a
// section whose data has not changed is left alone: no flicker, no lost
// tooltip, no dropdown closing on you. The language is part of every signature.
const painted = {}
function changed(section, inputs) {
  const sig = JSON.stringify([ui.lang, inputs])
  if (painted[section] === sig) return false
  painted[section] = sig
  return true
}
const minute = () => Math.floor(Date.now() / 60000)
const limitsSig = () =>
  limitsData && [minute(), ui.provider, limitsData.stale, limitsData.error, limitsData.error_text, limitsData.limits.map(l => [l.key, l.percent, l.resets_at, l.status, l.at])]

function renderAll(live = false) {
  const section = (name, inputs, fn) => {
    if (changed(name, inputs) || !live) fn()
  }
  section('limits', limitsSig(), renderLimits)
  // while a filter dropdown is open, the controls are not rebuilt
  const filterOpen = live && document.activeElement?.closest?.('.filters')
  if (!filterOpen)
    section(
      'controls',
      [[...meta.projects.map(p => p.id)].sort(), meta.agents, meta.skills, meta.models, meta.history_days, providersKnown(), ui.provider, ui.range, ui.project, ui.agent, ui.skill, ui.model, ui.marked, ui.tab],
      renderControls,
    )
  section('kpis', [data.totals, data.filters, data.range, data.agents], renderKpis)
  section('now', data.sessions.filter(s => s.active), renderNow)
  section('alerts', data.alerts, renderAlerts)
  section('timeline', [data.timeline, showTlTable], () => (hideTip(), renderTimeline()))
  section(
    'treemap',
    [ui.marked, data.sessions.map(s => [s.id, s.project, s.tokens, s.active, s.note ?? null, s.last_prompt])],
    () => (hideTip(), renderTreemap()),
  )
  // the table, by the columns the current tab shows
  const def = TABLES[ui.tab]
  section('table', [ui.tab, ui.sort, ui.marked, def.rows().map(r => [def.cols.map(c => r[c.key]), r.note ?? null])], renderTable)
  renderProviderNote()
}

// With a provider other than Claude selected, the usage details are hidden:
// they come from Claude Code transcripts only, for now.
function renderProviderNote() {
  const hidden = usageHidden()
  $('#main').classList.toggle('usage-hidden', hidden)
  const note = $('#provider-note')
  note.hidden = !hidden
  if (hidden) note.textContent = t('provider.onlyClaude', { provider: providerName(ui.provider) })
}

function fillSelect(sel, placeholder, items, value) {
  const node = $(sel)
  node.replaceChildren(el('option', { value: '', text: placeholder }), ...items.map(it => el('option', { value: it.value, text: it.label })))
  if (value && !items.some(it => it.value === value)) node.append(el('option', { value, text: value }))
  node.value = value || ''
}

function renderControls() {
  for (const b of document.querySelectorAll('#ranges button')) b.setAttribute('aria-pressed', String(b.dataset.range === ui.range))
  fillSelect('#f-provider', t('filter.allProviders'), providersKnown().map(p => ({ value: p, label: providerName(p) })), ui.provider)
  fillSelect('#f-project', t('filter.allProjects'), meta.projects.map(p => ({ value: p.id, label: p.name })), ui.project)
  fillSelect('#f-agent', t('filter.allAgents'), meta.agents.map(a => ({ value: a, label: agentName(a) })), ui.agent)
  fillSelect('#f-skill', t('filter.allSkills'), meta.skills.map(s => ({ value: s, label: s })), ui.skill)
  fillSelect('#f-model', t('filter.allModels'), meta.models.map(s => ({ value: s, label: s })), ui.model)
  $('#f-marked').checked = ui.marked
  $('#notify').checked = ui.notify && 'Notification' in window && Notification.permission === 'granted'
  const h = $('#history')
  if (![...h.options].some(o => o.value === String(meta.history_days))) h.append(el('option', { value: meta.history_days }))
  for (const o of h.options) o.textContent = tn('days', Number(o.value))
  h.value = String(meta.history_days)
  for (const b of document.querySelectorAll('#tabs button')) b.setAttribute('aria-selected', String(b.dataset.tab === ui.tab))
}

function tile(label, value, note, cls = '') {
  return el('div', { class: 'tile ' + cls }, el('div', { class: 'label', text: label }), el('div', { class: 'value', text: value }), note ? el('div', { class: 'note', text: note }) : null)
}

function renderKpis() {
  const tot = data.totals
  const main = data.agents.find(a => a.id === MAIN_AGENT)
  const subTok = tot.tokens - (main ? main.tokens : 0)
  const filters = Object.entries(data.filters)
    .filter(([, v]) => v)
    .map(([k, v]) => (k === 'agent' ? agentName(v) : v))
  $('#kpis').replaceChildren(
    tile(t('kpi.tokens.' + data.range), fmtTok(tot.tokens), filters.length ? t('kpi.filtered', { list: filters.join(' · ') }) : t('kpi.io', { in: fmtTok(tot.input), out: fmtTok(tot.output) }), 'hero'),
    tile(t('kpi.cache'), fmtPct(tot.cache_pct), t('kpi.cacheNote')),
    tile(t('kpi.sessions'), fmtInt(tot.sessions), t('kpi.sessionsNote', { n: fmtInt(tot.active_sessions) })),
    tile(t('kpi.human'), fmtInt(tot.human_messages)),
    tile(t('kpi.calls'), fmtInt(tot.calls)),
    tile(t('kpi.subagents'), fmtInt(tot.subagent_runs), tot.tokens ? t('kpi.subagentsNote', { pct: nf1.format((100 * subTok) / tot.tokens) }) : null),
    tile(t('kpi.breaks'), fmtInt(tot.breaks), t('kpi.breaksNote')),
  )
}

function slotOfProject(id) {
  const p = meta.projects.find(x => x.id === id)
  return p ? p.slot : null
}
function projectName(id) {
  const p = meta.projects.find(x => x.id === id)
  return p ? p.name : id || '—'
}

function renderNow() {
  const act = data.sessions.filter(s => s.active).sort((a, b) => b.last - a.last)
  const box = $('#now')
  if (!act.length) {
    box.replaceChildren(el('div', { class: 'empty', text: t('now.empty') }))
    return
  }
  box.replaceChildren(
    ...act.map(s =>
      el(
        'div',
        { class: 'now-card', tabindex: 0, role: 'button', onclick: () => openDrawer({ type: 'session', id: s.id }), onkeydown: e => e.key === 'Enter' && openDrawer({ type: 'session', id: s.id }) },
        el('div', { class: 'proj' }, swatch(slotOfProject(s.project)), el('span', { text: projectName(s.project) })),
        el('div', { class: 'burn', text: t('now.burn', { tok: fmtTok(s.recent_tokens) }) }),
        el('div', { class: 'meta', text: t('now.meta', { id: s.id.slice(0, 8), tok: fmtTok(s.tokens), min: fmtMin(s.active_min), when: rel(s.last) }) }),
        el('div', {}),
        el('div', { class: 'last', text: s.last_prompt ? quote(s.last_prompt) : '' }),
      ),
    ),
  )
}

function renderAlerts() {
  const list = data.alerts
  $('#alerts-count').textContent = list.length ? `(${list.length})` : ''
  const box = $('#alerts')
  if (!list.length) box.replaceChildren(el('div', { class: 'empty', text: t('alerts.empty') }))
  else
    box.replaceChildren(
      ...list.slice(0, 80).map(a =>
        el(
          'div',
          { class: 'alert', tabindex: 0, role: 'button', onclick: () => openDrawer({ type: 'session', id: a.target.id }), onkeydown: e => e.key === 'Enter' && openDrawer({ type: 'session', id: a.target.id }) },
          el('span', { class: 'sev ' + a.severity }, el('i', { text: a.severity === 'critical' ? '!' : '•' }), t(a.severity === 'critical' ? 'sev.critical' : 'sev.warning')),
          el('div', { class: 'what' }, el('div', { text: `${alertKind(a)} · ${a.project}` }), el('div', { class: 'detail', text: a.text ? a.text : t('alerts.session', { id: a.target.id.slice(0, 8) }) })),
          el('div', { class: 'val' }, a.unit === '%' ? fmtPct(a.value) : fmtTok(a.value), el('small', { text: t('alerts.threshold', { v: a.unit === '%' ? fmtPct(a.limit) : fmtTok(a.limit) }) })),
        ),
      ),
    )
  notifyNewAlerts(list)
}

function notifyNewAlerts(list) {
  const ids = new Set(list.map(a => a.id))
  const q = query()
  if (q !== lastAlertQuery) {
    // a different period or filters: what shows up is not new, so no notification
    knownAlerts = null
    lastAlertQuery = q
  }
  // what shows up while the history loads (and on the first refresh after it
  // finishes) is old, not new: it is recorded without notifying
  const quiet = loading || seedAlerts
  if (!loading) seedAlerts = false
  if (knownAlerts && !quiet && ui.notify && 'Notification' in window && Notification.permission === 'granted') {
    for (const a of list) {
      if (knownAlerts.has(a.id)) continue
      new Notification(`${alertKind(a)} · ${a.project}`, {
        body: `${t('alerts.notifyBody', { v: a.unit === '%' ? fmtPct(a.value) : fmtTok(a.value), limit: a.unit === '%' ? fmtPct(a.limit) : fmtTok(a.limit) })}${a.text ? '\n' + a.text.slice(0, 120) : ''}`,
        tag: a.id,
      })
    }
  }
  knownAlerts = new Set([...(knownAlerts || []), ...ids])
}

// --- Usage limits: traffic light for the 5-hour window and the week ---------
// Each status's label is `light.<status>` in i18n.js.
const LIGHT = {
  green: { icon: '✓', rank: 1 },
  yellow: { icon: '!', rank: 2 },
  orange: { icon: '!', rank: 3 },
  red: { icon: '!!', rank: 4 },
  blocked: { icon: '✕', rank: 5 },
  idle: { icon: '–', rank: 0 },
  reset: { icon: '↻', rank: 0 },
}
const lightOf = l => (LIGHT[l.status] ? l.status : 'idle')
const lightLabel = l => t('light.' + lightOf(l))
const PROVIDER_NAMES = { claude: 'Claude', codex: 'Codex', gemini: 'Gemini', openai: 'OpenAI', cursor: 'Cursor' }
const providerName = p => PROVIDER_NAMES[p] || (p ? p.charAt(0).toUpperCase() + p.slice(1) : '')
// providers in the filter: those with limits, plus Claude, whose transcripts feed the usage details
const providersKnown = () => [...new Set(['claude', ...(limitsData?.providers || [])])]
// usage details (tokens, sessions, map) come from Claude Code transcripts only
const usageHidden = () => ui.provider !== '' && ui.provider !== 'claude'
// limit name from its key; the server's label is the fallback
function limitLabel(l) {
  const key = String(l.key || '')
  if (key.startsWith('orca:') && l.provider) {
    const hours = l.window_ms ? Math.round(l.window_ms / 3600000) : 5
    const win =
      l.group === 'session'
        ? hours === 5 ? t('limit.window') : t('limit.windowHours', { h: hours })
        : l.model ? t('limit.weekScoped', { model: l.model.charAt(0).toUpperCase() + l.model.slice(1) }) : t('limit.week')
    const who = l.account && l.account !== 'default' ? ` (${l.account.slice(0, 12)})` : ''
    return `${providerName(l.provider)} · ${win}${who}`
  }
  if (key === 'session' || key === 'five_hour') return t('limit.window')
  if (key === 'weekly_all' || key === 'seven_day') return t('limit.week')
  if (key.startsWith('weekly_scoped:')) return t('limit.weekScoped', { model: key.split(':').slice(1).join(' · ') })
  return l.label || key
}
// limits error from its code; the server's text is the fallback
function limitsError(L) {
  if (L.error && has('limitErr.' + L.error)) return t('limitErr.' + L.error)
  return L.error_text || null
}
const LIGHT_COLOR = { green: 'var(--good)', yellow: 'var(--warning)', orange: 'var(--serious)', red: 'var(--critical)', blocked: 'var(--critical)' }
const pct0 = n => t('fmt.pct', { n: nf0.format(n) })
function fmtDur(ms) {
  const m = Math.max(0, Math.round(ms / 60000))
  if (m < 60) return t('dur.min', { m })
  const h = Math.floor(m / 60)
  const d = Math.floor(h / 24)
  if (d >= 1) return h % 24 ? t('dur.dh', { d, h: h % 24 }) : t('dur.d', { d })
  return m % 60 ? t('dur.hmin', { h, m: m % 60 }) : t('dur.h', { h })
}
function fmtWhen(ts) {
  const d = new Date(ts)
  const day = x => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime()
  const diff = Math.round((day(d) - day(new Date())) / 86400000)
  const hm = d.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' })
  if (diff === 0) return t('when.today', { hm })
  if (diff === 1) return t('when.tomorrow', { hm })
  if (diff === -1) return t('when.yesterday', { hm })
  return t('when.other', { day: d.toLocaleDateString(locale, { weekday: 'long' }), hm })
}
function fmtAxis(ts, weekly) {
  const d = new Date(ts)
  const hm = d.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' })
  return weekly ? `${d.toLocaleDateString(locale, { weekday: 'short', day: 'numeric' })}, ${hm}` : hm
}
const fmtRate = (perH, weekly) => (weekly ? t('rate.day', { v: nf1.format(perH * 24) }) : t('rate.hour', { v: nf1.format(perH) }))
const valueAtPoints = (pts, ts) => {
  if (ts <= pts[0][0]) return pts[0][1]
  for (let i = pts.length - 1; i >= 0; i--) {
    if (pts[i][0] > ts) continue
    const a = pts[i]
    const b = pts[i + 1]
    return b ? a[1] + ((b[1] - a[1]) * (ts - a[0])) / (b[0] - a[0] || 1) : a[1]
  }
  return 0
}

function projectionText(l) {
  const weekly = l.group === 'weekly'
  if (l.status === 'blocked') return t('proj.blocked', { when: fmtWhen(l.resets_at) })
  const basis = t(`basis.${l.rate_basis === 'recent' ? 'recent' : 'avg'}.${weekly ? 'week' : 'window'}`)
  const rate = fmtRate(l.rate_per_h, weekly)
  if (l.cap_at) return t('proj.cap', { basis, rate, when: fmtWhen(l.cap_at), dur: fmtDur(l.resets_at - l.cap_at) })
  return t('proj.end', { basis, rate, pct: pct0(l.projected) })
}

function limitChart(l) {
  const weekly = l.group === 'weekly'
  const W = 360
  const H = 124
  const pad = { l: 34, r: 10, t: 8, b: 20 }
  const S = l.start
  const R = l.resets_at
  const pts = l.points
  const [tNow, u] = pts[pts.length - 1]
  const ratePerMs = l.rate_per_h / 3600000
  const ymax = Math.min(150, Math.max(100, Math.ceil(Math.max(l.projected, u) / 25) * 25))
  const x = ts => pad.l + ((ts - S) / (R - S)) * (W - pad.l - pad.r)
  const y = v => pad.t + (1 - Math.min(v, ymax) / ymax) * (H - pad.t - pad.b)
  const clipId = 'clip-' + l.key.replace(/[^\w-]/g, '_')
  const g = []
  for (const v of [0, 50, 100, 150].filter(v => v <= ymax)) {
    g.push(svg('line', { x1: pad.l, x2: W - pad.r, y1: y(v), y2: y(v), style: `stroke:${v === 100 ? 'var(--text-secondary)' : 'var(--grid)'}`, 'stroke-width': 1, 'stroke-dasharray': v === 100 ? '4 3' : null }))
    g.push(svg('text', { x: pad.l - 6, y: y(v) + 3.5, 'text-anchor': 'end', class: 'axis-text', text: v === 100 ? t('chart.limit') : t('fmt.pct', { n: v }) }))
  }
  g.push(svg('text', { x: pad.l, y: H - 4, class: 'axis-text', text: fmtAxis(S, weekly) }))
  g.push(svg('text', { x: W - pad.r, y: H - 4, 'text-anchor': 'end', class: 'axis-text', text: fmtAxis(R, weekly) }))
  // even pace: from 0 % at the start to 100 % at the reset
  g.push(svg('line', { x1: x(S), y1: y(0), x2: x(R), y2: y(100), style: 'stroke:var(--axis)', 'stroke-width': 1.5, 'stroke-dasharray': '1.5 3.5', 'stroke-linecap': 'round' }))
  const plot = svg('g', { 'clip-path': `url(#${clipId})` })
  // forecast at your pace, from now until the reset
  plot.append(svg('line', { x1: x(tNow), y1: y(u), x2: x(R), y2: y(u + ratePerMs * (R - tNow)), style: 'stroke:var(--lc)', 'stroke-width': 2, 'stroke-dasharray': '6 4', 'stroke-linecap': 'round' }))
  // actual usage
  plot.append(svg('polyline', { points: pts.map(([a, b]) => `${x(a).toFixed(1)},${y(b).toFixed(1)}`).join(' '), fill: 'none', style: 'stroke:var(--text-primary)', 'stroke-width': 2, 'stroke-linejoin': 'round', 'stroke-linecap': 'round' }))
  g.push(svg('defs', {}, svg('clipPath', { id: clipId }, svg('rect', { x: pad.l, y: pad.t - 6, width: W - pad.l - pad.r + 6, height: H - pad.t - pad.b + 6 }))), plot)
  if (l.cap_at) g.push(svg('circle', { cx: x(l.cap_at), cy: y(100), r: 5, style: 'fill:var(--lc);stroke:var(--surface-1)', 'stroke-width': 2 }))
  g.push(svg('circle', { cx: x(tNow), cy: y(u), r: 4.5, style: 'fill:var(--text-primary);stroke:var(--surface-1)', 'stroke-width': 2 }))
  // hover layer: actual or forecast value at the instant under the pointer
  const cross = svg('line', { y1: pad.t, y2: H - pad.b, style: 'stroke:var(--axis);visibility:hidden', 'stroke-width': 1 })
  g.push(cross)
  const hit = svg('rect', { x: pad.l, y: 0, width: W - pad.l - pad.r, height: H - pad.b, fill: 'transparent', tabindex: 0 })
  const tipAt = evt => {
    const box = hit.getBoundingClientRect()
    const frac = evt.clientX !== undefined && evt.type !== 'focus' ? (evt.clientX - box.left) / box.width : (tNow - S) / (R - S)
    const ts = S + Math.min(1, Math.max(0, frac)) * (R - S)
    cross.setAttribute('x1', x(ts))
    cross.setAttribute('x2', x(ts))
    cross.style.visibility = 'visible'
    const past = ts <= tNow
    const v = past ? valueAtPoints(pts, ts) : u + ratePerMs * (ts - tNow)
    showTip(evt, () => [
      el('div', { class: 'tt-title', text: fmtWhen(ts) }),
      el('div', { class: 'tt-row' }, el('span', { class: 'key', style: `background:${past ? 'var(--text-primary)' : LIGHT_COLOR[l.status]}` }), el('b', { text: pct0(v) }), el('span', { text: t(past ? 'chart.actual' : 'chart.forecast') })),
      el('div', { class: 'tt-row' }, el('span', { class: 'key', style: 'background:var(--axis)' }), el('b', { text: pct0(((ts - S) / (R - S)) * 100) }), el('span', { text: t('chart.even') })),
    ])
  }
  hit.addEventListener('pointerenter', tipAt)
  hit.addEventListener('pointermove', tipAt)
  hit.addEventListener('focus', tipAt)
  const leave = () => {
    cross.style.visibility = 'hidden'
    hideTip()
  }
  hit.addEventListener('pointerleave', leave)
  hit.addEventListener('blur', leave)
  g.push(hit)
  return svg('svg', { viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': t('chart.aria', { label: limitLabel(l), pct: pct0(u), text: projectionText(l) }) }, ...g)
}

const legendLine = (style, dash) =>
  svg('svg', { viewBox: '0 0 18 6', 'aria-hidden': 'true' }, svg('line', { x1: 1, y1: 3, x2: 17, y2: 3, style, 'stroke-width': 2, 'stroke-dasharray': dash, 'stroke-linecap': 'round' }))

function limitCard(l) {
  const lt = LIGHT[lightOf(l)]
  const kids = [
    el('div', { class: 'limit-h' }, el('h3', { text: limitLabel(l) }), el('span', { class: 'light' }, el('i', { 'aria-hidden': 'true', text: lt.icon }), lightLabel(l))),
    el(
      'div',
      { class: 'limit-big' },
      el('b', { text: pct0(l.percent) }),
      el('span', { text: l.resets_at && l.status !== 'reset' ? t('limit.usedResets', { when: fmtWhen(l.resets_at), dur: fmtDur(l.resets_at - Date.now()) }) : t('limit.used') }),
    ),
  ]
  if (l.points) {
    kids.push(
      el('div', { class: 'limit-chart' }, limitChart(l)),
      el(
        'div',
        { class: 'limit-legend' },
        el('span', {}, legendLine('stroke:var(--text-primary)'), t('legend.actual')),
        el('span', {}, legendLine('stroke:var(--lc)', '6 4'), t('legend.forecast')),
        el('span', {}, legendLine('stroke:var(--axis)', '1.5 3.5'), t('legend.even')),
      ),
      el('p', { text: projectionText(l) }),
    )
    if (l.status !== 'blocked')
      kids.push(
        el('p', {
          class: 'muted',
          text: t('limit.budget', { rate: fmtRate(l.budget_per_h, l.group === 'weekly'), pct: pct0(l.uniform) }),
        }),
      )
  } else if (l.status === 'idle') kids.push(el('p', { class: 'muted', text: t('limit.idle') }))
  else if (l.status === 'reset') kids.push(el('p', { class: 'muted', text: t('limit.reset') }))
  return el('article', { class: `limit ${l.status}${limitsData.stale ? ' stale' : ''}` }, ...kids)
}

function renderLimits() {
  const L = limitsData
  const box = $('#limits')
  const sub = $('#limits-sub')
  if (!L) return
  const parts = []
  const err = limitsError(L)
  if (L.fetched_at) parts.push(t('limits.fetched', { when: rel(L.fetched_at) }))
  if (err) parts.push(err)
  else if (L.stale && L.fetched_at) parts.push(t('limits.stale'))
  sub.textContent = parts.join(' · ') || t('limits.checking')
  if (!L.limits.length) {
    box.replaceChildren(el('div', { class: 'empty', text: err || t('limits.checking') }))
    return
  }
  const shown = ui.provider ? L.limits.filter(l => (l.provider || 'claude') === ui.provider) : L.limits
  box.replaceChildren(...(shown.length ? shown.map(limitCard) : [el('div', { class: 'empty', text: t('limits.noneForProvider', { provider: providerName(ui.provider) }) })]))
  if (!L.stale) notifyLimits(L.limits)
}

// Browser notification when a limit worsens to orange or red within the same
// window. The first render only records the status.
function notifyLimits(list) {
  const key = l => `${l.key}|${Math.round((l.resets_at || 0) / 60000)}`
  const next = new Map(list.map(l => [key(l), LIGHT[lightOf(l)].rank]))
  if (limitRanks && ui.notify && 'Notification' in window && Notification.permission === 'granted') {
    for (const l of list) {
      const prev = limitRanks.get(key(l))
      const now = next.get(key(l))
      if (prev !== undefined && now >= LIGHT.orange.rank && now > prev)
        new Notification(`${limitLabel(l)}: ${lightLabel(l)}`, { body: projectionText(l), tag: 'limit:' + l.key })
    }
  }
  limitRanks = next
}

// --- Time series: columns stacked by project --------------------------------
function niceMax(v) {
  if (v <= 0) return 1
  const p = Math.pow(10, Math.floor(Math.log10(v)))
  for (const m of [1, 2, 2.5, 5, 10]) if (m * p >= v) return m * p
  return 10 * p
}

function bucketLabel(ts, bucket, long = false) {
  const d = new Date(ts)
  const hm = d.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' })
  const dm = d.toLocaleDateString(locale, { day: '2-digit', month: '2-digit' })
  if (bucket >= 86400000) return long ? d.toLocaleDateString(locale, { weekday: 'short', day: '2-digit', month: '2-digit' }) : dm
  if (bucket >= 6 * 3600000) return `${dm} ${hm}`
  return long ? `${dm} ${hm}` : hm
}

function renderTimeline() {
  const tl = data.timeline
  const vals = tl.values
  const present = tl.series.filter(s => vals.some(v => v.v[s.key]))
  const bucket = t(has('bucket.' + tl.bucket) ? 'bucket.' + tl.bucket : 'bucket.other')
  $('#tl-sub').textContent = t('timeline.sub', { bucket, n: present.filter(s => s.slot !== null).length })
  $('#legend').replaceChildren(...present.map(s => el('span', {}, swatch(s.slot), seriesName(s))))

  const host = $('#timeline')
  const W = Math.max(320, host.clientWidth || 900)
  const H = 260
  const m = { l: 56, r: 12, t: 12, b: 26 }
  const ph = H - m.t - m.b
  const totals = vals.map(v => Object.values(v.v).reduce((a, b) => a + b, 0))
  const max = niceMax(Math.max(0, ...totals))
  const y = v => m.t + ph - (v / max) * ph
  const band = (W - m.l - m.r) / vals.length
  const bw = Math.max(2, Math.min(24, band * 0.7))
  const root = svg('svg', { viewBox: `0 0 ${W} ${H}`, height: H, role: 'img', 'aria-label': t('timeline.aria') })

  for (let i = 0; i <= 4; i++) {
    const v = (max * i) / 4
    const yy = Math.round(y(v)) + 0.5
    root.append(svg('line', { class: i === 0 ? 'baseline' : 'gridline', x1: m.l, x2: W - m.r, y1: yy, y2: yy }))
    root.append(svg('text', { class: 'axis-text', x: m.l - 8, y: yy + 4, 'text-anchor': 'end', text: fmtTok(v) }))
  }
  const every = Math.max(1, Math.ceil(vals.length / Math.max(2, Math.floor((W - m.l) / 90))))
  vals.forEach((v, i) => {
    const x0 = m.l + i * band
    const x = x0 + (band - bw) / 2
    let acc = 0
    const segs = present.filter(s => v.v[s.key] > 0)
    segs.forEach((s, k) => {
      const val = v.v[s.key]
      const yTop = y(acc + val)
      const yBot = y(acc) - (k > 0 ? 2 : 0)
      acc += val
      const h = yBot - yTop
      if (h <= 0.5) return
      const top = k === segs.length - 1
      const r = top ? Math.min(4, h, bw / 2) : 0
      const d = r
        ? `M${x},${yBot}V${yTop + r}Q${x},${yTop} ${x + r},${yTop}H${x + bw - r}Q${x + bw},${yTop} ${x + bw},${yTop + r}V${yBot}Z`
        : `M${x},${yBot}V${yTop}H${x + bw}V${yBot}Z`
      root.append(svg('path', { d, fill: color(s.slot) }))
    })
    if (i % every === 0)
      root.append(svg('text', { class: 'axis-text', x: x0 + band / 2, y: H - 8, 'text-anchor': 'middle', text: bucketLabel(v.t, tl.bucket) }))
    const hit = svg('rect', { class: 'col-hit', x: x0, y: m.t, width: band, height: ph, tabindex: 0, 'aria-label': `${bucketLabel(v.t, tl.bucket, true)}: ${t('tokens', { tok: fmtTok(totals[i]) })}` })
    bindTip(hit, () => [
      el('div', { class: 'tt-title', text: `${bucketLabel(v.t, tl.bucket, true)} · ${t('tokens', { tok: fmtTok(totals[i]) })}` }),
      ...present.filter(s => v.v[s.key]).slice().reverse().map(s => ttRow(s.slot, fmtTok(v.v[s.key]), seriesName(s))),
    ])
    root.append(hit)
  })
  host.replaceChildren(root)

  const tbl = $('#tl-table')
  tbl.hidden = !showTlTable
  $('#tl-table-btn').textContent = t(showTlTable ? 'table.hide' : 'table.show')
  if (showTlTable) {
    tbl.replaceChildren(
      el('table', {},
        el('thead', {}, el('tr', {}, el('th', { text: t('timeline.interval') }), ...present.map(s => el('th', { class: 'num', text: seriesName(s) })), el('th', { class: 'num', text: t('timeline.total') }))),
        el('tbody', {}, ...vals.map((v, i) => el('tr', {}, el('td', { text: bucketLabel(v.t, tl.bucket, true) }), ...present.map(s => el('td', { class: 'num', text: v.v[s.key] ? fmtTok(v.v[s.key]) : '—' })), el('td', { class: 'num', text: fmtTok(totals[i]) })))),
      ),
    )
  }
}

// --- Map (treemap projects → sessions) ---------------------------------------
function squarify(items, x, y, w, h) {
  const out = []
  const total = items.reduce((a, b) => a + b.value, 0)
  if (!total || w <= 0 || h <= 0) return out
  const scale = (w * h) / total
  let rest = items.map(it => ({ it, area: it.value * scale }))
  let row = []
  const worst = (r, side) => {
    if (!r.length) return Infinity
    const s = r.reduce((a, b) => a + b.area, 0)
    const mx = Math.max(...r.map(z => z.area))
    const mn = Math.min(...r.map(z => z.area))
    return Math.max((side * side * mx) / (s * s), (s * s) / (side * side * mn))
  }
  const layout = r => {
    const s = r.reduce((a, b) => a + b.area, 0)
    if (w >= h) {
      const rw = s / h
      let cy = y
      for (const z of r) {
        const ih = z.area / rw
        out.push({ ...z.it, x, y: cy, w: rw, h: ih })
        cy += ih
      }
      x += rw
      w -= rw
    } else {
      const rh = s / w
      let cx = x
      for (const z of r) {
        const iw = z.area / rh
        out.push({ ...z.it, x: cx, y, w: iw, h: rh })
        cx += iw
      }
      y += rh
      h -= rh
    }
  }
  while (rest.length) {
    const side = Math.min(w, h)
    const next = [...row, rest[0]]
    if (!row.length || worst(next, side) <= worst(row, side)) {
      row = next
      rest = rest.slice(1)
    } else {
      layout(row)
      row = []
    }
  }
  if (row.length) layout(row)
  return out
}

function fitText(text, width, px = 6.6) {
  const n = Math.floor(width / px)
  if (n < 3) return ''
  return text.length > n ? text.slice(0, n - 1) + '…' : text
}

function renderTreemap() {
  const host = $('#treemap')
  const W = Math.max(320, host.clientWidth || 900)
  const H = 380
  let sessions = data.sessions.filter(s => s.tokens > 0)
  if (ui.marked) sessions = sessions.filter(s => s.note)
  if (!sessions.length) {
    host.replaceChildren(el('div', { class: 'empty', text: t('map.empty') }))
    return
  }
  const byProj = new Map()
  for (const s of sessions) {
    if (!byProj.has(s.project)) byProj.set(s.project, [])
    byProj.get(s.project).push(s)
  }
  let groups = [...byProj.entries()].map(([p, list]) => ({ key: p, name: projectName(p), slot: slotOfProject(p), list, value: list.reduce((a, b) => a + b.tokens, 0) }))
  groups.sort((a, b) => b.value - a.value)
  if (groups.length > 14) {
    const restList = groups.slice(13).flatMap(g => g.list)
    groups = groups.slice(0, 13)
    groups.push({ key: OTHERS, name: t('otherProjects'), slot: null, list: restList, value: restList.reduce((a, b) => a + b.tokens, 0) })
  }
  const root = svg('svg', { viewBox: `0 0 ${W} ${H}`, height: H, role: 'img', 'aria-label': t('map.aria') })
  for (const g of squarify(groups, 0, 0, W, H)) {
    const gx = g.x + 2
    const gy = g.y + 2
    const gw = g.w - 4
    const gh = g.h - 4
    if (gw < 4 || gh < 4) continue
    const head = gh > 40 && gw > 60 ? 18 : 0
    const grp = svg('g', {})
    grp.append(svg('rect', { x: gx, y: gy, width: gw, height: gh, rx: 4, fill: color(g.slot), 'fill-opacity': 0.08 }))
    if (head) {
      const label = fitText(`${g.name} · ${fmtTok(g.value)}`, gw - 10, 7)
      const txt = svg('text', { class: 'tm-head', x: gx + 6, y: gy + 13, text: label })
      if (g.key !== OTHERS) txt.addEventListener('click', () => openDrawer({ type: 'project', id: g.key }))
      grp.append(txt)
    }
    const cells = squarify(g.list.map(s => ({ s, value: s.tokens })), gx, gy + head, gw, gh - head)
    for (const c of cells) {
      const s = c.s
      const x = c.x + 1
      const yy = c.y + 1
      const w = c.w - 2
      const h = c.h - 2
      if (w < 1 || h < 1) continue
      const slot = slotOfProject(s.project)
      const cell = svg('g', { class: 'tm-session', tabindex: 0, role: 'button', 'aria-label': t('map.cellAria', { project: projectName(s.project), id: s.id.slice(0, 8), tok: fmtTok(s.tokens) }) })
      cell.append(svg('rect', { x, y: yy, width: w, height: h, rx: Math.min(3, w / 2, h / 2), fill: color(slot), 'fill-opacity': 0.32 }))
      if (s.active) cell.append(svg('rect', { class: 'tm-active', x: x + 1, y: yy + 1, width: Math.max(0, w - 2), height: Math.max(0, h - 2), rx: 3 }))
      if (w > 70 && h > 30) {
        cell.append(svg('text', { class: 'tm-label', x: x + 6, y: yy + 15, text: fitText(`${fmtTok(s.tokens)}${s.active ? ' · ' + t('active.tag') : ''}${s.note ? ' ✎' : ''}`, w - 10) }))
        if (h > 46 && s.last_prompt) cell.append(svg('text', { class: 'tm-label dim', x: x + 6, y: yy + 30, text: fitText(s.last_prompt, w - 10) }))
      }
      bindTip(cell, () => [
        el('div', { class: 'tt-title', text: `${t('map.tipTitle', { project: projectName(s.project), id: s.id.slice(0, 8) })}${s.active ? ' · ' + t('active.tag') : ''}` }),
        ttRow(slot, fmtTok(s.tokens), t('map.tipTokens')),
        el('div', { class: 'tt-text', text: t('map.tipText', { cache: fmtPct(s.cache_pct), calls: fmtInt(s.calls), runs: fmtInt(s.subagent_runs), when: rel(s.last) }) }),
        s.last_prompt ? el('div', { class: 'tt-text', text: quote(s.last_prompt.slice(0, 200)) }) : null,
        s.note ? el('div', { class: 'tt-text', text: s.note.mark ? t('note.tipMark', { mark: markLabel(s.note.mark), text: s.note.text || '' }) : t('note.tip', { text: s.note.text || '' }) }) : null,
      ].filter(Boolean))
      cell.addEventListener('click', () => openDrawer({ type: 'session', id: s.id }))
      cell.addEventListener('keydown', e => e.key === 'Enter' && openDrawer({ type: 'session', id: s.id }))
      grp.append(cell)
    }
    root.append(grp)
  }
  host.replaceChildren(root)
}

// --- Tables ----------------------------------------------------------------
// Column labels and hints are i18n keys, translated when the table renders.
const nameCell = (slot, text) => el('span', { class: 'name', title: text }, swatch(slot), el('span', { class: 'nm', text }))
const markChip = note =>
  note ? el('span', { class: `chip ${note.mark || ''} ${note.text ? 'has-note' : ''}`, title: note.text || '', text: note.mark ? markLabel(note.mark) : t('note.chip') }) : ''
// mark ids stored with each note; their labels are `mark.<id>` in i18n.js
const MARKS = ['review', 'important', 'close', 'done']
const markLabel = id => (has('mark.' + id) ? t('mark.' + id) : id)

const TABLES = {
  sessions: {
    rows: () => (ui.marked ? data.sessions.filter(s => s.note) : data.sessions),
    cols: [
      { key: 'project', label: 'col.project', render: r => nameCell(slotOfProject(r.project), projectName(r.project)), sortVal: r => projectName(r.project) },
      { key: 'id', label: 'col.session', render: r => r.id.slice(0, 8) },
      { key: 'active', label: 'col.status', render: r => (r.active ? el('span', { class: 'chip on', text: t('status.active') }) : t('status.inactive')), sortVal: r => (r.active ? 1 : 0) },
      { key: 'note', label: 'col.mark', render: r => markChip(r.note), sortVal: r => (r.note ? r.note.mark || 'z' : '') },
      { key: 'tokens', label: 'col.tokens', num: true, fmt: fmtTok },
      { key: 'cache_pct', label: 'col.cache', num: true, fmt: fmtPct },
      { key: 'calls', label: 'col.calls', num: true, fmt: fmtInt },
      { key: 'subagent_runs', label: 'col.subagents', num: true, fmt: fmtInt },
      { key: 'prompts', label: 'col.messages', num: true, fmt: fmtInt },
      { key: 'active_min', label: 'col.activeTime', num: true, fmt: fmtMin },
      { key: 'last', label: 'col.last', num: true, fmt: rel },
      { key: 'last_prompt', label: 'col.lastPrompt', text: true },
    ],
    click: r => openDrawer({ type: 'session', id: r.id }),
    rowClass: r => (r.active ? 'active-row' : ''),
  },
  projects: {
    rows: () => (ui.marked ? data.projects.filter(p => p.note) : data.projects),
    cols: [
      { key: 'name', label: 'col.project', render: r => nameCell(r.slot, r.name) },
      { key: 'note', label: 'col.mark', render: r => markChip(r.note), sortVal: r => (r.note ? r.note.mark || 'z' : '') },
      { key: 'tokens', label: 'col.tokens', num: true, fmt: fmtTok },
      { key: 'share', label: 'col.share', num: true, sortVal: r => r.tokens, render: r => fmtPct(data.totals.tokens ? (100 * r.tokens) / data.totals.tokens : null) },
      { key: 'cache_pct', label: 'col.cache', num: true, fmt: fmtPct },
      { key: 'sessions', label: 'col.sessions', num: true, fmt: fmtInt },
      { key: 'calls', label: 'col.calls', num: true, fmt: fmtInt },
      { key: 'subagent_runs', label: 'col.subagents', num: true, fmt: fmtInt },
      { key: 'breaks', label: 'col.breaks', num: true, fmt: fmtInt },
    ],
    click: r => openDrawer({ type: 'project', id: r.id }),
  },
  agents: {
    rows: () => data.agents,
    cols: [
      { key: 'id', label: 'col.type', render: r => agentName(r.id) },
      { key: 'tokens', label: 'col.tokens', num: true, fmt: fmtTok },
      { key: 'share', label: 'col.share', num: true, sortVal: r => r.tokens, render: r => fmtPct(data.totals.tokens ? (100 * r.tokens) / data.totals.tokens : null) },
      { key: 'subagent_runs', label: 'col.runs', num: true, fmt: fmtInt },
      { key: 'avg_per_run', label: 'col.avgRun', num: true, fmt: fmtTok },
      { key: 'cache_pct', label: 'col.cache', num: true, fmt: fmtPct },
      { key: 'sessions', label: 'col.sessions', num: true, fmt: fmtInt },
    ],
    click: r => setFilter('agent', r.id),
    hint: 'hint.agents',
  },
  runs: {
    rows: () => data.runs,
    cols: [
      { key: 'type', label: 'col.type' },
      { key: 'description', label: 'col.description', text: true },
      { key: 'project', label: 'col.project', render: r => nameCell(slotOfProject(r.project), projectName(r.project)), sortVal: r => projectName(r.project) },
      { key: 'tokens', label: 'col.tokens', num: true, fmt: fmtTok },
      { key: 'cache_pct', label: 'col.cache', num: true, fmt: fmtPct },
      { key: 'calls', label: 'col.calls', num: true, fmt: fmtInt },
      { key: 'model', label: 'col.model' },
    ],
    click: r => openDrawer({ type: 'session', id: r.session }),
  },
  skills: {
    rows: () => data.skills,
    cols: [
      { key: 'id', label: 'col.skill' },
      { key: 'invocations', label: 'col.invocations', num: true, fmt: fmtInt },
      { key: 'tokens', label: 'col.attributed', num: true, fmt: fmtTok },
      { key: 'calls', label: 'col.calls', num: true, fmt: fmtInt },
      { key: 'cache_pct', label: 'col.cache', num: true, fmt: fmtPct },
      { key: 'sessions', label: 'col.sessions', num: true, fmt: fmtInt },
    ],
    click: r => setFilter('skill', r.id),
    hint: 'hint.skills',
  },
  models: {
    rows: () => data.models,
    cols: [
      { key: 'id', label: 'col.model' },
      { key: 'tokens', label: 'col.tokens', num: true, fmt: fmtTok },
      { key: 'share', label: 'col.share', num: true, sortVal: r => r.tokens, render: r => fmtPct(data.totals.tokens ? (100 * r.tokens) / data.totals.tokens : null) },
      { key: 'output', label: 'col.output', num: true, fmt: fmtTok },
      { key: 'cache_pct', label: 'col.cache', num: true, fmt: fmtPct },
      { key: 'calls', label: 'col.calls', num: true, fmt: fmtInt },
      { key: 'sessions', label: 'col.sessions', num: true, fmt: fmtInt },
    ],
    click: r => setFilter('model', r.id),
    hint: 'hint.models',
  },
  prompts: {
    rows: () => data.prompts,
    cols: [
      { key: 'ts', label: 'col.when', num: true, fmt: fmtTime },
      { key: 'project', label: 'col.project', render: r => nameCell(slotOfProject(r.project), projectName(r.project)), sortVal: r => projectName(r.project) },
      { key: 'text', label: 'col.message', text: true, render: promptText },
      { key: 'tokens', label: 'col.tokens', num: true, fmt: fmtTok },
      { key: 'calls', label: 'col.calls', num: true, fmt: fmtInt },
      { key: 'subagent_runs', label: 'col.subagents', num: true, fmt: fmtInt },
      { key: 'cache_pct', label: 'col.cache', num: true, fmt: fmtPct },
    ],
    click: r => openDrawer({ type: 'session', id: r.session }),
    hint: 'hint.prompts',
  },
  breaks: {
    rows: () => data.breaks,
    cols: [
      { key: 'ts', label: 'col.when', num: true, fmt: fmtTime },
      { key: 'project', label: 'col.project', render: r => nameCell(slotOfProject(r.project), projectName(r.project)), sortVal: r => projectName(r.project) },
      { key: 'agent', label: 'col.where', render: r => (r.agent ? agentName(r.agent) : '—') },
      { key: 'uncached', label: 'col.uncached', num: true, fmt: fmtTok },
      { key: 'total', label: 'col.totalInput', num: true, fmt: fmtTok },
      { key: 'prompt', label: 'col.duringPrompt', text: true },
    ],
    click: r => openDrawer({ type: 'session', id: r.session }),
    hint: 'hint.breaks',
  },
}

function renderTable() {
  const def = TABLES[ui.tab]
  const sort = ui.sort[ui.tab] || { key: def.cols.find(c => c.num)?.key || def.cols[0].key, dir: -1 }
  const col = def.cols.find(c => c.key === sort.key) || def.cols[0]
  const val = r => (col.sortVal ? col.sortVal(r) : r[col.key])
  const rows = [...def.rows()].sort((a, b) => {
    const va = val(a)
    const vb = val(b)
    if (va === vb) return 0
    if (va === null || va === undefined) return 1
    if (vb === null || vb === undefined) return -1
    return (va > vb ? 1 : -1) * sort.dir
  })
  const head = el(
    'tr',
    {},
    def.cols.map(c =>
      el('th', {
        class: c.num ? 'num' : '',
        text: t(c.label),
        tabindex: 0,
        'aria-sort': c.key === sort.key ? (sort.dir > 0 ? 'ascending' : 'descending') : null,
        onclick: () => sortBy(c.key),
        onkeydown: e => e.key === 'Enter' && sortBy(c.key),
      }),
    ),
  )
  const body = rows.map(r =>
    el(
      'tr',
      { class: def.rowClass ? def.rowClass(r) : '', tabindex: 0, onclick: () => def.click(r), onkeydown: e => e.key === 'Enter' && def.click(r) },
      def.cols.map(c => {
        let content
        if (c.render) content = c.render(r)
        else if (c.fmt) content = c.fmt(r[c.key])
        else content = r[c.key] ?? '—'
        if (c.text) return el('td', { class: 'text' }, el('div', { class: 'clip', title: typeof content === 'string' ? content : null }, content || '—'))
        return el('td', { class: c.num ? 'num' : '' }, content)
      }),
    ),
  )
  const extra = ui.tab === 'sessions' && data.sessions_total > data.sessions.length ? t('table.more', { n: data.sessions.length, total: data.sessions_total }) : ''
  const hint = [def.hint && t(def.hint), extra].filter(Boolean).join(' ')
  $('#table').replaceChildren(
    hint ? el('p', { class: 'sub', text: hint, style: 'margin: 0 0 8px' }) : '',
    rows.length ? el('table', {}, el('thead', {}, head), el('tbody', {}, body)) : el('div', { class: 'empty', text: t('table.empty') }),
  )
}

function sortBy(key) {
  const cur = ui.sort[ui.tab]
  ui.sort[ui.tab] = { key, dir: cur && cur.key === key ? -cur.dir : -1 }
  saveUi()
  renderTable()
}

function setFilter(k, v) {
  ui[k] = ui[k] === v ? '' : v
  saveUi()
  refresh()
}

// --- Detail panel ------------------------------------------------------------
let drawerSig = null
async function openDrawer(target, silent = false) {
  if (!silent) drawerSig = null
  drawer = target
  const pane = $('#drawer')
  pane.hidden = false
  if (!silent) $('#drawer-body').replaceChildren()
  if (target.type === 'session') {
    let d
    try {
      d = await api(`/api/session/${encodeURIComponent(target.id)}?range=${ui.range}`)
    } catch (e) {
      if (!silent) toast(t('err.sessionNotFound'))
      return
    }
    if (drawer !== target) return
    const sig = JSON.stringify([d, stateNotes['session:' + target.id]])
    if (silent && sig === drawerSig) return
    drawerSig = sig
    renderSessionDrawer(d, silent)
  } else {
    const sig = JSON.stringify([target.id, data.sessions.filter(s => s.project === target.id), stateNotes['project:' + target.id]])
    if (silent && sig === drawerSig) return
    drawerSig = sig
    renderProjectDrawer(target.id, silent)
  }
}

function closeDrawer() {
  drawer = null
  $('#drawer').hidden = true
}

// The panel body has three slots. On a live update the top and bottom ones are
// rebuilt, but not the note editor if you are using it.
function drawerSlots() {
  const body = $('#drawer-body')
  if (!body.querySelector('#d-top'))
    body.replaceChildren(el('div', { id: 'd-top', class: 'dgrid' }), el('div', { id: 'd-note' }), el('div', { id: 'd-bottom', class: 'dgrid' }))
  return [$('#d-top'), $('#d-note'), $('#d-bottom')]
}
function placeEditor(slot, key, note, silent) {
  const ed = slot.firstChild
  const busy = ed && ed.dataset.key === key && (ed.dirty || ed.contains(document.activeElement))
  if (!(silent && busy)) slot.replaceChildren(noteEditor(key, note))
}

function noteEditor(key, note) {
  const ta = el('textarea', { placeholder: t('note.placeholder') })
  ta.value = note?.text || ''
  const sel = el('select', { 'aria-label': t('note.markAria') }, el('option', { value: '', text: t('note.noMark') }), ...MARKS.map(v => el('option', { value: v, text: markLabel(v) })))
  sel.value = note?.mark || ''
  const save = el('button', {
    type: 'button',
    text: t('note.save'),
    onclick: async () => {
      try {
        await api('/api/note', { method: 'PUT', body: { key, text: ta.value, mark: sel.value || null } })
        toast(t('note.saved'))
        refresh()
      } catch (e) {
        toast(t('err.saveNote', { msg: e.message }))
      }
    },
  })
  const box = el('div', { class: 'note-editor', 'data-key': key }, el('h2', { text: t('note.title') }), ta, el('div', { class: 'row' }, sel, save, note?.updated ? el('span', { class: 'sub', text: t('note.savedAgo', { when: rel(note.updated) }) }) : ''))
  const markDirty = () => (box.dirty = true)
  ta.addEventListener('input', markDirty)
  sel.addEventListener('change', markDirty)
  return box
}

function copyBtn(text) {
  return el('button', {
    type: 'button',
    class: 'ghost',
    text: t('copy'),
    onclick: async () => {
      try {
        await navigator.clipboard.writeText(text)
        toast(t('copied'))
      } catch {
        toast(t('err.copy'))
      }
    },
  })
}

function shQuote(s) {
  return "'" + String(s).replace(/'/g, "'\\''") + "'"
}

function listItems(items, slot) {
  const top = Math.max(1, ...items.map(i => i.tokens || 0))
  return el(
    'div',
    { class: 'list' },
    items.map(i =>
      el(
        'div',
        { class: 'list-item' },
        el('div', {}, el('div', { class: 't', text: i.title }), el('div', { class: 'm', text: i.meta })),
        el('div', { class: 'v', text: fmtTok(i.tokens) }),
        el('div', { class: 'bar-track' }, el('div', { class: 'bar-fill', style: `width:${Math.max(0.5, (100 * (i.tokens || 0)) / top)}%;background:${color(slot)}` })),
      ),
    ),
  )
}

function renderSessionDrawer(d, silent) {
  const body = $('#drawer-body')
  const scroll = body.scrollTop
  const [top, noteSlot, bottom] = drawerSlots()
  $('#drawer-title').replaceChildren(el('span', { class: 'name' }, swatch(d.slot), `${d.project_name} · ${d.id.slice(0, 8)}`))
  const resume = d.cwd ? `cd ${shQuote(d.cwd)} && claude --resume ${d.id}` : `claude --resume ${d.id}`
  const prompts = d.prompts.slice().reverse()
  top.replaceChildren(
    el('div', { class: 'mini-kpis' }, tile(t('col.tokens'), fmtTok(d.totals.tokens)), tile(t('col.cache'), fmtPct(d.totals.cache_pct)), tile(t('col.calls'), fmtInt(d.totals.calls)), tile(t('col.subagents'), fmtInt(d.totals.subagent_runs))),
    el(
      'dl',
      { class: 'dl' },
      el('dt', { text: t('col.status') }), el('dd', {}, d.active ? el('span', { class: 'chip on', text: t('status.active') }) : t('status.inactive')),
      el('dt', { text: t('col.session') }), el('dd', { text: d.id }),
      el('dt', { text: t('drawer.folder') }), el('dd', { text: d.cwd || '—' }),
      el('dt', { text: t('drawer.started') }), el('dd', { text: fmtTime(d.first) }),
      el('dt', { text: t('col.last') }), el('dd', { text: `${fmtTime(d.last)} (${rel(d.last)})` }),
      el('dt', { text: t('col.activeTime') }), el('dd', { text: t('drawer.inPeriod', { min: fmtMin(d.active_min) }) }),
      el('dt', { text: t('drawer.models') }), el('dd', { text: d.models.map(m => `${m.id} (${fmtTok(m.tokens)})`).join(' · ') || '—' }),
    ),
    el('div', {}, el('h2', { text: t('drawer.resume') }), el('p', { class: 'sub', text: t('drawer.resumeSub') }), el('div', { class: 'cmd' }, el('code', { text: resume }), copyBtn(resume))),
  )
  placeEditor(noteSlot, 'session:' + d.id, stateNotes['session:' + d.id], silent)
  bottom.replaceChildren(
    el('div', {}, el('h2', { text: t('drawer.messages', { n: d.prompts.length }) }), el('p', { class: 'sub', text: t('drawer.messagesSub') }),
      listItems(prompts.map(p => ({ title: promptText(p), meta: t('drawer.promptMeta', { when: fmtTime(p.ts), calls: fmtInt(p.calls), runs: fmtInt(p.subagent_runs) }), tokens: p.tokens })), d.slot)),
    d.runs.length
      ? el('div', {}, el('h2', { text: t('drawer.subagents', { n: d.runs.length }) }),
          listItems(d.runs.map(r => ({ title: `${r.type}${r.description ? ' · ' + r.description : ''}`, meta: `${t('drawer.runMeta', { model: r.model || t('drawer.unknownModel'), calls: fmtInt(r.calls), cache: fmtPct(r.cache_pct) })}${r.prompt ? ' · ' + quote(r.prompt.slice(0, 80)) : ''}`, tokens: r.tokens })), d.slot))
      : '',
  )
  if (silent) body.scrollTop = scroll
}

function renderProjectDrawer(id, silent) {
  const body = $('#drawer-body')
  const scroll = body.scrollTop
  const [top, noteSlot, bottom] = drawerSlots()
  const p = data.projects.find(x => x.id === id)
  const slot = slotOfProject(id)
  $('#drawer-title').replaceChildren(el('span', { class: 'name' }, swatch(slot), projectName(id)))
  const sessions = data.sessions.filter(s => s.project === id)
  top.replaceChildren(
    p
      ? el('div', { class: 'mini-kpis' }, tile(t('col.tokens'), fmtTok(p.tokens)), tile(t('col.cache'), fmtPct(p.cache_pct)), tile(t('col.sessions'), fmtInt(p.sessions)), tile(t('col.subagents'), fmtInt(p.subagent_runs)))
      : el('div', { class: 'empty', text: t('drawer.noUsage') }),
    el('div', { class: 'row' }, el('button', { type: 'button', text: t(ui.project === id ? 'drawer.unfilter' : 'drawer.filter'), onclick: () => setFilter('project', id) })),
  )
  placeEditor(noteSlot, 'project:' + id, stateNotes['project:' + id], silent)
  bottom.replaceChildren(
    el('div', {}, el('h2', { text: t('drawer.sessions', { n: sessions.length }) }),
      el('div', { class: 'list' }, sessions.map(s =>
        el('div', { class: 'list-item', tabindex: 0, role: 'button', style: 'cursor:pointer', onclick: () => openDrawer({ type: 'session', id: s.id }), onkeydown: e => e.key === 'Enter' && openDrawer({ type: 'session', id: s.id }) },
          el('div', {}, el('div', { class: 't', text: `${s.id.slice(0, 8)}${s.active ? ' · ' + t('active.tag') : ''}` }), el('div', { class: 'm', text: `${rel(s.last)} · ${s.last_prompt ? quote(s.last_prompt.slice(0, 90)) : ''}` })),
          el('div', { class: 'v', text: fmtTok(s.tokens) }),
        ),
      )),
    ),
  )
  if (silent) body.scrollTop = scroll
}

// --- Thresholds --------------------------------------------------------------
const TOKEN_KEYS = ['sessionTokens', 'promptTokens', 'subagentRunTokens', 'burn10min']
function openThresholds() {
  const f = $('#form-thresholds')
  for (const k of TOKEN_KEYS) f.elements[k].value = thresholds[k] ? thresholds[k] / 1e6 : 0
  f.elements.minCachePct.value = thresholds.minCachePct || 0
  $('#dlg-thresholds').showModal()
}
async function saveThresholds(e) {
  e.preventDefault()
  const f = $('#form-thresholds')
  const body = {}
  for (const k of TOKEN_KEYS) body[k] = Math.round(Number(f.elements[k].value || 0) * 1e6)
  body.minCachePct = Number(f.elements.minCachePct.value || 0)
  try {
    await api('/api/thresholds', { method: 'PUT', body })
    $('#dlg-thresholds').close()
    toast(t('thr.saved'))
    knownAlerts = null
    refresh()
  } catch (err) {
    toast(t('err.saveThresholds', { msg: err.message }))
  }
}

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------
for (const b of document.querySelectorAll('#ranges button'))
  b.addEventListener('click', () => {
    ui.range = b.dataset.range
    saveUi()
    refresh()
  })
for (const [sel, key] of [['#f-provider', 'provider'], ['#f-project', 'project'], ['#f-agent', 'agent'], ['#f-skill', 'skill'], ['#f-model', 'model']])
  $(sel).addEventListener('change', e => {
    ui[key] = e.target.value
    saveUi()
    refresh()
  })
$('#f-marked').addEventListener('change', e => {
  ui.marked = e.target.checked
  saveUi()
  renderTreemap()
  renderTable()
})
$('#btn-clear').addEventListener('click', () => {
  Object.assign(ui, { provider: '', project: '', agent: '', skill: '', model: '', marked: false })
  saveUi()
  refresh()
})
for (const b of document.querySelectorAll('#tabs button'))
  b.addEventListener('click', () => {
    ui.tab = b.dataset.tab
    saveUi()
    renderControls()
    renderTable()
  })
$('#btn-refresh').addEventListener('click', async () => {
  try {
    await api('/api/rescan', { method: 'POST', body: {} })
    await refresh()
    toast(t('refreshed'))
  } catch (e) {
    toast(t('err.refresh', { msg: e.message }))
  }
})
$('#history').addEventListener('change', async e => {
  const days = Number(e.target.value)
  try {
    await api('/api/history', { method: 'POST', body: { days } })
    loading = true
    seedAlerts = true
    renderLive({ loading: true, progress: { done: 0, total: 0 } })
    renderLoadBanner({ loading: true, progress: { done: 0, total: 0 } })
    toast(tn('history.reloading', days))
  } catch (err) {
    toast(t('err.history', { msg: err.message }))
  }
})
$('#btn-thresholds').addEventListener('click', openThresholds)
$('#thr-cancel').addEventListener('click', () => $('#dlg-thresholds').close())
$('#form-thresholds').addEventListener('submit', saveThresholds)
$('#notify').addEventListener('change', async e => {
  if (e.target.checked) {
    if (!('Notification' in window)) {
      toast(t('notify.unsupported'))
      e.target.checked = false
      return
    }
    const perm = await Notification.requestPermission()
    ui.notify = perm === 'granted'
    e.target.checked = ui.notify
    if (!ui.notify) toast(t('notify.denied'))
  } else ui.notify = false
  saveUi()
})
$('#tl-table-btn').addEventListener('click', () => {
  showTlTable = !showTlTable
  renderTimeline()
})
$('#drawer-close').addEventListener('click', closeDrawer)
$('#lang').addEventListener('change', e => {
  ui.lang = setLang(e.target.value)
  saveUi()
  applyLang()
})
document.addEventListener('keydown', e => {
  if (e.key === 'Escape' && !$('#drawer').hidden && !$('#dlg-thresholds').open) closeDrawer()
})
let resizeTimer = null
window.addEventListener('resize', () => {
  clearTimeout(resizeTimer)
  resizeTimer = setTimeout(() => {
    if (data) {
      renderTimeline()
      renderTreemap()
    }
  }, 150)
})

// limits are re-read every minute even without activity: countdown and new samples
setInterval(async () => {
  try {
    limitsData = await api('/api/limits')
    if (changed('limits', limitsSig())) renderLimits()
  } catch {
    /* the "Live" indicator already shows when the server does not respond */
  }
}, 60000)

// ---------------------------------------------------------------------------
// Language
// ---------------------------------------------------------------------------
// Static texts in index.html: data-i18n="key" sets the text (with
// data-i18n-n="<n>", the plural form of key), and
// data-i18n-attr="attr:key;attr:key" sets attributes.
function applyStatic() {
  document.documentElement.lang = ui.lang
  for (const node of document.querySelectorAll('[data-i18n]')) {
    const n = node.dataset.i18nN
    node.textContent = n === undefined ? t(node.dataset.i18n) : tn(node.dataset.i18n, Number(n))
  }
  for (const node of document.querySelectorAll('[data-i18n-attr]'))
    for (const pair of node.dataset.i18nAttr.split(';')) {
      const [attr, key] = pair.split(':').map(s => s.trim())
      if (attr && key) node.setAttribute(attr, t(key))
    }
}

// Repaints everything in the current language: formatters, static texts,
// every section (not only the changed ones) and the open panel.
function applyLang() {
  makeFormatters()
  applyStatic()
  hideTip()
  const live = $('#live')
  if (live.classList.contains('down')) $('#live-text').textContent = t('live.down')
  else if (live.classList.contains('ok') || live.classList.contains('loading')) renderLive(lastLoadMsg)
  renderLoadBanner(lastLoadMsg)
  if (data && meta) keepScroll(() => renderAll(false))
  else if (limitsData) renderLimits()
  if (drawer) {
    drawerSig = null
    keepScroll(() => openDrawer(drawer, true))
  }
}

$('#lang').replaceChildren(...Object.entries(LANGS).map(([code, l]) => el('option', { value: code, text: l.name })))
$('#lang').value = ui.lang
applyStatic()

connect()
refresh()
