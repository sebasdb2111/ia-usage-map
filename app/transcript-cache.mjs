// What the server has already read from each Claude Code transcript (transcript-lines.mjs
// records), so a restart applies it again and reads only what was added since, instead of parsing
// every line of every session in the history again. One file per transcript, written once the
// transcript is quiet. An entry counts only while it still describes its transcript: same file
// (inode; and first bytes, checked only when it was modified since), not shorter than what was
// read, written by this version of the plugin. Anything else is ignored and the transcript is read
// again, so the cache never changes a figure. Opening a file can cost a millisecond (antivirus
// hooks), so an unchanged transcript is never opened.
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

const HEAD = 256

function headOf(p, len) {
  const fd = fs.openSync(p, 'r')
  try {
    const buf = Buffer.alloc(len)
    const n = fs.readSync(fd, buf, 0, len, 0)
    return buf.subarray(0, n).toString('base64')
  } finally {
    fs.closeSync(fd)
  }
}

export function createTranscriptCache({ dir, version }) {
  const fileOf = p => path.join(dir, crypto.createHash('sha1').update(p).digest('hex') + '.json')
  let used = new Set()

  // the entry of `p` as records with their cwd strings, or null when it doesn't match the file
  function read(p, st) {
    const file = fileOf(p)
    let e
    try {
      e = JSON.parse(fs.readFileSync(file, 'utf8'))
      if (e.v !== version || e.path !== p || e.ino !== st.ino || !(e.offset <= st.size)) return null
      if (st.mtimeMs !== e.mtime && headOf(p, e.headLen) !== e.head) return null
    } catch {
      return null
    }
    used.add(file)
    const cwds = e.cwds || []
    for (const r of e.recs) if (r.c !== undefined) r.c = cwds[r.c]
    return { offset: e.offset, recs: e.recs }
  }

  return {
    // a new load: entries it neither reads nor writes are pruned at its end
    begin() {
      used = new Set()
    },
    load: read,
    // Writes `recs`, read up to `offset`, as `p`'s entry; with `base`, they follow the entry
    // already written up to there. False when that entry no longer matches.
    save(p, offset, recs, base = 0) {
      try {
        const st = fs.statSync(p)
        let all = recs
        if (base) {
          const old = read(p, st)
          if (!old || old.offset !== base) return false
          all = old.recs.concat(recs)
        }
        const cwds = []
        const index = new Map()
        const out = all.map(r => {
          if (r.c === undefined) return r
          let i = index.get(r.c)
          if (i === undefined) index.set(r.c, (i = cwds.push(r.c) - 1))
          return { ...r, c: i }
        })
        const headLen = Math.min(HEAD, st.size)
        const entry = { v: version, path: p, ino: st.ino, mtime: st.mtimeMs, offset, headLen, head: headOf(p, headLen), cwds, recs: out }
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
        const file = fileOf(p)
        const tmp = `${file}.${process.pid}.tmp`
        fs.writeFileSync(tmp, JSON.stringify(entry), { mode: 0o600 })
        fs.renameSync(tmp, file)
        used.add(file)
        return true
      } catch {
        return false
      }
    },
    // drops the entries of transcripts the last load didn't use (gone, or out of the history)
    prune() {
      let names
      try {
        names = fs.readdirSync(dir)
      } catch {
        return
      }
      for (const n of names) {
        const file = path.join(dir, n)
        // a .tmp is a write that never finished
        if ((n.endsWith('.json') && !used.has(file)) || n.endsWith('.tmp')) fs.rmSync(file, { force: true })
      }
    },
  }
}
