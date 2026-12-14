// `orca plugin test .` runs this in Node with the same runtime and checks Orca uses.
import { assert, mockHost, mount, test } from 'orca/testing'
import { healthy, starting, twoProviders } from './fixtures'
import * as panel from './panel'

test('shows each limit with its traffic light and forecast', async () => {
  const host = mockHost({ requests: { 'limits.get': () => healthy, 'limits.refresh': () => healthy } })
  const view = await mount(panel, { host })
  assert.ok(view.find({ label: 'Claude · Week' }))
  assert.ok(view.find({ text: /Will hit the limit/ }))
  assert.ok(view.find({ text: /hit the limit tomorrow at 09:40/ }))
  assert.equal(view.find({ label: 'Provider' }), null) // one provider: no filter
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('filters by provider when there are several', async () => {
  const host = mockHost({ requests: { 'limits.get': () => twoProviders, 'limits.refresh': () => twoProviders } })
  const view = await mount(panel, { host })
  assert.ok(view.find({ label: 'Codex · 5-hour window' }))
  await view.select({ label: 'Provider' }, 'claude')
  assert.equal(view.find({ label: 'Codex · 5-hour window' }), null)
  assert.ok(view.find({ label: 'Claude · 5-hour window' }))
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('says the map server is starting', async () => {
  const host = mockHost({ requests: { 'limits.get': () => starting, 'limits.refresh': () => starting } })
  const view = await mount(panel, { host })
  assert.ok(view.find({ text: /Starting the map server/ }))
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('updates when the worker posts a new view', async () => {
  const host = mockHost({ requests: { 'limits.get': () => starting, 'limits.refresh': () => starting } })
  const view = await mount(panel, { host })
  await view.post('limits.changed', healthy)
  assert.ok(view.find({ label: 'Claude · 5-hour window' }))
  await view.unmount()
})
