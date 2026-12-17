// The panel <-> worker contract, declared once: src/panel.tsx and src/worker.ts both read it.

/** Traffic-light status of one limit, by its forecast at the reset. */
export type LimitStatus = 'green' | 'yellow' | 'orange' | 'red' | 'blocked' | 'idle' | 'reset'

/** One usage limit, ready to draw: the worker writes every text. */
export type LimitView = {
  key: string
  provider: string
  /** "Claude · 5-hour window" */
  label: string
  /** "5h", "week", "Fable": for the status bar */
  short: string
  /** the provider's 5-hour window or overall week (not a per-model limit) */
  isMain: boolean
  status: LimitStatus
  /** "On track", "Will hit the limit"… */
  statusLabel: string
  tone: 'success' | 'warning' | 'danger' | 'neutral'
  icon: string
  /** % used now */
  percent: number
  /** % forecast at the reset at the current pace, when there is a forecast */
  projected: number | null
  /** epoch ms of the reset */
  resetsAt: number | null
  /** "Resets tomorrow at 12:00 (in 21 h 3 min)" */
  resetText: string | null
  /** "At your last 24 h pace (15.1% per day) you would end around 81% when it resets." */
  projection: string | null
  /** "To stay within the limit: at most 36.4% per day on average until the reset." */
  budget: string | null
}

export type LimitsView = {
  /** 'ok' with data; 'starting' while the map server comes up; 'error' otherwise */
  state: 'ok' | 'starting' | 'error'
  message: string | null
  updatedAt: number | null
  isStale: boolean
  providers: string[]
  limits: LimitView[]
  /** the full map's address */
  url: string
  /** the map server's /api/limits answer as it came, for the panel's charts; null before the first one */
  raw: unknown
}

declare module 'orca' {
  interface PluginRequests {
    /** The latest limits view. */
    'limits.get': { output: LimitsView }
    /** Reads the limits again now and answers the new view. */
    'limits.refresh': { output: LimitsView }
    /** Sets when AI is used, weekdays (0 Sunday … 6 Saturday) and optionally each one's hours as
     *  [from, to) minutes after midnight, and answers the new view. */
    'limits.setDays': { input: { days: number[]; hours?: Record<string, [number, number]> | null }; output: LimitsView }
  }
  interface PluginPanelEvents {
    /** Posted to every open panel when the limits view changes. */
    'limits.changed': LimitsView
  }
}
