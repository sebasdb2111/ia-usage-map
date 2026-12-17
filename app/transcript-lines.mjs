// A Claude Code transcript line, reduced to what the map uses. Parsing the JSON is the costly
// part (most of a line is the conversation itself) and what it finds is small, so the server keeps
// it in a cache and applies it again on the next start without reading the line again. No state
// here: the same line always gives the same record. The server's applyRecord() reads it.
//
// Record keys: u uuid · t timestamp (ms) · c cwd (main sessions) · y 'u' user | 'a' assistant.
// User: ag/tu the subagent its tool result answers · s nothing more to do · x it had text (sets
// the current skill) · sl the slash command · ir an interruption · sc not a prompt (subagent or
// sidechain) · k the prompt key when there is no uuid · pv the prompt preview.
// Assistant: tl its Skill/Agent/Task tool calls ({ id, sk skill, ag 1, st subagent type }) ·
// us [input, cache creation, cache read, output] · rq the request key · m the model.

const NOTICES = ['<task-notification', '<scheduled-wakeup', '<background-task']
const COMMAND = /<command-(?:name|message)>\/?([^<]+)<\/command-/

export function preview(text, slash) {
  if (slash) return '/' + slash
  if (!text) return '(no text)'
  const t = text.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()
  return t.length > 240 ? t.slice(0, 237) + '…' : t
}

// `kind`: 'main' or 'subagent', the transcript's. null for a line that is not JSON, or not the
// shape expected: that line is skipped, the rest of the file still counts.
export function extractLine(line, kind) {
  try {
    return extract(JSON.parse(line), kind)
  } catch {
    return null
  }
}

function extract(e, kind) {
  const r = {}
  if (e.uuid) r.u = e.uuid
  const ts = e.timestamp ? Date.parse(e.timestamp) : NaN
  if (!isNaN(ts)) r.t = ts
  if (kind === 'main' && typeof e.cwd === 'string') r.c = e.cwd
  if (e.type === 'user') {
    r.y = 'u'
    const tur = e.toolUseResult
    if (tur && typeof tur === 'object' && tur.agentId) {
      const c0 = Array.isArray(e.message?.content) ? e.message.content[0] : null
      if (c0 && c0.tool_use_id) {
        r.ag = String(tur.agentId)
        r.tu = c0.tool_use_id
      }
    }
    if (e.isMeta || e.isCompactSummary) return Object.assign(r, { s: 1 })
    const content = e.message && e.message.content
    let text = null
    if (typeof content === 'string') text = content
    else if (Array.isArray(content)) {
      const first = content[0]
      if (first && first.type === 'tool_result') return Object.assign(r, { s: 1 })
      if (first && first.type === 'text') text = first.text || ''
    }
    let slash = null
    if (text) {
      if (NOTICES.some(n => text.startsWith(n))) return Object.assign(r, { s: 1 })
      const m = COMMAND.exec(text)
      if (m) slash = m[1].trim()
      r.x = 1
      if (slash) r.sl = slash
      if (text.startsWith('[Request interrupted')) return Object.assign(r, { ir: 1 })
    }
    if (kind !== 'main' || e.isSidechain) return Object.assign(r, { sc: 1 })
    if (!e.uuid) r.k = `${e.timestamp}`
    r.pv = preview(text, slash)
    return r
  }
  if (e.type !== 'assistant') return r
  r.y = 'a'
  const msg = e.message || {}
  if (Array.isArray(msg.content)) {
    const tools = []
    for (const c of msg.content) {
      if (!c || c.type !== 'tool_use') continue
      const skill = c.name === 'Skill' && c.input && c.input.skill ? String(c.input.skill) : null
      const agent = c.name === 'Agent' || c.name === 'Task'
      if (!skill && !agent) continue
      const tool = { id: c.id }
      if (skill) tool.sk = skill
      if (agent) {
        tool.ag = 1
        if (c.input && c.input.subagent_type) tool.st = String(c.input.subagent_type)
      }
      tools.push(tool)
    }
    if (tools.length) r.tl = tools
  }
  const u = msg.usage
  if (u) {
    r.us = [u.input_tokens || 0, u.cache_creation_input_tokens || 0, u.cache_read_input_tokens || 0, u.output_tokens || 0]
    const rq = e.requestId || (msg.id && msg.id.startsWith('msg_0') && msg.id.length > 10 ? msg.id : null)
    if (rq) r.rq = rq
    r.m = typeof msg.model === 'string' ? msg.model : 'unknown'
  }
  return r
}
