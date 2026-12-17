// Weekly forecasts that count only the days AI is used on. Local time matters (days are cut at
// local midnights), so the zone is fixed before any date is made.
process.env.TZ = 'Europe/Madrid'
const { test } = await import('node:test')
const assert = await import('node:assert/strict')
const { project } = await import('./limits.mjs')

const HOUR = 3600000
const WEEK = 7 * 24 * HOUR
const WORKDAYS = [1, 2, 3, 4, 5]
const weekly = (resetsAt, percent) => ({ key: 'w', group: 'weekly', window_ms: WEEK, percent, resets_at: resetsAt })

test('a weekly limit hit forecast for Saturday moves to Monday when weekends do not count', () => {
  // window Tue 15 Dec 12:00 → Tue 22 Dec 12:00; Thu 17 at 12:00 it is at 50 %: 25 % per day
  const R = new Date(2026, 11, 22, 12).getTime()
  const at = new Date(2026, 11, 17, 12).getTime()
  const every = project(weekly(R, 50), [], at, at)
  const work = project(weekly(R, 50), [], at, at, WORKDAYS)
  assert.equal(every.cap_at, new Date(2026, 11, 19, 12).getTime())
  assert.equal(work.cap_at, new Date(2026, 11, 21, 12).getTime())
  // what is left is Thu afternoon, Fri, Mon and Tue morning: 3 days at 25 %
  assert.equal(Math.round(work.projected), 125)
  assert.deepEqual(work.off, [[new Date(2026, 11, 19).getTime(), new Date(2026, 11, 21).getTime()]])
})

test('days are cut at local midnights across a daylight saving change', () => {
  // clocks go back on Sun 25 Oct 2026: that weekend lasts 49 h
  const R = new Date(2026, 9, 27, 12).getTime()
  const at = new Date(2026, 9, 22, 12).getTime()
  const p = project(weekly(R, 30), [], at, at, WORKDAYS)
  assert.deepEqual(p.off, [[new Date(2026, 9, 24).getTime(), new Date(2026, 9, 26).getTime()]])
  assert.equal(p.off[0][1] - p.off[0][0], 49 * HOUR)
  assert.equal(p.even.at(-1)[1], 100)
})
