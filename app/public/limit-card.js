// A usage limit's card, shared by the map page and the Orca panel: the traffic
// light, how much is used, the chart (actual usage, the forecast at your pace and
// an even pace up to the limit) and the forecast in words. Every text comes from
// i18n.js through t(); data is always set with textContent, never as HTML.

import { has, locale, t } from './i18n.js'

const SVG_NS = 'http://www.w3.org/2000/svg'

// number formatters for the current language
const formatters = new Map()
function nf(digits) {
  const key = `${locale}|${digits}`
  if (!formatters.has(key)) formatters.set(key, new Intl.NumberFormat(locale, { maximumFractionDigits: digits, useGrouping: 'always' }))
  return formatters.get(key)
}

export function el(tag, props = {}, ...children) {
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
export function svg(tag, attrs = {}, ...children) {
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

// "71.6 M", "14 k": a token count at a glance
export function fmtTok(n) {
  if (n === null || n === undefined) return '—'
  if (n >= 1e9) return t('fmt.billions', { n: nf(n >= 1e10 ? 0 : 1).format(n / 1e9) })
  if (n >= 1e8) return nf(0).format(n / 1e6) + ' M'
  if (n >= 1e6) return nf(1).format(n / 1e6) + ' M'
  if (n >= 1e3) return nf(0).format(n / 1e3) + ' k'
  return nf(0).format(n)
}

// "38 s ago"
export function rel(ts) {
  if (!ts) return '—'
  const s = Math.max(0, Math.round((Date.now() - ts) / 1000))
  if (s < 60) return t('rel.s', { n: s })
  if (s < 3600) return t('rel.min', { n: Math.round(s / 60) })
  if (s < 86400) return t('rel.h', { n: Math.round(s / 3600) })
  return t('rel.d', { n: Math.round(s / 86400) })
}
// limits error from its code; the server's text is the fallback
export function limitsError(L) {
  if (L.error && has('limitErr.' + L.error)) return t('limitErr.' + L.error)
  return L.error_text || null
}

export const LIGHT = {
  green: { icon: '✓', rank: 1 },
  yellow: { icon: '!', rank: 2 },
  orange: { icon: '!', rank: 3 },
  red: { icon: '!!', rank: 4 },
  blocked: { icon: '✕', rank: 5 },
  idle: { icon: '–', rank: 0 },
  reset: { icon: '↻', rank: 0 },
}
export const lightOf = l => (LIGHT[l.status] ? l.status : 'idle')
export const lightLabel = l => t('light.' + lightOf(l))
export const PROVIDER_NAMES = { claude: 'Claude', codex: 'Codex', gemini: 'Gemini', openai: 'OpenAI', cursor: 'Cursor' }
export const providerName = p => PROVIDER_NAMES[p] || (p ? p.charAt(0).toUpperCase() + p.slice(1) : '')
// limit name from its key; the server's label is the fallback
export function limitLabel(l) {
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
export const LIGHT_COLOR = { green: 'var(--good)', yellow: 'var(--warning)', orange: 'var(--serious)', red: 'var(--critical)', blocked: 'var(--critical)' }
export const pct0 = n => t('fmt.pct', { n: nf(0).format(n) })
export function fmtDur(ms) {
  const m = Math.max(0, Math.round(ms / 60000))
  if (m < 60) return t('dur.min', { m })
  const h = Math.floor(m / 60)
  const d = Math.floor(h / 24)
  if (d >= 1) return h % 24 ? t('dur.dh', { d, h: h % 24 }) : t('dur.d', { d })
  return m % 60 ? t('dur.hmin', { h, m: m % 60 }) : t('dur.h', { h })
}
export function fmtWhen(ts) {
  const d = new Date(ts)
  const day = x => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime()
  const diff = Math.round((day(d) - day(new Date())) / 86400000)
  const hm = d.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' })
  if (diff === 0) return t('when.today', { hm })
  if (diff === 1) return t('when.tomorrow', { hm })
  if (diff === -1) return t('when.yesterday', { hm })
  return t('when.other', { day: d.toLocaleDateString(locale, { weekday: 'long' }), hm })
}
// "19:30", "tomorrow 12:00", "Tue 12:00": a time at a glance
export function fmtWhenShort(ts) {
  const d = new Date(ts)
  const day = x => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime()
  const diff = Math.round((day(d) - day(new Date())) / 86400000)
  const hm = d.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' })
  if (diff === 0) return hm
  if (diff === 1) return t('whenShort.tomorrow', { hm })
  return t('whenShort.other', { day: d.toLocaleDateString(locale, { weekday: 'short' }), hm })
}
function fmtAxis(ts, weekly) {
  const d = new Date(ts)
  const hm = d.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' })
  return weekly ? `${d.toLocaleDateString(locale, { weekday: 'short', day: 'numeric' })}, ${hm}` : hm
}
export const fmtRate = (perH, weekly) => (weekly ? t('rate.day', { v: nf(1).format(perH * 24) }) : t('rate.hour', { v: nf(1).format(perH) }))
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

export function projectionText(l) {
  const weekly = l.group === 'weekly'
  if (l.status === 'blocked') return t('proj.blocked', { when: fmtWhen(l.resets_at) })
  const basis = t(`basis.${l.rate_basis === 'recent' ? 'recent' : 'avg'}.${weekly ? 'week' : 'window'}`)
  const rate = fmtRate(l.rate_per_h, weekly)
  if (l.cap_at) return t('proj.cap', { basis, rate, when: fmtWhen(l.cap_at), dur: fmtDur(l.resets_at - l.cap_at) })
  return t('proj.end', { basis, rate, pct: pct0(l.projected) })
}

function limitChart(l, tip, W = 360, H = 124) {
  const weekly = l.group === 'weekly'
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
    tip?.show(evt, () => [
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
    tip?.hide()
  }
  hit.addEventListener('pointerleave', leave)
  hit.addEventListener('blur', leave)
  g.push(hit)
  return svg('svg', { viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': t('chart.aria', { label: limitLabel(l), pct: pct0(u), text: projectionText(l) }) }, ...g)
}

export const legendLine = (style, dash) =>
  svg('svg', { viewBox: '0 0 18 6', 'aria-hidden': 'true' }, svg('line', { x1: 1, y1: 3, x2: 17, y2: 3, style, 'stroke-width': 2, 'stroke-dasharray': dash, 'stroke-linecap': 'round' }))

// One limit's card: traffic light, % used, the chart and the forecast in words.
// `stale` dims it; `tip` ({ show(evt, build), hide() }) draws the chart's hover
// tooltip; `chartWidth` is the chart's drawing width (narrower = larger text).
export function limitCard(l, { stale = false, tip = null, chartWidth = 360, compact = false } = {}) {
  if (compact) return compactCard(l, { stale, tip, chartWidth })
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
      el('div', { class: 'limit-chart' }, limitChart(l, tip, chartWidth)),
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
  return el('article', { class: `limit ${l.status}${stale ? ' stale' : ''}` }, ...kids)
}

// "28.1%/h", "14.5%/day"
const fmtRateShort = (perH, weekly) => (weekly ? t('rateShort.day', { v: nf(1).format(perH * 24) }) : t('rateShort.hour', { v: nf(1).format(perH) }))

// The card at a glance, for a narrow column: the short status, % used with the reset beside it,
// a lower chart, and the forecast and pace in two short lines. The full sentences stay one hover
// away, on those lines. The chart legend is left to the page, drawn once for every card.
function compactCard(l, { stale, tip, chartWidth }) {
  const lt = LIGHT[lightOf(l)]
  const weekly = l.group === 'weekly'
  const kids = [
    el('div', { class: 'limit-h' }, el('h3', { text: limitLabel(l) }), el('span', { class: 'light', title: lightLabel(l) }, el('i', { 'aria-hidden': 'true', text: lt.icon }), t('lightShort.' + lightOf(l)))),
    el(
      'div',
      { class: 'limit-big' },
      el('b', { text: pct0(l.percent) }),
      l.resets_at && l.status !== 'reset'
        ? el('span', { class: 'resets' }, el('span', { text: t('card.resets', { when: fmtWhenShort(l.resets_at) }) }), el('span', { text: t('card.in', { dur: fmtDur(l.resets_at - Date.now()) }) }))
        : el('span', { text: t('limit.used') }),
    ),
  ]
  if (l.points) {
    const fact =
      l.status === 'blocked'
        ? t('card.blocked')
        : l.cap_at
          ? t('card.cap', { when: fmtWhenShort(l.cap_at), dur: fmtDur(l.resets_at - l.cap_at) })
          : t('card.end', { pct: pct0(l.projected) })
    const pace = t('card.pace', { rate: fmtRateShort(l.rate_per_h, weekly) })
    const budget = l.status !== 'blocked' && l.budget_per_h !== null && l.budget_per_h !== undefined ? t('card.budget', { rate: fmtRateShort(l.budget_per_h, weekly) }) : null
    kids.push(
      el('div', { class: 'limit-chart' }, limitChart(l, tip, chartWidth, 92)),
      el('p', { class: 'fact', title: projectionText(l), text: fact }),
      el('p', {
        class: 'muted',
        title: budget ? t('limit.budget', { rate: fmtRate(l.budget_per_h, weekly), pct: pct0(l.uniform) }) : null,
        text: budget ? `${pace} · ${budget}` : pace,
      }),
    )
  } else if (l.status === 'idle') kids.push(el('p', { class: 'muted', text: t('limit.idle') }))
  else if (l.status === 'reset') kids.push(el('p', { class: 'muted', text: t('limit.reset') }))
  return el('article', { class: `limit compact ${l.status}${stale ? ' stale' : ''}` }, ...kids)
}
