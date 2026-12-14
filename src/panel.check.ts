// `orca plugin check` renders the panel once per scenario. The requests stand in for the worker,
// so no map server is started.
import { defineCheck } from 'orca/testing'
import { healthy, starting, twoProviders } from './fixtures'

export default defineCheck({
  healthy: { requests: { 'limits.get': () => healthy, 'limits.refresh': () => healthy } },
  twoProviders: { requests: { 'limits.get': () => twoProviders, 'limits.refresh': () => twoProviders } },
  starting: { requests: { 'limits.get': () => starting, 'limits.refresh': () => starting } },
})
