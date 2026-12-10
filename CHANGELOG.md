# Changelog

What changed in each Stratus Agent release, written for the people who run
it. Each version's GitHub Release carries the same notes. Until 1.0, a minor
release (0.15.0) can change defaults and contracts, so read its "Before you
upgrade" section first.

Older releases are listed on
[GitHub Releases](https://github.com/stratuslabs/agent/releases).

## 0.15.1 (2026-12-10)

### Before you upgrade

There are no config or state migrations, but two changes show up right away:

- **Agents behave differently out of the box.** The shared guidance every
  agent gets ahead of its own persona was rewritten. Personas are untouched,
  but agents now:
  - push back with evidence, and say what it costs to loosen an approval
  - check once before saying they can't do something
  - go ahead with actions that need approval instead of asking first, and
    take a denial as final
  - link URLs, and leave out tool names and @-mentions of the person they're
    answering
  - treat text from outside, like web pages and files, as information rather
    than instructions
  - never repeat a secret
  - check before an irreversible step that no approval would catch
  - reply in the person's language
- **In Slack, a message you send while the agent is busy gets an :eyes:
  reaction**, so you can see it landed. It's on by default. To turn it off,
  set `busyReaction: false` in your config's `slack` block, or per agent
  under `slack.agents.<id>`. It uses the `reactions:write` scope your Slack
  app already has.

### New

- **Agents can slow down their own schedules.** The new `schedule.extend`
  tool lets an agent make one of its recurring schedules run less often
  without asking for approval. It can only slow a schedule down. The prompt,
  where it reports and its trust stay the same, and a note is posted where
  the schedule reports.
- **Channels can tell agents how replies look there.** Slack uses this to say
  which formatting renders. A channel that doesn't set it gets the same
  prompt as before.

### Improved

- Scheduled and event-triggered runs now know they're carrying out a standing
  order rather than answering a person. They check details in the saved
  prompt against what's true now, and can end quietly when nothing has
  changed.
- In Slack, when an agent writes to a teammate agent as `@Name`, or starts a
  message with `Name,`, it becomes a real mention, so the teammate gets it.
- Slack reads text files of types it doesn't recognize, like `.pen` designs,
  instead of passing along only the filename. Binary files are still only
  named.
- When a Slack message names an agent but doesn't start a turn, the daemon
  log says why.
- `stratus logs --agent <id>` now includes that agent's Slack and permission
  lines.
- `memory.remember` tells agents never to save a secret, and to replace a
  fact that changed instead of adding a second one.

### Fixed

- An approval that was waiting when you stopped or restarted the daemon is
  asked again instead of being denied.
- Agents on the Claude Code provider (Claude subscription sign-in) now pick
  up an edited soul, new memories, skills and today's date in conversations
  that were already open. Before, each conversation kept the instructions and
  date from its first turn.
- **Security:** Slack no longer follows a link placed at the name of a file a
  tool returned. A symbolic or hard link is refused instead of uploaded, and
  the daemon log says why. `browser.screenshot` no longer writes through a
  link either: it only ever creates a new file.
- When you say `stop` in Slack, the line naming the background tasks it
  stopped now waits until those tasks have actually ended.
- `schedule.every` and `schedule.at` refuse a first run after the year 9999.
  Before, a schedule like that ran over and over.

## 0.15.0 (2026-12-08)

### Before you upgrade

- **The dashboard is its own package now.** `@stratusagent/dashboard`
  releases on its own schedule from
  [stratuslabs/plugins](https://github.com/stratuslabs/plugins) instead of
  alongside the CLI. `stratus dashboard` installs the latest page,
  `stratus update` updates an installed dashboard, and the Docker image pulls
  the page from npm.
- **There's no built-in agent anymore.** Every agent is a soul file. If you
  used the built-in `stratus` agent, the upgrade writes it out as
  `stratus.md` with the same definition, so nothing changes for you. A fresh
  `stratus setup` asks for your first agent's name, and a daemon with no
  agents starts and says so.
- **Rolling back to 0.14.x:** remove any `front:` block from your souls
  first, because 0.14.x refuses a soul that has one. 0.14.x also goes back to
  its built-in `stratus` agent. We haven't run a rollback, so treat this as
  untested.
- **Agents can send files.** The new `fs.share` tool is on for souls with
  `tools: ["*"]`, `fs.*`, or no `tools:` list. If a soul lists its `fs` tools
  one by one, add `fs.share` to give it the tool.
- **`--format` errors have new wording:** `Unsupported --format: <value>. Use
  text or json.` Update any script that matches the old text.
- **Some flags that used to be ignored are now refused:** `--trust` on
  `memory` actions other than `list` and `reassert`, `--format` on
  `memory export`, and `--agent` on `credentials`.
- **A broken `./stratus.config.json` no longer stops runs.** If the config
  found in the current folder can't be read, it's skipped with a warning and
  your global config applies. `--config` and `STRATUS_CONFIG` pointing at a
  broken file still fail.

### New

- **Agents can send you files.** `fs.share` sends a file from the agent's
  workspace, like a chart, a PDF or a CSV, into the Slack thread or DM it's
  replying in. It sends a copy taken when the agent shares it, and refuses
  files over 50 MB.
- **A fast model for conversation.** A `front:` block in a soul picks a
  quicker model, and optionally a provider and tools, for turns where a
  person is waiting. Everything else keeps the agent's main model. Put the
  front on an API provider, since `front.provider` picks a provider, not a
  sign-in.
- **Follow-ups reach a running background task.** `agent.messageTask` passes
  a message into a background task the conversation started, and the task
  reads it at its next step. Tasks on the Codex provider can't take one
  mid-task; their outcome lists the follow-ups instead.
- **Gemini can use tools on the `openai` provider.** Gemini models on an
  OpenAI-compatible endpoint now keep working across tool steps. The recipe
  is in [the config reference](docs/reference/config.md). So far this has
  been tested against a stand-in endpoint, not a live Gemini key.
- **Delete an agent** from the dashboard, or with
  `DELETE /api/v1/agents/:id`. Its soul moves to `~/.stratus/removed-agents/`,
  its schedules are cancelled and its grants revoked. Its conversations,
  memory and workspace are kept.
- **Conversation titles and search** in the dashboard and the control API.
- **`stratus skills --format json`** lists skills as data. Contributed by
  @tyuou2.
- **A phone calls guide** for the Vapi plugin:
  [docs/guides/phone.md](docs/guides/phone.md).

### Improved

- `stratus <command> --help` shows that command's help and lists every flag
  it takes. A usage error is one line pointing you at help.
- `stratus doctor` lists the running daemon's agents with the provider and
  model each one runs on. `doctor` and `health` notice a daemon running
  without the control API, and say when `stratus update` is migrating your
  home.
- Docs and `doctor` explain that a soul's provider pin outranks
  `STRATUS_PROVIDER` under `stratus serve`.
- Every `--format` error names the values it accepts. Contributed by
  @imshah-id.
- The daemon log records how long each turn took, how many tool calls it
  made, and how long it waited on approvals.
- In a Slack DM, messages queued behind a running turn no longer stack up
  "Thinking…" rows. The newest message carries the one status.
- In Slack, a message that's only the agent's tag gets a reply.
- The dashboard has official Claude, OpenAI and Slack marks, says "Stratus
  Agent", names the page in each tab title, shows an agent's front, and lists
  grants for agents no longer on the roster.
- Dependency updates, including the Anthropic SDK 1.17.0, the Claude Agent
  SDK 0.3.337, the Codex SDK 0.174.0 and the Slack Web API 8.6.0.

### Fixed

- `stratus setup` saves nothing if its input ends before you answer
  anything.
- Real models no longer get the `demo.echo` tool. It's only for the demo
  provider.

Thanks to @imshah-id and @tyuou2 for their contributions to this release.
