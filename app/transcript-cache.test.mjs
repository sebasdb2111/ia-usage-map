// The transcript cache gives back exactly what was saved, and never serves a transcript that is no
// longer the one it read: a wrong entry would change the map's figures without any sign.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { createTranscriptCache } from './transcript-cache.mjs'
import { extractLine } from './transcript-lines.mjs'

const line = (uuid, extra = {}) => JSON.stringify({ uuid, timestamp: '2026-12-17T10:00:00Z', cwd: '/work/app', type: 'assistant', message: { model: 'claude-x', usage: { input_tokens: 3, output_tokens: 5 } }, ...extra }) + '\n'

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-cache-'))
  const file = path.join(dir, 'session.jsonl')
  const cache = createTranscriptCache({ dir: path.join(dir, 'cache'), version: 'test' })
  return { dir, file, cache, recs: text => text.split('\n').filter(Boolean).map(l => extractLine(l, 'main')) }
}

test('what is saved comes back the same, also when a growing transcript is saved again', () => {
  const { dir, file, cache, recs } = setup()
  try {
    const first = line('a') + line('b', { cwd: '/work/other' })
    fs.writeFileSync(file, first)
    assert.ok(cache.save(file, first.length, recs(first)))
    assert.deepEqual(cache.load(file, fs.statSync(file)), { offset: first.length, recs: recs(first) })

    const more = line('c')
    fs.appendFileSync(file, more)
    assert.ok(cache.save(file, first.length + more.length, recs(more), first.length))
    assert.deepEqual(cache.load(file, fs.statSync(file)), { offset: first.length + more.length, recs: recs(first + more) })
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('a transcript rewritten, cut short or read by another version is not served', () => {
  const { dir, file, cache, recs } = setup()
  try {
    const text = line('a') + line('b')
    fs.writeFileSync(file, text)
    cache.save(file, text.length, recs(text))

    // same inode and size, other first line, written later
    const fd = fs.openSync(file, 'r+')
    fs.writeSync(fd, line('z'), 0)
    fs.closeSync(fd)
    fs.utimesSync(file, new Date(), new Date(Date.now() + 60000))
    assert.equal(cache.load(file, fs.statSync(file)), null)

    fs.writeFileSync(file, text)
    cache.save(file, text.length, recs(text))
    fs.truncateSync(file, text.length - 10)
    assert.equal(cache.load(file, fs.statSync(file)), null)

    fs.writeFileSync(file, text)
    cache.save(file, text.length, recs(text))
    const newer = createTranscriptCache({ dir: path.join(dir, 'cache'), version: 'next' })
    assert.equal(newer.load(file, fs.statSync(file)), null)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
