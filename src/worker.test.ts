// The worker's wording, without starting a map server.
import { assert, test } from 'orca/testing'
import { fmtDur, limitView, statusText, type ServerLimit } from './worker'

const NOW = new Date(2026, 11, 14, 15, 0).getTime()
const H = 3600000

const weekly: ServerLimit = {
  key: 'orca:local|claude|default|weekly',
  group: 'weekly',
  label: 'Claude · Week',
  provider: 'claude',
  percent: 81,
  resets_at: NOW + 21 * H,
  status: 'orange',
  projected: 112,
  cap_at: NOW + 18 * H,
  rate_per_h: 0.63,
  rate_basis: 'recent',
  budget_per_h: 0.9,
}

test('words a limit that will hit the cap', () => {
  const v = limitView(weekly, NOW)
  assert.equal(v.statusLabel, 'Will hit the limit')
  assert.equal(v.short, 'week')
  assert.equal(v.isMain, true)
  assert.match(v.projection ?? '', /^At your last 24 h pace \(15\.1% per day\) you would hit the limit tomorrow at 09:00, 3 h before the reset\.$/)
  assert.match(v.budget ?? '', /at most 21\.6% per day/)
})

test('status bar shows the main limits and any per-model one that needs attention', () => {
  const session = limitView({ ...weekly, key: 'orca:local|claude|default|session', group: 'session', label: 'Claude · 5-hour window', window_ms: 5 * H, percent: 13, status: 'green', cap_at: null }, NOW)
  const fable = limitView({ ...weekly, key: 'orca:local|claude|default|fableWeekly', label: 'Claude · Week · Fable', model: 'fable', percent: 2, status: 'green', cap_at: null }, NOW)
  assert.equal(statusText([session, limitView(weekly, NOW), fable]), '🟢 5h 13% · 🟠 week 81% will hit the limit')
  const hotFable = { ...fable, status: 'red' as const, icon: '🔴' }
  assert.match(statusText([session, hotFable]), /🔴 Fable 2% slow down!/)
})

test('formats durations', () => {
  assert.equal(fmtDur(45 * 60000), '45 min')
  assert.equal(fmtDur(2 * H + 10 * 60000), '2 h 10 min')
  assert.equal(fmtDur(27 * H), '1 d 3 h')
})
