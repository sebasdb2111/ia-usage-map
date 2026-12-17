// The Orca panel: the same limit cards as the map page, in Orca's right sidebar. Inside Orca it
// talks to the plugin's worker through `window.orca`; opened from the map server (/panel.html) it
// reads /api/limits itself, which is how it is previewed while developing.
import { setLang, t } from './i18n.js'
import { daysPicker, el, fmtTok, legendLine, legendOff, limitCard, limitsError, providerName, rel } from './limit-card.js'

const orca = globalThis.orca ?? null
const $ = sel => document.querySelector(sel)
// preview only (outside Orca): ?theme=light|dark, ?lang=en|es and ?provider=<id> pin what it shows
const preview = new URLSearchParams(orca ? '' : location.search)
const PROVIDER_KEY = 'panel.provider'
const CHART_WIDTH = 320 // narrower than the map's 360: larger axis text in a sidebar

let view = null // what the worker last sent: { state, message, url, raw }
let provider = 'all'
let painted = ''

// Orca's language when it is Spanish, English otherwise
const lang = setLang(String(orca?.locale ?? preview.get('lang') ?? navigator.language ?? 'en').toLowerCase().startsWith('es') ? 'es' : 'en')
document.documentElement.lang = lang
for (const [sel, key] of [['#title', 'limits.title'], ['#refresh', 'panel.refresh'], ['#open-map', 'panel.openMap'], ['#foot', 'panel.foot']])
  $(sel).textContent = t(key)
$('#provider').setAttribute('aria-label', t('filter.provider'))
// one legend for every card; the forecast's colour follows each card's status
$('#legend').append(
  el('span', {}, legendLine('stroke:var(--text-primary)'), t('legend.actual')),
  el('span', {}, legendLine('stroke:var(--text-secondary)', '6 4'), t('legend.forecast')),
  el('span', {}, legendLine('stroke:var(--axis)', '1.5 3.5'), t('legend.even')),
)
const legendOffItem = el('span', { hidden: true }, legendOff(), t('legend.off'))
$('#legend').append(legendOffItem)

// The days AI is used on, saved by the map server: weekly forecasts count only these
const days = daysPicker(async (next, hours) => {
  if (orca) return show(await orca.plugin.request('limits.setDays', { days: next, hours }))
  const res = await fetch('/api/active-days', { method: 'PUT', headers: { 'Content-Type': 'application/json', 'X-Usage-Map': '1' }, body: JSON.stringify({ days: next, hours }) })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  await load()
})
$('#days').replaceWith(days.el)

// Theme: Orca puts `light`/`dark` on <html>; the preview follows the system.
const setDark = dark => document.documentElement.classList.toggle('dark', dark)
if (orca) orca.on('theme', ({ colorScheme }) => setDark(colorScheme === 'dark'))
else setDark(preview.has('theme') ? preview.get('theme') === 'dark' : matchMedia('(prefers-color-scheme: dark)').matches)

// Hover tooltip of the charts
const tip = $('#tooltip')
const tooltip = {
  show(evt, build) {
    tip.replaceChildren(...build())
    tip.hidden = false
    const pointer = evt.clientX !== undefined && evt.type !== 'focus'
    const r = pointer ? null : evt.target.getBoundingClientRect()
    const x = pointer ? evt.clientX : r.left + r.width / 2
    const y = pointer ? evt.clientY : r.top
    tip.style.left = Math.max(8, Math.min(window.innerWidth - tip.offsetWidth - 8, x - tip.offsetWidth / 2)) + 'px'
    tip.style.top = (y - tip.offsetHeight - 12 < 8 ? y + 16 : y - tip.offsetHeight - 12) + 'px'
  },
  hide() {
    tip.hidden = true
  },
}

function render(force = false) {
  const d = view?.raw ?? null
  // the age is kept current on every call; the cards only when their data changed
  const age = $('#age')
  age.hidden = !d?.fetched_at
  age.classList.toggle('stale', !!d?.stale)
  age.title = (d?.stale ? t('panel.liveStale') + ' ' : '') + t('panel.liveHint')
  if (d?.fetched_at) $('#age-text').textContent = rel(d.fetched_at)
  const minute = Math.floor(Date.now() / 60000)
  const sig = JSON.stringify([provider, view?.state, d?.stale, d?.error, minute, d?.active_days, d?.active_hours, d?.usage?.by_provider, d?.limits?.map(l => [l.key, l.percent, l.resets_at, l.status, l.points?.length])])
  if (!force && sig === painted) return
  painted = sig

  const note = $('#note')
  const problem = !view ? t('limits.checking') : view.state === 'starting' ? t('panel.starting') : view.state === 'error' ? view.message || t('panel.unavailable') : d ? limitsError(d) : null
  note.hidden = !problem
  note.textContent = problem || ''
  note.classList.toggle('error', view?.state === 'error')


  const providers = d?.providers ?? []
  const select = $('#provider')
  select.hidden = providers.length < 2
  if (!providers.includes(provider)) provider = 'all'
  select.replaceChildren(
    el('option', { value: 'all', text: t('filter.allProviders') }),
    ...providers.map(p => el('option', { value: p, text: providerName(p) })),
  )
  select.value = provider

  const limits = (d?.limits ?? []).filter(l => provider === 'all' || (l.provider || 'claude') === provider)
  tooltip.hide()
  $('#cards').replaceChildren(
    ...(limits.length
      ? limits.map(l => limitCard(l, { stale: d.stale, tip: tooltip, chartWidth: CHART_WIDTH, compact: true }))
      : d && provider !== 'all'
        ? [el('div', { class: 'note', text: t(d.usage?.by_provider?.[provider] ? 'panel.noLimits' : 'limits.noneForProvider', { provider: providerName(provider) }) })]
        : []),
  )
  $('#legend').hidden = !limits.some(l => l.points)
  legendOffItem.hidden = !limits.some(l => l.off?.length)
  // an older map server doesn't know the days
  days.el.hidden = !Array.isArray(d?.active_days)
  days.set(d?.active_days, d?.active_hours ?? null)
  renderUsage(d)
}

// Recent token usage of each provider whose sessions this machine keeps
function renderUsage(d) {
  const rows = Object.entries(d?.usage?.by_provider ?? {}).filter(([p]) => provider === 'all' || p === provider)
  const table = $('#usage')
  table.hidden = !rows.length
  table.replaceChildren(
    el('thead', {}, el('tr', {}, el('th', { scope: 'col', text: t('panel.usage') }), el('th', { scope: 'col', text: t('panel.day') }), el('th', { scope: 'col', text: t('panel.week') }))),
    el('tbody', {}, ...rows.map(([p, u]) => el('tr', {}, el('td', {}, el('span', { class: 'dot', 'aria-hidden': 'true', style: `background:var(--brand-${p}, var(--other))` }), providerName(p)), el('td', { text: fmtTok(u.tokens_24h) }), el('td', { text: fmtTok(u.tokens_7d) })))),
  )
}

const show = v => {
  view = v
  render()
}

// Data: the worker inside Orca, the map server in the preview
async function load(fresh = false) {
  try {
    if (orca) show(await orca.plugin.request(fresh ? 'limits.refresh' : 'limits.get'))
    else {
      const res = await fetch('/api/limits', { cache: 'no-store' })
      show({ state: 'ok', message: null, url: location.origin, raw: await res.json() })
    }
  } catch (err) {
    show({ state: 'error', message: String(err?.message ?? err), url: view?.url ?? '', raw: view?.raw ?? null })
  }
}

const refresh = $('#refresh')
refresh.addEventListener('click', async () => {
  refresh.disabled = true
  await load(true)
  refresh.disabled = false
})
$('#provider').addEventListener('change', e => {
  provider = e.target.value
  void (orca ? orca.storage.set(PROVIDER_KEY, provider) : localStorage.setItem(PROVIDER_KEY, provider))
  render(true)
})
// The map opens in the browser through Orca, which asks the person first; filtered to the
// provider shown here. Where Orca can't open it, the address is shown to copy.
$('#open-map').addEventListener('click', async () => {
  const only = provider === 'all' ? '' : provider
  const url = (orca ? view?.url : location.origin) + (only ? `/?provider=${encodeURIComponent(only)}` : '')
  if (!orca) return void window.open(url, '_blank', 'noopener')
  const res = orca.shell ? await orca.shell.openExternal(url).catch(() => null) : null
  if (!res?.opened && res?.reason !== 'cancelled') {
    const note = $('#note')
    note.hidden = false
    note.classList.remove('error')
    note.textContent = t('panel.openHere', { url })
  }
})

provider = String((orca ? await orca.storage.get(PROVIDER_KEY).catch(() => null) : (preview.get('provider') ?? localStorage.getItem(PROVIDER_KEY))) ?? 'all')
if (orca) orca.plugin.on('limits.changed', show)
await load()
// keeps "checked 12 s ago" current; the preview also polls the server
setInterval(() => (orca ? render() : load()), orca ? 5_000 : 10_000)
