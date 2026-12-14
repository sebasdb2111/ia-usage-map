#!/usr/bin/env node
// Fictional usage data, for screenshots and for trying the map without your own history: a week of
// Claude Code and Gemini CLI sessions for a few made-up projects, and Orca usage readings for Claude
// and Codex.
// Nothing in it comes from a real account. Run it, then start the server on it:
//
//   node scripts/demo-data.mjs /tmp/usage-demo
//   CLAUDE_PROJECTS_DIR=/tmp/usage-demo/projects GEMINI_SESSIONS_DIR=/tmp/usage-demo/gemini \
//   USAGE_MAP_ORCA_READINGS=/tmp/usage-demo/orca-usage-readings.json \
//   USAGE_MAP_DATA_DIR=/tmp/usage-demo/data node app/server.mjs --port 4399
//
// The data is built around the moment it runs, so run it again before each demo.
import fs from 'node:fs'
import path from 'node:path'

const out = process.argv[2]
if (!out) {
  console.error('Usage: node scripts/demo-data.mjs <folder>')
  process.exit(1)
}
const ROOT = path.join(out, 'projects')
if (fs.existsSync(ROOT)) {
  console.error(`${ROOT} already exists: pick a new folder`)
  process.exit(1)
}

// a small seeded generator: the same data every run, shifted to now
let seed = 20261214
const rnd = () => {
  seed = (seed + 0x6d2b79f5) | 0
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}
const int = (a, b) => a + Math.floor(rnd() * (b - a + 1))
const pick = list => list[Math.floor(rnd() * list.length)]
const hex = n => Array.from({ length: n }, () => '0123456789abcdef'[int(0, 15)]).join('')
const uuid = () => `${hex(8)}-${hex(4)}-4${hex(3)}-a${hex(3)}-${hex(12)}`

const MIN = 60_000
const HOUR = 60 * MIN
const DAY = 24 * HOUR
const NOW = Date.now()

const PROJECTS = {
  'acme-storefront': [
    'Add pagination to the orders list and keep the filters in the URL',
    'The checkout test is flaky on CI, find out why and fix it',
    'Refactor the cart store so the totals are computed in one place',
    'Show the delivery estimate on the product page',
    'Review the accessibility of the new header menu',
  ],
  'billing-api': [
    'Add an endpoint to download an invoice as PDF',
    'Why do some webhooks arrive twice? Make the handler idempotent',
    'Write the migration for the new tax rates table',
    'Explain how the retry policy for failed payments works',
  ],
  'design-system': [
    'Create a Toast component with the same API as Banner',
    'Update the colour tokens for the dark theme and check the contrast',
    'Document the Button variants with examples',
  ],
  'infra-terraform': [
    'Plan the move of the staging database to the new VPC',
    'Add alerts for disk usage above 80% on the workers',
  ],
  'docs-site': ['Fix the broken links in the getting started guide', 'Write a page about rate limits for the public API'],
}
const WEIGHT = { 'acme-storefront': 5, 'billing-api': 4, 'design-system': 2, 'infra-terraform': 1, 'docs-site': 1 }
const SKILLS = ['code-review', 'frontend-design', 'test-runner', 'changelog']
const AGENTS = [
  ['Explore', 'Find where the totals are computed'],
  ['code-reviewer', 'Review the diff for regressions'],
  ['test-writer', 'Write the missing unit tests'],
]
const weighted = () => {
  const list = Object.entries(WEIGHT).flatMap(([p, w]) => Array(w).fill(p))
  return pick(list)
}

const write = (file, lines) => {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, lines.map(l => JSON.stringify(l)).join('\n') + '\n')
}
const usage = (context, big = false) => ({
  input_tokens: int(3, 40),
  cache_creation_input_tokens: big ? int(30_000, 70_000) : int(400, 6_000),
  cache_read_input_tokens: context,
  output_tokens: int(150, 3_500),
})

// One session: a few prompts, each answered by several model calls, now and then a skill or a
// subagent. Returns the time of its last line.
function session(project, start, prompts, model) {
  const id = uuid()
  const cwd = `/home/dev/${project}`
  const dir = path.join(ROOT, `-${project}`)
  const lines = []
  let ts = start
  let context = int(12_000, 25_000)
  const base = { sessionId: id, cwd, version: '2.1.0' }
  for (let p = 0; p < prompts; p++) {
    lines.push({ ...base, type: 'user', uuid: uuid(), timestamp: new Date(ts).toISOString(), message: { role: 'user', content: pick(PROJECTS[project]) } })
    const calls = int(3, 12)
    for (let c = 0; c < calls; c++) {
      ts += int(6, 45) * 1000
      if (ts > NOW - 20_000) return { ts, lines, dir, id }
      context = Math.min(190_000, context + int(1_500, 6_000))
      const content = [{ type: 'text', text: 'Working on it.' }]
      if (c === 0 && rnd() < 0.3) content.push({ type: 'tool_use', id: `toolu_${hex(20)}`, name: 'Skill', input: { skill: pick(SKILLS) } })
      let agent = null
      if (c === 1 && rnd() < 0.35) {
        const [type, description] = pick(AGENTS)
        agent = { type, description, toolUseId: `toolu_${hex(20)}`, agentId: `a${type}-${hex(16)}` }
        content.push({ type: 'tool_use', id: agent.toolUseId, name: 'Agent', input: { subagent_type: type, description } })
      }
      // a long pause empties the cache: the next call writes it again
      const big = c === 0 && p > 0 && rnd() < 0.25
      lines.push({
        ...base,
        type: 'assistant',
        uuid: uuid(),
        timestamp: new Date(ts).toISOString(),
        requestId: `req_${hex(24)}`,
        message: { id: `msg_0${hex(23)}`, role: 'assistant', model, content, usage: usage(context, big) },
      })
      if (agent) {
        const sub = []
        let at = ts
        const subModel = rnd() < 0.5 ? 'claude-haiku-5-5' : 'claude-sonnet-5-5'
        for (let k = 0, n = int(4, 14); k < n; k++) {
          at += int(4, 20) * 1000
          sub.push({ ...base, isSidechain: true, type: 'assistant', uuid: uuid(), timestamp: new Date(at).toISOString(), requestId: `req_${hex(24)}`, message: { id: `msg_0${hex(23)}`, role: 'assistant', model: subModel, content: [{ type: 'text', text: 'Done.' }], usage: usage(int(8_000, 60_000)) } })
        }
        const file = path.join(dir, id, 'subagents', `agent-${agent.agentId}.jsonl`)
        write(file, sub)
        fs.writeFileSync(file.replace(/\.jsonl$/, '.meta.json'), JSON.stringify({ agentType: agent.type, description: agent.description, toolUseId: agent.toolUseId, model: subModel }))
        ts = at + 2000
        lines.push({ ...base, type: 'user', uuid: uuid(), timestamp: new Date(ts).toISOString(), toolUseResult: { agentId: agent.agentId }, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: agent.toolUseId, content: 'ok' }] } })
      }
    }
    ts += int(1, 12) * MIN
  }
  return { ts, lines, dir, id }
}

// A week of working days: two to five sessions a day between 9:00 and 19:00, and one still going.
let sessions = 0
for (let d = 7; d >= 0; d--) {
  const day = new Date(NOW - d * DAY)
  day.setHours(9, 0, 0, 0)
  const count = d === 0 ? 3 : day.getDay() % 6 === 0 ? int(0, 1) : int(2, 5)
  for (let s = 0; s < count; s++) {
    const start = day.getTime() + int(0, 9 * 60) * MIN
    if (start > NOW - 30 * MIN) continue
    const project = weighted()
    const model = rnd() < 0.75 ? 'claude-opus-5-5' : 'claude-sonnet-5-5'
    const res = session(project, start, int(2, 7), model)
    write(path.join(res.dir, `${res.id}.jsonl`), res.lines)
    sessions++
  }
}
const live = session('acme-storefront', NOW - 25 * MIN, 9, 'claude-opus-5-5')
write(path.join(live.dir, `${live.id}.jsonl`), live.lines)
sessions++

// Gemini CLI: a session file per session, <project>/chats/session-*.jsonl, a header line and then
// a line per message, the model's with its token counts.
const GEMINI_PROMPTS = ['Summarise the open issues labelled bug', 'Draft release notes for 2.4', 'Translate the onboarding emails to Spanish', 'Find dead code in the utils folder']
let geminiSessions = 0
for (let d = 6; d >= 0; d--) {
  if (rnd() < 0.35) continue
  for (let s = 0, n = int(1, 2); s < n; s++) {
    const project = pick(['docs-site', 'billing-api', 'design-system'])
    const id = uuid()
    let ts = NOW - d * DAY - int(1, 8) * HOUR
    if (ts > NOW - 10 * MIN) ts = NOW - int(40, 90) * MIN
    const lines = [{ sessionId: id, projectHash: hex(16), startTime: new Date(ts).toISOString(), lastUpdated: new Date(ts).toISOString(), kind: 'main' }]
    for (let p = 0, np = int(2, 6); p < np; p++) {
      lines.push({ id: uuid(), timestamp: new Date(ts).toISOString(), type: 'user', content: [{ text: pick(GEMINI_PROMPTS) }] })
      ts += int(5, 40) * 1000
      const input = int(8_000, 90_000)
      const cached = Math.round(input * rnd() * 0.7)
      lines.push({ id: uuid(), timestamp: new Date(ts).toISOString(), type: 'gemini', content: 'Done.', tokens: { input, output: int(200, 3_000), cached, thoughts: int(0, 2_500), tool: 0, total: 0 }, model: rnd() < 0.6 ? 'gemini-3.8-flash' : 'gemini-3.1-pro' })
      ts += int(1, 6) * MIN
    }
    const stamp = new Date(lines[0].startTime).toISOString().slice(0, 16).replace(':', '-')
    write(path.join(out, 'gemini', project, 'chats', `session-${stamp}-${hex(8)}.jsonl`), lines)
    geminiSessions++
  }
}

// Orca's usage readings: each series' points are [seconds, percent, reset in seconds].
function series(windowMinutes, startAgoMs, curve) {
  const start = NOW - startAgoMs
  const reset = Math.round((start + windowMinutes * MIN) / 1000)
  const points = []
  for (const [frac, pct] of curve) points.push([Math.round((start + frac * startAgoMs) / 1000), pct, reset])
  return { windowMinutes, points }
}
const readings = {
  version: 1,
  series: {
    // 41 % two hours in, faster in the last hour: will hit the limit before it resets
    'local|claude|default|session': series(300, 130 * MIN, [[0.05, 1], [0.2, 4], [0.35, 8], [0.5, 15], [0.62, 20], [0.75, 27], [0.87, 34], [1, 41]]),
    // 58 % four and a half days into the week: tight
    'local|claude|default|weekly': series(10080, 4.4 * DAY, [[0.05, 3], [0.2, 12], [0.35, 21], [0.5, 30], [0.65, 38], [0.8, 46], [0.9, 52], [1, 58]]),
    'local|claude|default|fableWeekly': series(10080, 4.4 * DAY, [[0.1, 1], [0.4, 4], [0.7, 7], [1, 9]]),
    'local|codex|default|session': series(300, 80 * MIN, [[0.1, 2], [0.4, 7], [0.7, 12], [1, 18]]),
    'local|codex|default|weekly': series(10080, 2 * DAY, [[0.1, 2], [0.4, 8], [0.7, 14], [1, 20]]),
  },
}
fs.writeFileSync(path.join(out, 'orca-usage-readings.json'), JSON.stringify(readings))
fs.mkdirSync(path.join(out, 'data'), { recursive: true })
console.log(`${sessions} Claude Code and ${geminiSessions} Gemini CLI sessions in ${out}, readings in ${path.join(out, 'orca-usage-readings.json')}`)
