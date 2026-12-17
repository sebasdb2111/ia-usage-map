# IA Usage Map for Orca

![IA Usage Map: the Usage panel and the status bar text, with example data](assets/cover.png)

**Know before you run out.** IA Usage Map forecasts your AI usage limits at your current pace, and shows
the result as a traffic light in Orca's status bar. It also adds a summary panel and a live map of
where your usage goes.

Orca already shows how much of each limit you have used. IA Usage Map answers the next question: *at the
pace you are going, will you hit the limit before it resets, and how much can you still spend?* That is
the question that matters in a week of intensive work, when the weekly limit would otherwise run out a
day before it resets.

## What you get

- **Status bar**: `🟢 5h 13% · 🟠 week 81% will hit the limit`. Each provider's 5-hour window and week,
  plus any per-model limit that needs attention. Click it to open the panel.
- **Usage panel** (right sidebar): the same limit cards as the map page. For each limit:
  - its traffic light and how much is used;
  - a chart of your actual usage, the forecast at your pace and an even pace up to the limit;
  - when it resets, and where you will be by then at your current pace;
  - the most you can spend per hour or per day to stay within it.

  **Days of use** sets the days you use AI (every day by default; Monday to Friday if you don't
  work weekends) and, under **Advanced**, each day's hours (Monday 08:00 to 17:00, Friday 07:30 to
  14:00...): weekly forecasts count only that time, and the charts leave the rest out.

  It follows Orca's theme and language (English or Spanish). A provider filter appears when there
  is more than one provider, with each provider's token usage in the last 24 hours and 7 days.
- **Notifications** when a limit turns orange (it will hit the limit before it resets) or red.
- **Full usage map** in your browser (<http://usage-map.localhost:4378>), opened from the panel. It shows:
  - usage over time;
  - a map of projects and sessions;
  - the most expensive messages;
  - subagents, skills and models;
  - cache breaks;
  - alerts;
  - notes per session or project.

  The map has a provider filter and is available in English and Spanish. With more than one provider in
  view, it is coloured by provider, each in its brand colour (Claude, Gemini, Codex); pick a provider to
  see its own projects in colour.

## How the traffic light works

Each limit is forecast to its reset at your current pace. The pace is the higher of your average since
the window started and your recent pace (the last hour for a 5-hour window, the last 24 hours for a
week), so a burst of intensive work shows up straight away.

Weekly limits count only your **days of use**, and their hours if you set them: with Monday to Friday,
a week has five days of use, the pace is per day of use, and the forecast skips the weekend, so a
limit you would hit on Saturday at your pace is forecast for Monday. With hours, nights are skipped
the same way, and a day of use lasts your average hours. The 5-hour window counts every hour.

| Light | Forecast at the reset | Meaning |
| :--- | :--- | :--- |
| 🟢 | under 85% | On track |
| 🟡 | 85% to 100% | Watch your pace |
| 🟠 | over 100% | Will hit the limit before it resets |
| 🔴 | 120% or more, or already at 95% | Slow down: you will run out |

## Where the data comes from

- **Limits** come from the usage readings Orca records itself (`orca-usage-readings.json` in Orca's config
  folder), for every provider and account Orca tracks. No token is read, no request is sent to any
  provider, and no quota is spent. That file is internal to Orca and undocumented: if a future Orca
  changes it, IA Usage Map says so and stops updating until it is adapted.
- **Token usage, sessions and the map** come from the sessions your coding agents keep on this machine:
  - **Claude Code**: `~/.claude/projects`;
  - **Gemini CLI**: `~/.gemini/tmp/<project>/chats`.

  IA Usage Map shows every provider it finds in the provider filter, in the panel and on the map. A provider
  Orca records limits for but whose sessions it can't read yet (such as Codex) shows its limits only.
  Orca doesn't record Gemini's limits, so Gemini shows its usage but no forecast.
- **What it needs:** the agents and Orca on the same machine. Sessions run on another host (SSH or WSL
  workspaces) stay on that host, where IA Usage Map can't read them. The session files of Claude Code and
  Gemini CLI are internal to those tools: if one changes its format, IA Usage Map stops counting it until it
  is adapted.

## Requirements

- Orca 1.4.291 or later, desktop app.
- Nothing else. The map server runs on the Node.js that Orca's plugin worker runs on.

## Install

From Orca's community catalog: Settings → Plugins, search for **IA Usage Map**. Or from this repository:

```sh
orca plugin install https://github.com/sebasdb2111/ia-usage-map
```

Orca shows the access the plugin asks for, and you approve it. It asks for:
- its own settings;
- its own storage;
- desktop notifications;
- agent status changes, which it uses to refresh while agents work.

As a `trusted-worker` plugin it runs on the machine of whoever installs it, as that person's user,
with that user's access. What it does with that access is listed under [Security and privacy](#security-and-privacy).

## Settings

Under Orca → Settings → Plugins → IA Usage Map:

| Setting | Default | What it does |
| :--- | :--- | :--- |
| Notify when a limit gets worse | on | Desktop notification when a limit turns orange or red |
| Map port | 4378 | Local port of the map page |
| Map hostname | `usage-map.localhost` | Name the page is served under; any `*.localhost` name works with no setup |
| Days of history | 7 | Days of Claude Code and Gemini CLI sessions the map loads |

## Commands

- **IA Usage Map: show the usage limits panel**: also runs when you click the status bar item.
- **IA Usage Map: read the usage limits now**

The full map opens from the panel's button, through Orca, which asks before opening the browser.

## Security and privacy

Everything runs on the machine where Orca is installed, as the user who installed the plugin. Nothing
reaches the author or anyone else.

| | What IA Usage Map does |
| :--- | :--- |
| **Reads** | Orca's usage readings (`orca-usage-readings.json` in Orca's config folder); Claude Code's sessions (`~/.claude/projects`); Gemini CLI's sessions (`~/.gemini/tmp/<project>/chats`). Only to count tokens and show them on this machine. |
| **Never reads** | Credentials, tokens or keys of any provider, or any other file. |
| **Writes** | Only its own folder, `~/.ia-usage-map/`: notes, marks, thresholds, days of use and limit samples, and a cache of what it has read from Claude Code's sessions (`cache/`), so a restart reads only what is new. And its own Orca settings and storage. |
| **Network** | None to the internet: no requests, no telemetry, and the page loads nothing from outside. The map server listens on `127.0.0.1` only, answers only requests for its own host names (no DNS rebinding) and accepts writes only from its own page. |
| **Processes** | One: the map server (`app/server.mjs`), on the same Node.js that runs the worker, with only the environment variables it needs. While it loads the history it reads sessions on a few threads of its own (`app/transcript-worker.mjs`). It exits by itself when the worker stops. The worker also runs Orca's own CLI (`orca plugin open`) to show its panel when you click the status bar item, since Orca has no host call for that. |
| **Browser** | Opened only from the panel's button, with Orca's `shell.openExternal`, which asks first. |

The code is plain JavaScript and TypeScript, with no build step and no runtime dependencies, so what
runs is what is in this repository.

## Development

```sh
npm install                 # TypeScript typings for Node.js only
npm run check               # type-check
orca plugin test .          # worker tests
orca plugin dev load .      # load this folder into Orca as a development plugin
```

To try the map without your own history, or to take screenshots, generate fictional data and start
the server on it (`scripts/demo-data.mjs` says how). The catalog images in `assets/` were taken that
way: nothing in them comes from a real account.

| Path | What it is |
| :--- | :--- |
| `orca-plugin.json` | Manifest: capabilities, commands, status bar item, panel, settings |
| `src/worker.ts` | Starts the map server, words the forecast, paints the status bar, sends notifications |
| `scripts/demo-data.mjs` | Fictional data for demos and screenshots |
| `src/protocol.ts` | The panel ↔ worker contract |
| `app/server.mjs` | Map server, with no dependencies |
| `app/limits.mjs` | Orca readings, pace and forecast |
| `app/transcript-lines.mjs` | A session line reduced to what the map counts |
| `app/transcript-cache.mjs` | What was already read from each session, for a fast restart |
| `app/transcript-pool.mjs`, `app/transcript-worker.mjs` | The threads that read sessions during the initial load |
| `app/public/` | The map page; `i18n.js` holds the English and Spanish texts |
| `app/public/limit-card.js` | A limit's card and chart, shared by the map page and the panel |
| `app/public/panel.html` | The Usage panel (an Orca frame panel); open `/panel.html` on the map server to preview it |

## License

MIT
