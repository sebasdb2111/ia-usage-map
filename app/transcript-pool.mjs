// A few worker threads (transcript-worker.mjs) that parse transcripts for the initial load, one
// file each at a time. A job a thread can't finish answers no records from where it started, so
// the server reads that file itself: a failing thread never leaves data out. null where threads
// can't start; the server then reads every file itself, as before.
import os from 'node:os'
import { Worker } from 'node:worker_threads'

const cores = () => (typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length)

export function createExtractPool(size = Math.max(1, Math.min(4, cores() - 1))) {
  let workers
  try {
    workers = Array.from({ length: size }, () => new Worker(new URL('./transcript-worker.mjs', import.meta.url)))
  } catch {
    return null
  }
  const queue = [] // jobs waiting for a thread
  const busy = new Map() // worker -> its job
  let idle = [...workers]
  let nextId = 0
  const fallback = job => job.resolve({ recs: [], end: job.msg.offset })

  function run() {
    while (idle.length && queue.length) {
      const w = idle.pop()
      const job = queue.shift()
      busy.set(w, job)
      w.postMessage(job.msg)
    }
    // no thread left: what is still queued is read by the server
    if (!workers.length) while (queue.length) fallback(queue.shift())
  }
  for (const w of workers) {
    w.on('message', m => {
      const job = busy.get(w)
      busy.delete(w)
      idle.push(w)
      if (job && job.msg.id === m.id) job.resolve(m)
      run()
    })
    const lost = () => {
      const job = busy.get(w)
      busy.delete(w)
      workers = workers.filter(x => x !== w)
      idle = idle.filter(x => x !== w)
      if (job) fallback(job)
      run()
    }
    w.on('error', lost)
    w.on('exit', lost)
  }

  return {
    size,
    // the records of `path` from `offset` on, and where its last complete line ends
    extract(path, offset, kind) {
      return new Promise(resolve => {
        queue.push({ msg: { id: nextId++, path, offset, kind }, resolve })
        run()
      })
    },
    close() {
      for (const w of workers) {
        w.removeAllListeners('exit')
        void w.terminate()
      }
      workers = []
    },
  }
}
