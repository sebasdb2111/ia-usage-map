// The Usage panel in Orca's right sidebar: each limit's traffic light, how much is used, where
// it will be at the reset at the current pace, and the budget until then. The worker writes every
// text; this only draws it. No build step: Orca strips the types and compiles the JSX on load.
import {
  atom,
  Badge,
  Button,
  Callout,
  Card,
  Heading,
  plugin,
  Progress,
  read,
  Row,
  Select,
  set,
  shell,
  Spinner,
  Stack,
  Text,
  type PanelContext,
} from 'orca'
import type { LimitView, LimitsView } from './protocol'

/** What the worker last sent; null until it answers. */
const view = atom<LimitsView | null>(null)
/** The provider filter, kept across panel runs. */
const provider = atom('provider', 'all', { persist: 'plugin' })

const PROVIDERS: Record<string, string> = { claude: 'Claude', codex: 'Codex', gemini: 'Gemini', openai: 'OpenAI', cursor: 'Cursor' }
const providerName = (p: string) => PROVIDERS[p] ?? (p ? p.charAt(0).toUpperCase() + p.slice(1) : '')
const pct = (n: number) => `${Math.round(n)}%`

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(plugin.on('limits.changed', v => set(view, v)))
  void plugin.request('limits.get').then(v => set(view, v))
}

async function refresh(): Promise<void> {
  set(view, await plugin.request('limits.refresh'))
}

function LimitCard({ l }: { l: LimitView }) {
  return (
    <Card title={l.label}>
      <Stack gap="xs">
        <Row justify="between" align="center">
          <Badge tone={l.tone}>
            {l.icon} {l.statusLabel}
          </Badge>
          <Text weight="semibold">{pct(l.percent)} used</Text>
        </Row>
        <Progress label={`Used: ${pct(l.percent)}`} value={Math.min(100, l.percent)} />
        {l.projected !== null && (
          <Progress label={`At the reset, at your pace: ~${pct(l.projected)}`} value={Math.min(100, l.projected)} />
        )}
        {l.resetText && (
          <Text muted size="xs">
            {l.resetText}
          </Text>
        )}
        {l.projection && <Text size="sm">{l.projection}</Text>}
        {l.budget && (
          <Text muted size="xs">
            {l.budget}
          </Text>
        )}
      </Stack>
    </Card>
  )
}

export default function Panel() {
  const v = read(view)
  const p = read(provider)
  if (!v) return <Spinner label="Checking your usage limits" />
  const limits = p && p !== 'all' ? v.limits.filter(l => l.provider === p) : v.limits
  return (
    <Stack gap="md">
      <Row justify="between" align="center">
        <Heading level={2}>Usage limits</Heading>
        <Button variant="ghost" size="sm" icon="refresh" tooltip="Read the limits again" onPress={refresh}>
          Refresh
        </Button>
      </Row>
      {v.providers.length > 1 && (
        <Select
          label="Provider"
          value={p}
          options={[{ value: 'all', label: 'All providers' }, ...v.providers.map(x => ({ value: x, label: providerName(x) }))]}
          onChange={x => set(provider, x)}
        />
      )}
      {v.state !== 'ok' && (
        <Callout tone={v.state === 'error' ? 'danger' : 'neutral'} title={v.state === 'error' ? 'Map server unavailable' : 'Starting'}>
          {v.message ?? ''}
        </Callout>
      )}
      {v.state === 'ok' && v.isStale && (
        <Callout tone="warning" title="No recent readings">
          {v.message ?? "Orca hasn't recorded new usage readings for a while."}
        </Callout>
      )}
      {v.state === 'ok' && limits.length === 0 && <Text muted>No usage limits recorded yet.</Text>}
      {limits.map(l => (
        <LimitCard l={l} />
      ))}
      <Button icon="open-external" onPress={() => shell.openExternal(v.url)}>
        Open the full usage map
      </Button>
      <Text muted size="xs">
        Limits come from Orca's own usage readings, for every provider it tracks. Token usage, sessions and the map
        cover Claude Code only, for now.
      </Text>
    </Stack>
  )
}
