// Sample limits views for the panel's tests and `orca plugin check`.
import type { LimitView, LimitsView } from './protocol'

const limit = (over: Partial<LimitView>): LimitView => ({
  key: 'orca:local|claude|default|session',
  provider: 'claude',
  label: 'Claude · 5-hour window',
  short: '5h',
  isMain: true,
  status: 'green',
  statusLabel: 'On track',
  tone: 'success',
  icon: '🟢',
  percent: 13,
  projected: 73,
  resetsAt: Date.UTC(2026, 11, 14, 18, 30),
  resetText: 'Resets today at 19:30 (in 4 h 33 min)',
  projection: "At this window's average pace (13% per hour) you would end around 73% when it resets.",
  budget: 'To stay within the limit: at most 19% per hour on average until the reset.',
  ...over,
})

export const healthy: LimitsView = {
  state: 'ok',
  message: null,
  updatedAt: Date.UTC(2026, 11, 14, 14, 0),
  isStale: false,
  providers: ['claude'],
  url: 'http://usage-map.localhost:4378',
  limits: [
    limit({}),
    limit({
      key: 'orca:local|claude|default|weekly',
      label: 'Claude · Week',
      short: 'week',
      status: 'orange',
      statusLabel: 'Will hit the limit',
      tone: 'warning',
      icon: '🟠',
      percent: 81,
      projected: 112,
      resetText: 'Resets tomorrow at 12:00 (in 21 h 3 min)',
      projection: 'At your last 24 h pace (15.1% per day) you would hit the limit tomorrow at 09:40, 2 h 20 min before the reset.',
      budget: 'To stay within the limit: at most 21.6% per day on average until the reset.',
    }),
    limit({
      key: 'orca:local|claude|default|fableWeekly',
      label: 'Claude · Week · Fable',
      short: 'Fable',
      isMain: false,
      percent: 2,
      projected: 2,
      resetText: 'Resets tomorrow at 12:00 (in 21 h 3 min)',
      projection: "At this week's average pace (0.2% per day) you would end around 2% when it resets.",
      budget: 'To stay within the limit: at most 112.3% per day on average until the reset.',
    }),
  ],
}

export const twoProviders: LimitsView = {
  ...healthy,
  providers: ['claude', 'codex'],
  limits: [...healthy.limits, limit({ key: 'orca:local|codex|default|session', provider: 'codex', label: 'Codex · 5-hour window', percent: 40, projected: 90, status: 'yellow', statusLabel: 'Watch your pace', tone: 'warning', icon: '🟡' })],
}

export const starting: LimitsView = { ...healthy, state: 'starting', message: 'Starting the map server…', limits: [], providers: [] }
