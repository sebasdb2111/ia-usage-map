// A worker thread of the initial load: reads a transcript from `offset` and answers its records
// (transcript-lines.mjs) and `end`, where its last complete line ends. Parsing is the costly part
// of the load, so the server spreads files over a few of these and applies what they answer in
// the order of the files, on its own thread.
import fs from 'node:fs'
import { parentPort } from 'node:worker_threads'
import { extractLine } from './transcript-lines.mjs'

const CHUNK = 8 * 1024 * 1024

parentPort.on('message', ({ id, path, offset, kind }) => {
  const recs = []
  let end = offset
  let fd
  try {
    fd = fs.openSync(path, 'r')
    const size = fs.fstatSync(fd).size
    let pos = offset
    let partial = null
    while (pos < size) {
      const buf = Buffer.allocUnsafe(Math.min(CHUNK, size - pos))
      const n = fs.readSync(fd, buf, 0, buf.length, pos)
      if (n <= 0) break
      pos += n
      let data = buf.subarray(0, n)
      if (partial) {
        data = Buffer.concat([partial, data])
        partial = null
      }
      const last = data.lastIndexOf(0x0a)
      if (last === -1) {
        partial = Buffer.from(data)
        continue
      }
      if (last < data.length - 1) partial = Buffer.from(data.subarray(last + 1))
      for (const line of data.subarray(0, last).toString('utf8').split('\n')) {
        const r = line && extractLine(line, kind)
        if (r) recs.push(r)
      }
      end = pos - (partial ? partial.length : 0)
    }
  } catch {
    /* file gone or unreadable: what was read counts */
  } finally {
    if (fd !== undefined) fs.closeSync(fd)
  }
  parentPort.postMessage({ id, recs, end })
})
