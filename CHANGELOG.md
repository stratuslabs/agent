# Changelog

What changed in each Stratus Agent release, written for the people who run
it. Each version's GitHub Release carries the same notes. Until 1.0, a minor
release (0.15.0) can change defaults and contracts, so read its "Before you
upgrade" section first.

Older releases are listed on
[GitHub Releases](https://github.com/stratuslabs/agent/releases).

## 0.15.2 (2026-12-10)

### Before you upgrade

- **A front now answers as the agent itself.** A soul's `front:` block no
  longer picks its own model. Front turns, the ones where someone is
  waiting (a channel message, `stratus chat`, a background task's outcome
  notice), run on the agent's own model and provider, configured fallback
  included. They keep what makes them quick: the quick tool set, the 8-step
  cap, and handing longer work to a background task. `front:` on its own
  turns the front on, and a `tools:` list inside it still replaces the
  quick set. A `model:` or `provider:` line inside `front:` is ignored, and
  `stratus serve` says so once when it loads your agents. If you might roll
  back to 0.15.0 or 0.15.1, leave that `model:` line in: those versions
  refuse a `front:` block without one.
- **For hosts and embedders:** in `GET /agents`, `front.model` is now always
  the agent's own model. `createFallbackWrappedProvider` from
  `@stratusagent/state` no longer takes a fifth `options` argument, since
  its only option, `perCall`, is gone.

### New

- **Agents know what time it is.** Every message a turn runs on now opens
  with when it was sent, like `(sent Thursday 2026-12-10 10:15 UTC)`, on
  every provider. Agents don't need to run `date` to learn the day, and they
  can tell how old an earlier message is. The time comes from the message
  itself, so a turn that waited on an approval or a restart still reads as
  sent when it was sent. The system prompt is unchanged, so prompt caching
  keeps working. Plugins can match the line with `sentAtMark` from
  `@stratusagent/core`.

### Improved

- **A file-only message gets an answer.** In Slack, if you tag an agent or
  DM it with nothing but a file it can't open, such as a binary design file,
  it now gets a turn that names each file and why it couldn't be read, so it
  can ask for an export or a paste instead of staying silent. Another
  agent's file-only tag still gets no turn.
- **Releases are smoke-tested before they publish.** Each release tag now
  installs the packages the way a user would, starts the daemon and runs the
  release checks on a macOS runner, and publishing to npm waits for that to
  pass.

### Fixed

- **Token counts you can add up on Claude Code.** On the Claude Code
  provider, each turn of a resumed conversation used to record the whole
  session's running token total as its own, so the numbers grew every turn
  and anything summing them overcounted. Each turn now records only its own
  tokens.
- **Security: `stratus run` and `stratus chat` mask your secrets.** Their
  fallback-model warning and failure text printed a provider's error as-is,
  so an error that quoted a stored credential showed it in your terminal.
  They, and the setup test run, now mask stored credentials and provider
  keys the way the daemon does.
- **Security: hardening from code scanning.** A malformed HTML tag in a web
  search snippet could make cleaning it up take seconds; that now runs in
  linear time, as do trimming the Anthropic key and reading the control
  API's `Authorization` header. Fetching a skill or template source passes
  `--` to `git clone`, so a URL can never be read as a git option.

## 0.15.1 (2026-12-10)

### Before you upgrade

There are no config or state migrations, but two changes show up on the
first turn:

- **Agents get a sharper default playbook.** The shared guidance every agent
  gets ahead of its own persona was rewritten. Personas are untouched, but
  agents now:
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
- **Slack shows that your message landed.** A message you send while the
  agent is mid-turn gets an :eyes: reaction instead of sitting there with no
  sign it was seen. It's on by default. To turn it off, set
  `busyReaction: false` in your config's `slack` block, or per agent under
  `slack.agents.<id>`. It uses the `reactions:write` scope your Slack app
  already has.

### New

- **Agents can back off their own schedules.** With the new
  `schedule.extend` tool, an agent can make one of its recurring schedules
  run less often without waiting on an approval, so a check that keeps
  finding nothing can slow itself down. It can only slow a schedule: the
  prompt, where it reports and its trust stay the same, and a note is posted
  where the schedule reports.
- **Replies formatted for the channel they land in.** A channel plugin can
  now tell agents which formatting renders there, and Slack does. A channel
  that doesn't set it gets the same prompt as before.

### Improved

- **Scheduled runs act like standing orders.** Scheduled and event-triggered
  runs are told the prompt is their own saved instruction, not a person
  writing. They check details in it against what's true now before acting,
  and can end quietly when nothing has changed instead of posting "no
  change".
- **Agents can reach each other in Slack.** When an agent writes `@Name`, or
  starts a message with `Name,`, for a teammate agent, Slack gets a real
  mention, so the teammate actually sees it.
- **More files reach the agent.** Slack reads text files of types it doesn't
  recognize, like `.pen` designs, instead of passing along only the
  filename. Binary files are still only named.
- **See why an agent stayed quiet.** When a Slack message names an agent but
  doesn't start a turn, the daemon log says why.
- **`stratus logs --agent <id>` shows the whole picture**, now including that
  agent's Slack and permission lines.
- **Memory that stays clean.** `memory.remember` tells agents never to save a
  secret, and to replace a fact that changed instead of adding a second one.

### Fixed

- **A restart no longer costs you a pending approval.** An approval that was
  waiting when you stopped or restarted the daemon is asked again instead of
  being denied.
- **Claude Code conversations stay current.** On the Claude Code provider
  (Claude subscription sign-in), conversations that were already open now
  pick up an edited soul, new memories, skills and today's date. Before,
  each conversation kept the instructions and date from its first turn.
- **Security: Slack won't upload what a link points to.** If a file a tool
  returned turns out to be a symbolic or hard link, Slack refuses to upload
  it, and the daemon log says why. `browser.screenshot` no longer writes
  through a link either: it only ever creates a new file.
- **Stop means stopped.** When you say `stop` in Slack, the line naming the
  background tasks it stopped now waits until those tasks have actually
  ended.
- **No runaway far-future schedules.** `schedule.every` and `schedule.at`
  refuse a first run after the year 9999. Before, a schedule like that ran
  over and over.

## 0.15.0 (2026-12-08)

### Before you upgrade

- **The dashboard updates on its own.** `@stratusagent/dashboard` now
  releases from [stratuslabs/plugins](https://github.com/stratuslabs/plugins)
  on its own schedule, so dashboard fixes no longer wait for a CLI release.
  `stratus dashboard` installs the latest page, `stratus update` updates an
  installed dashboard, and the Docker image pulls the page from npm.
- **Every agent is a soul file now.** The built-in agent is gone. If you used
  the built-in `stratus` agent, the upgrade writes it out as `stratus.md`
  with the same definition, so nothing changes for you. A fresh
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
- **Flags that did nothing now fail loudly:** `--trust` on `memory` actions
  other than `list` and `reassert`, `--format` on `memory export`, and
  `--agent` on `credentials` are refused instead of ignored.
- **A broken `./stratus.config.json` no longer stops runs.** If the config
  found in the current folder can't be read, it's skipped with a warning and
  your global config applies. `--config` and `STRATUS_CONFIG` pointing at a
  broken file still fail.

### New

- **Agents can send you files.** With `fs.share`, an agent can hand you the
  chart, PDF or CSV it made, right in the Slack thread or DM it's replying
  in. It sends a copy taken at the moment it shares, and refuses files over
  50 MB.
- **A quick model for conversation.** A `front:` block in a soul puts a
  faster model, and optionally its own provider and tools, on the turns where
  a person is waiting. Everything else keeps the agent's main model. Put the
  front on an API provider, since `front.provider` picks a provider, not a
  sign-in.
- **Steer a background task while it runs.** `agent.messageTask` passes a
  follow-up into a background task the conversation started, and the task
  reads it at its next step. Tasks on the Codex provider can't take one
  mid-task; their outcome lists the follow-ups instead.
- **Gemini can use tools on the `openai` provider.** Gemini models on an
  OpenAI-compatible endpoint now keep working across tool steps. The recipe
  is in [the config reference](https://github.com/stratuslabs/agent/blob/v0.15.0/docs/reference/config.md). So far this has
  been tested against a stand-in endpoint, not a live Gemini key.
- **Delete an agent without losing its history.** Remove one from the
  dashboard, or with `DELETE /api/v1/agents/:id`. Its soul moves to
  `~/.stratus/removed-agents/`, its schedules are cancelled and its grants
  revoked, while its conversations, memory and workspace are kept.
- **Find conversations by title.** Conversations have titles you can search,
  in the dashboard and the control API.
- **`stratus skills --format json`** lists skills as data for your scripts.
  Contributed by @tyuou2.
- **Phone calls with the Vapi plugin**, set up step by step in
  [the phone guide](https://github.com/stratuslabs/agent/blob/v0.15.0/docs/guides/phone.md).

### Improved

- **Help right where you need it.** `stratus <command> --help` shows that
  command's help and lists every flag it takes, and a usage error is one line
  pointing you there.
- **`stratus doctor` shows what's actually running:** the daemon's agents,
  with the provider and model each one runs on. `doctor` and `health` also
  notice a daemon running without the control API, and say when
  `stratus update` is migrating your home.
- **No guessing which provider wins.** Docs and `doctor` explain that a
  soul's provider pin outranks `STRATUS_PROVIDER` under `stratus serve`.
- **`--format` errors tell you the fix** by naming the values they accept.
  Contributed by @imshah-id.
- **See where a turn's time went.** The daemon log records how long each turn
  took, how many tool calls it made, and how long it waited on approvals.
- **Calmer Slack DMs.** Messages queued behind a running turn no longer stack
  up "Thinking…" rows. The newest message carries the one status.
- **A bare tag gets an answer.** In Slack, a message that's only the agent's
  tag gets a reply, so you can check it's there.
- **Dashboard polish:** official Claude, OpenAI and Slack marks, "Stratus
  Agent" naming, the page name in each tab title, a view of an agent's front,
  and grants listed for agents no longer on the roster.
- **Dependency updates**, including the Anthropic SDK 1.17.0, the Claude
  Agent SDK 0.3.337, the Codex SDK 0.174.0 and the Slack Web API 8.6.0.

### Fixed

- **Setup can't half-save.** `stratus setup` saves nothing if its input ends
  before you answer anything.
- **Real models don't see the test tool.** `demo.echo` is only offered on the
  demo provider.

Thanks to @imshah-id and @tyuou2 for their contributions to this release.
