# Configuration

## Where settings come from

Precedence, highest first:

1. **Flags** — `--provider`, `--model`, `--soul`, …
2. **`STRATUS_*` env vars** — `STRATUS_PROVIDER`, `STRATUS_MODEL`,
   `STRATUS_SOUL`, `STRATUS_CONFIG`, …
3. **Soul file hints** — a soul's `provider:`/`model:` frontmatter
4. **Config file** — a project-local `stratus.config.json` outranks the
   global `~/.stratus/config.json`. One that can't be read or parsed is
   skipped with a warning, and the global file applies; a file you name with
   `--config` or `STRATUS_CONFIG` has to load, or the run fails

That order is for a run (`stratus run`, `stratus chat`). Under `stratus
serve`, one environment serves every agent, so `STRATUS_PROVIDER` and
`STRATUS_MODEL` are daemon-wide defaults instead, and each pin in a soul
outranks its own variable: `provider:` beats `STRATUS_PROVIDER`, and
`model:` beats `STRATUS_MODEL`. A setting the soul doesn't pin still
follows the variable. When a `provider:` pin moves an agent off the
daemon-wide default provider, and that default isn't `demo`, the default's
model, endpoint (`STRATUS_BASE_URL`) and generic key (`STRATUS_API_KEY`)
were chosen for another service, so that agent doesn't get them.

When none of these names a provider, a run uses the one provider you have
signed in to and says so. A ChatGPT sign-in counts once it allows using your
ChatGPT plan. With no sign-in, or more than one, the run is refused with a
pointer to `stratus setup`. The offline `demo` model runs only
when something names it.

`stratus setup` writes the global file for you; a project can carry its own
`stratus.config.json` (start from
[`stratus.config.json.example`](../../stratus.config.json.example)), and
`--config <file>` / `STRATUS_CONFIG` load a specific one.
[`stratus doctor`](../guides/troubleshooting.md) prints what a run would
use right now and which file or env var decided each setting.

Setup writes only the keys its own menus set, and carries every other key
it finds through unchanged — the `api` and `principals` blocks, and the
`vision`, `promptCache`, `promptCacheTtl`, and `language` preferences. The `plugins` and
`approvals` blocks have menus, and those menus edit what they read: a plugin
switched off keeps its settings under `enabled: false`, and per-agent
`agents` overrides and `toolRisks` entries setup never asks about survive
every pass. See [Setup](../start/setup.md#where-everything-lands).

## Every key the config file accepts

```json
{
  "provider": "anthropic",
  "model": "claude-opus-5-5",
  "apiKeyEnv": "ANTHROPIC_API_KEY",
  "soul": "./examples/souls/blair.md"
}
```

| Key | What it sets |
| --- | --- |
| `provider` | `anthropic`, `openai`, `codex`, `demo`, or the name a [plugin provider](../guides/extending.md#providers) registers (`ollama`) |
| `model` | Model for that provider |
| `baseUrl` | Override the provider API base URL (local models, proxies). For `anthropic`, a proxy there receives the key as `Authorization: Bearer <key>` and API version `2026-10-21` |
| `apiKeyEnv` | Name of the environment variable holding the API key — trusted configs only, see below |
| `systemPrompt` | System prompt for the run — trusted configs only, see below |
| `soul` | Path to a soul file: a leading `~/` is your home directory, and any other relative path is resolved against the working directory — trusted configs only, see below |
| `fallbackModel` | Model to retry with when the default model errors mid-run |
| `fallbackProvider` | Provider serving the fallback model — defaults to the main provider; a plugin provider's name works here too |
| `fallbackBaseUrl` | Base URL for an OpenAI-compatible fallback (e.g. a local model) |
| `promptCache` | Cache the stable head of each Anthropic request. Default `true` — see below |
| `promptCacheTtl` | How long a cache entry lives: `5m` (default) or `1h` |
| `maxTokens` | Per-turn output cap sent to Anthropic. Default `16000`, or `64000` on a streamed turn (what the daemon runs) at `xhigh` or `max` effort; lower it for a model or proxy whose ceiling is below that, raise it for longer answers — see below |
| `language` | The language every agent writes in, as a tag (`en-GB`, `en-AU`, `fr`). Default `en-US`. A soul's own `language:` outranks it for that agent; anything that is not a tag is refused when the file is read. Allowed in a project-local config: it changes how agents write, nothing they may do — see [Agents](../concepts/agents.md#language) |
| `vision` | Whether an OpenAI-compatible model takes images — the main one or the fallback, it is one setting. Default `true`; set `false` for a text-only model, which would otherwise reject every turn of a session an image was sent to — see [Slack](../guides/slack.md#sending-an-image) |
| `approvals` | Approval policy: `posture` (`open`, the default, runs gated tools without asking; `guarded` asks; `review` runs them until a conversation reads outside content, then lets `rules` and a reviewer model decide, with `review.model`, `review.shadow` and `review.timeoutMs`), plus how a daemon asks and what it remembers — trusted configs only, see below and [Approvals](../guides/approvals.md#the-review-posture) |
| `principals` | Which channel senders are each agent's operator: `slackUsers` (Slack user ids), and whether anyone else gets a turn at all: `admit` (`principals`, the default, or `anyone`), each with a per-agent `agents` sub-block — trusted configs only, see below. `stratus people` lists and changes these lists and `approvals.slackApprovers` |
| `slack` | How agents' replies appear in Slack: `replies` is `final` (the default — Slack's loading status while the agent works, what it writes before each tool posted as the tool starts, then the finished reply), `stream` (a `…` placeholder edited as the reply is written) or `texts` (`final` with each paragraph posted as its own message, at most five, with a code block or a quote kept in one, except that a reply tagging another agent stays one message), with a per-agent `agents` sub-block; `busyReaction` (default `true`, top level or per agent) puts :eyes: on a person's message that arrives while the agent is working, and `false` turns it off; per agent only, `homeChannels` lists channel ids where it answers top-level messages without a mention, and `homeThreads` (default `true`) also answers an untagged reply in a thread there that is the agent's, whatever its `listens` (`false` leaves those to `listens`); `agentMentions` (default `false`, top level or per agent) lets an agent answer other team agents' bots that mention it, with `team` (name to Slack bot user id, for agents on other daemons) and per-agent `agentMentionsFrom` to narrow who — trusted configs only, see [Slack](../guides/slack.md#how-replies-appear), [home channels](../guides/slack.md#a-home-channel) and [agents tagging each other](../guides/slack.md#when-agents-tag-each-other) |
| `api` | Control API binding for `stratus serve` — trusted configs only, see below |
| `events` | The events listener for `stratus serve`: `listen` (`host`, `port`, default `127.0.0.1:4124`), `maxBodyBytes`, and `sources` by id, each with `verify` (`github` or `standard-webhooks`) and `secrets` (credential names). Nothing listens until a source is named — trusted configs only, see [Events](../guides/events.md) |
| `plugins` | Plugins to load, keyed by package name — trusted configs only, see below |
| `executor` | Which executor runs tool calls: `local` (the default) or the name a [plugin executor](../guides/extending.md#executors) registers — trusted configs only, see below |
| `memoryStore` | Which store backs agent memory: `file` (the default) or the name a [plugin memory store](../guides/extending.md#memory-stores) registers — trusted configs only, see below |
| `maxTurns` | How many tool turns one message may take before the agent stops and reports where it got to. Default `40` — trusted configs only, see below |
| `agentMaxTurns` | Per-agent replacements for `maxTurns`, keyed by agent id. Trusted configs only |
| `turnMinutes` | The longest one turn may run, in minutes, before it is stopped and fails saying why. Time spent waiting on an approval doesn't count. `0` means no limit. Default `120` — trusted configs only, see [how long one turn may run](#how-long-one-turn-may-run) |
| `agentTurnMinutes` | Per-agent replacements for `turnMinutes`, keyed by agent id: `{ "atlas": 240 }`, `0` for no limit on that agent. Trusted configs only |
| `autoContinue` | Agents that keep working past their budget instead of stopping to ask, keyed by agent id: `true` (no cap) or a number of extra budgets per message. Off for agents not listed. Trusted configs only. See [how many turns one message may spend](#how-many-turns-one-message-may-spend) |
| `concurrentScheduledTurns` | How many of an agent's schedules may run a firing at once, keyed by agent id: `{ "atlas": 2 }`. 1 for agents not listed; one schedule never overlaps itself whatever the number. Trusted configs only. See [Schedules](../guides/schedules.md#limits) |
| `tasks` | Background tasks: `enabled` (default `true`) lets an agent's `agent.delegate` call pass `background: true`, and `maxRunningPerAgent` caps how many one agent has running at once, keyed by agent id: `{ "atlas": 5 }`, 3 for agents not listed. Trusted configs only. See [Background tasks](#background-tasks) |

Credentials stored by setup live in `~/.stratus/credentials.json`
(owner-read-only) and are **endpoint-bound**: a credential saved for one
endpoint is never sent to an endpoint a project-local config selects. See
[Security](../concepts/security.md).

That file also holds every **channel's transport secrets**, under
`channels.<kind>.<agentId>` — Slack's app and bot tokens, and whatever a
[plugin channel](../guides/extending.md#channels) documents for its kind.
They are the daemon's own, never an agent's: nothing resolves them through
a soul's `credentials:` list.

That file also holds **named credentials** — the `search.apiKey` a search
backend asks for, and whatever the ecosystem asks for next. They are a
different kind of thing from a provider sign-in: a sign-in is the daemon's
own, while a named credential is an *agent* capability, gated by that
agent's `credentials:` soul list and resolved per call — the agent's own
entry first, then the fleet's shared one, then the environment. Add one with
[`stratus credential set`](./cli.md); never write a key into a config file,
which is a file people commit.

And it holds **per-agent provider sign-ins**, under
`agentSignIns.<agentId>.anthropic`: one agent's own Claude subscription,
which outranks the shared Anthropic sign-in and the Anthropic environment
keys for that agent only. It is model-provider authentication, not a named
credential, so no soul lists it and no tool resolves it. Add one with
[`stratus signin set anthropic --agent <id>`](./cli.md); see
[Setup](../start/setup.md#one-agent-on-its-own-claude-subscription).

## An OpenAI-compatible endpoint, such as Gemini

The `openai` provider speaks the Chat Completions format, so an endpoint
that speaks it too works through `baseUrl`. Google's Gemini models, for
example, in `~/.stratus/config.json`:

```json
{
  "provider": "openai",
  "baseUrl": "https://generativelanguage.googleapis.com/v1beta/openai/",
  "model": "gemini-4-neon",
  "apiKeyEnv": "GEMINI_API_KEY"
}
```

- Set it in `~/.stratus/config.json` or a file you pass with `--config`.
  A project-local config may name the `baseUrl`, but no key is sent to it,
  and `apiKeyEnv` is read only from a trusted config (see below).
  `GEMINI_API_KEY` has to be set wherever Stratus runs, the daemon included.
- `gemini-4-neon` is not on Google's free tier, so it needs a paid-tier key.
- Stratus sends no output cap on this format, so the endpoint's default
  applies: 65,536 tokens for `gemini-4-neon`.
- Gemini attaches a signature to each tool call and refuses the next step
  unless the call comes back with it. Stratus keeps it with the session and
  sends it back to the endpoint that sent it, so tool use works across steps,
  approval waits and restarts. Tool calls another model made earlier in the
  same turn have none, so a fallback onto Gemini in the middle of a turn
  that already used tools is refused.

## How long an answer may be

Anthropic requires a per-turn output cap, and `maxTokens` sets it. The
default is 16000. A streamed turn at `xhigh` or `max` effort defaults to
64000 instead, the starting point the effort docs give for those levels,
where thinking alone can outrun 16000. Setting `maxTokens` replaces both.

```json
{
  "maxTokens": 4096
}
```

A reply that hits the cap is **refused, not returned**: the model was still
going, so what arrived is a fragment, and a fragment delivered as an answer
reads exactly like a complete one. The error names the cap that was in
force.

Two reasons to set it:

- **Lower**, for a model or a `baseUrl` proxy whose own ceiling is under
  the default. The adapter takes whatever model name you give it, so it
  cannot know — and a cap above what the endpoint accepts is refused
  before anything is generated, on every turn.
- **Higher**, for agents that write long answers. Past roughly 20000 this
  only works where the request streams: the Anthropic SDK refuses a
  non-streaming call whose cap puts its estimated duration past ten
  minutes. `stratus serve` streams, so a daemon can go higher; `stratus
  run` cannot always.

A configured Anthropic `fallbackModel` runs under the same cap, like
`promptCache` and `promptCacheTtl` — one setting for the daemon, applying
to whichever Anthropic model ends up serving the turn. That matters most
here: a fallback left on the default would fail every request from the
moment it took over.

It is not a budget — nothing is spent for being allowed, only for what the
model actually writes. The other providers ignore it: the harnesses choose
their own cap, and the OpenAI-compatible adapter sends none, so there the
ceiling is the endpoint's own default.

## How many turns one message may spend

A dispatched turn calls the provider, runs whatever tools it asked for,
calls the provider again with the results, and repeats. `maxTurns` is the
ceiling on that loop — the point where one message stops working and
reports.

```json
{
  "maxTurns": 100
}
```

An agent that does long work can have its own budget, without raising
everyone's:

```json
{
  "maxTurns": 40,
  "agentMaxTurns": { "atlas": 300 }
}
```

`agentMaxTurns` replaces `maxTurns` for the agents it names, and the rest
keep the shared ceiling. It follows the same trust rule as `maxTurns`, and
not the soul, because a soul can come from someone else's template and a
budget spends your tokens. A daemon restart picks it up, and the startup
log names each agent's budget.

The default is 40. A message that uses all of them is not failed: the
agent gets one more call with its tools declared but not callable
(`tool_choice: none`) and a note saying it is out of steps, and answers
with what it did, what it found, and what is left. The session keeps every
step, so replying "continue" carries on with a fresh allowance. The note
is sent for that one call and never saved — it is the runtime speaking,
not the person.

An agent that should not stop to ask can keep going instead:

```json
{
  "autoContinue": { "nova": true, "atlas": 10 }
}
```

When one of these agents spends its budget while still working (its last
step called a tool), it gets another `maxTurns` (or `agentMaxTurns`) in the
same turn, with no wrap-up and nothing for anyone to type. `true` means no
cap; a number caps the extra budgets per message. It still stops to sum up:

- when it is stuck repeating the same failing call (kernel loop only — Anthropic and OpenAI-compatible providers; the claude-code and codex runtimes run their own loops and do not have this check);
- when its cap is reached;
- when somebody has sent it another message in that conversation that
  is still waiting when the budget runs out: they get the summary, and
  their message runs next.

Approvals, grants and trust labels apply exactly as they did. Off for every
agent not listed, because it spends tokens without a ceiling; the startup
log names the agents it is on for. It applies to the built-in model loop
(Anthropic and OpenAI-compatible providers) and to the `claude-code`
runtime, which carries on in the same Claude Code session with a fresh
budget. The `codex` runtime is not covered yet and wraps up as before. With
`true` there is no step ceiling, and a message that joins the turn mid-task
(below) doesn't end it, so a runaway turn ends with
[`stop` in Slack](../guides/slack.md#stopping-a-turn), a daemon restart, or
its [time limit](#how-long-one-turn-may-run).

**A message sent mid-task shares the budget.** On Slack, a message sent
while the agent works [joins the running turn](../guides/slack.md#how-replies-appear) at its
next step: under the `claude-code` runtime, with the result of the tool it
was running; not under the `codex` runtime, where it waits for the next
turn. It gets the steps the turn has left and adds none: the budget,
the auto-continue cap and the repeated-failure count below carry on as
they were, so a conversation that writes at every step can't keep one turn
going past its ceiling. A message that arrives once the turn is out of
steps isn't taken in: the turn wraps up, and the message runs next as its
own turn, with a budget of its own. A turn continued after a daemon
restart carries on with the steps it had already spent.

A provider that ignores the no-tools request and calls a tool anyway on
that last call fails the turn with `Session exceeded the maximum of N
provider turns`, and the call is not run. The first-party providers all
honor it.

**A loop ends sooner than the ceiling.** Three turns in a row where every
call fails with the same tool, the same input, and the same error stop the
message early, through the same wrap-up. The note names the tool and asks
the agent to say what keeps failing. A missing working directory, or a
gated tool refused in headless mode and called again, would otherwise
repeat until the 40th turn. A call whose input or error changes is the
agent trying something new and does not count, and a reply starts the
count over. This applies under a provider the kernel drives one call at a
time; the `codex` and `claude-code` runtimes run their own loops and
are bounded by `maxTurns` alone.

Raise it for agents that do long multi-step work — a shell, a migration,
walking a set of issues. Lower it for a fleet that answers questions, where
a long loop is more likely a mistake than a task.

It is a **spending** limit as much as a safety one, which is why it is
trusted-config only: a turn that loops 500 times costs 500 provider calls.
That cuts both ways, so a project-local config cannot lower it either. The
floor is 1, and 1 does not stop the daemon answering: the first provider
call is always allowed, so a question the agent can answer outright still
gets answered. Under a provider the kernel drives one call at a time
(`anthropic`, `openai`, and plugin providers of that shape), `maxTurns: 1`
means one round of tools: the tools the first call asks for run, and the
second call is the wrap-up, which reads their results but may not call
another. So an agent at 1 can read one file and answer from it, but not
read a second one on the strength of the first.

**The harness runtimes spend the ceiling differently.** `codex` and
`claude-code` hold their own loop inside a single provider call, so the
same number reaches them as an *inner* budget rather than a count of round
trips, and the two spend it differently from each other.

For `codex` it bounds hosted tool calls per run. At `maxTurns: 1` the first
tool call executes and the agent answers with its result; it is the
*second* that comes back refused as a tool error (`Turn budget
exhausted: ...`), which ends the run with whatever it has rather than
failing it. That is the case to watch: a ceiling too low shortens the work
into an answer that reads like a complete one.

For `claude-code` it is the Agent SDK's own turn cap. When the SDK ends a
run with `error_max_turns`, the provider resumes that SDK session once
with the same out-of-steps note and `maxTurns: 1`, and a tool called there
is refused without running — so the message ends with a summary, as under
a kernel-driven provider. Only a run that ran out with no session to
resume, or whose summary itself failed, fails the turn.

A delegated sub-session gets its own allowance rather than a share of its
parent's: `agent.delegate` starts a separate dispatch, and each dispatch is
held to this ceiling. The bound on delegation *depth* is a different
setting — see [Tools](../guides/tools.md).

## How long one turn may run

`maxTurns` counts steps; `turnMinutes` is the clock. A turn that runs
longer than 2 hours is stopped, however many steps it has left. It catches
what the step budget and the idle watchdog can't: a provider that doesn't
stream (the watchdog only watches streaming ones), a tool that never
returns, an `autoContinue: true` loop.

```json
{
  "turnMinutes": 60,
  "agentTurnMinutes": { "atlas": 240, "nova": 0 }
}
```

`agentTurnMinutes` replaces `turnMinutes` for the agents it names, and `0`
turns the limit off, for everyone or for one agent. Both follow the trust
rule of `maxTurns`: a project-local config can neither lift the limit nor
cut the operator's agents off. A daemon restart picks them up, and the
startup log says the limit and each agent with its own: `turn time limit:
2 hours per turn (atlas 4 hours, nova none)`.

- **What counts.** Wall-clock time from when the turn starts, tool calls
  and provider calls alike. Time the turn spends waiting on a person's
  [approval](../guides/approvals.md) doesn't: the clock stops when the
  question goes out and goes on, with the time already spent, once it is
  answered or expires. Deciding whether to ask (rules, the review model, a
  custom policy) is the turn's own time. A turn that delegates keeps its clock running while the
  delegated session works, and that session has a clock of its own.
- **What happens.** The turn is stopped the way a `stop` stops it: the
  call in flight is cancelled, the session keeps every step it finished,
  and the turn fails with `Stopped: this turn ran past its time limit of 2
  hours`, naming these settings. Slack posts it in the thread as the
  turn's failure. Replying carries on from where it got to, with a fresh
  clock.
- **Background tasks.** A task is one turn of its worker, so the worker
  agent's limit is the task's. A task past it ends `failed`, its outcome
  in the conversation that started it says why, and its slot is free.
- **Restarts.** A turn a restart continues starts a fresh clock, and so
  does one a restart finds parked on an approval, once it is asked again.
  A turn the limit stopped is failed, never continued.

## Background tasks

An agent that may delegate can pass `background: true` to
`agent.delegate`. The call returns a task id at once instead of waiting,
the work runs as its own delegated session, and its outcome is added to the
conversation that started it, once, when it ends, as a new turn: in
Slack, the agent's reply to it is a new message in the thread. The work
can be the agent's own, which needs no `delegates:` entry, or a
teammate's that `delegates:` allows. Only one level: a delegated session,
a task's worker included, can't start a task. Tasks are on unless
`tasks.enabled` is `false`.

```json
{
  "tasks": { "maxRunningPerAgent": { "atlas": 5 } }
}
```

- **Cap.** Each agent may have 3 tasks running, or the number
  `maxRunningPerAgent` gives it. A start past the cap is refused with an
  error the agent can pass on; nothing queues. Asking again for the same
  worker and prompt from the same conversation returns the task already
  running.
- **Restarts.** A stop or restart doesn't wait for a running task: it cuts
  it off, and the next start reports it interrupted in its conversation.
  It is never run again.
- **Time limit.** A task runs for at most its worker agent's
  [turn time limit](#how-long-one-turn-may-run), 2 hours unless
  `turnMinutes` or `agentTurnMinutes` says otherwise. Past it the task
  ends `failed`, saying it ran past its time limit, and frees its slot.
  Time waiting on an approval doesn't count.
- **Approvals.** A task's gated call is asked in the conversation that
  started it, as any delegated call is, and the request carries the task
  id (`taskId` on `tool.approval-requested` and on `GET /api/v1/approvals`
  rows), so a Slack prompt says which task is asking. The task shows
  `waiting_approval` until someone answers. With nobody answering, the
  approval timeout (15 minutes by default) denies the call and the task
  goes on from there.
- **Stop.** An approver's `stop` in a Slack conversation also stops the
  tasks that conversation started, and a line there names them
  ([stopping a turn](../guides/slack.md#stopping-a-turn)). Each task's
  outcome then arrives as cancelled. An agent stops its own with
  `agent.cancelTask`, and the operator any task with `stratus tasks
  cancel <id>`.
- **Follow-ups.** `agent.messageTask` passes a follow-up into a running
  task: the conversation that started it sends an edit or an addition,
  and the task's turn reads it at its next step, the way a message sent
  during a turn reaches that turn. Only that conversation can send one;
  another conversation with the same agent gets an error. A task that has
  ended, or that a stop was asked for, takes nothing and says so. A
  follow-up the task ended before reading is listed in its outcome notice.
  A task on Codex doesn't take messages mid-task yet, so every follow-up
  sent to one is listed there. Follow-ups wait in memory, so a restart
  loses them along with the task. The tool is `safe`, and is asked about
  first once the conversation has read outside content, like
  `agent.delegate`.
- **Seeing them.** An agent lists its own with `agent.tasks`.
  `stratus tasks` lists the running daemon's tasks: every
  one running or whose outcome isn't in its conversation yet, newest
  first, then the 20 most recently finished, with the status, agent,
  steps, task id, and whether the outcome is in the conversation.
  `--agent <id>` narrows it to the tasks one agent started, and
  `--format json` adds the conversation and worker session ids. It never
  shows what a task was asked or answered: that stays in the two sessions.
  The control API has the same list at `GET /api/v1/tasks` (`?agent=<id>`)
  and the cancel at `POST /api/v1/tasks/<id>/cancel`; both need the
  operator token or a dashboard sign-in. A cancel with the token is named
  "from the CLI" in the notice, and one from a dashboard sign-in "from the
  dashboard". Each task's start and end is also an event, `task.started`
  and then `task.completed`, `task.failed`, `task.cancelled` or
  `task.interrupted`, with `task.waiting-approval` each time it starts
  waiting on an approval, in the daemon log and on the control API's event
  stream, with ids only.
- **Off.** `enabled: false` refuses `background: true` with an error
  saying so, and agents no longer get `agent.tasks`, `agent.cancelTask` or
  `agent.messageTask`.
  Tasks a previous run left are still settled at startup, and `stratus
  tasks` still lists them.

`stratus serve` names the setting when it starts (`background tasks: on,
up to 3 running per agent (atlas 5)`, or `background tasks: off
(tasks.enabled is false)`). A project-local
`stratus.config.json` can't set `tasks`. A value that isn't one (a cap of
0, `"enabled": "yes"`) is refused when the config loads, so the daemon
doesn't start on it, and the error names the entry.

## Prompt caching

`promptCache` marks the stable head of each Anthropic request — the tool
definitions and the persona/skills system block — as cacheable. Those bytes
are identical on every turn of an agent's life, and a cache read costs about a
tenth of a full input token, so for an always-on roster this is usually the
largest single line in the bill.

**It is on by default, and there is one case where turning it off is right.**
A cache write costs 1.25x an uncached read, and the second request is what
pays it back. An agent that takes exactly one turn per burst — a schedule that
fires, says one thing, and stops — never reads its prefix back and pays the
premium every time. `"promptCache": false` is the honest setting there.

`promptCacheTtl` is `5m` unless you say otherwise, and `5m` is right far more
often than it looks. A cache *read* refreshes the entry's timer for free, so
an agent holding a conversation keeps a 5-minute entry alive indefinitely. The
gap that matters is between an agent's **bursts**, not between its turns —
`1h` earns its doubled write price only when those bursts are 5 to 60 minutes
apart.

Both keys apply to the Anthropic provider only. The Claude Code and Codex
runtimes assemble their own prompts inside their SDKs, and the
OpenAI-compatible dialect caches by a different mechanism that varies per
vendor.

Whether it is working is not a guess: `GET /sessions/:id` reports
`cacheReadTokens` per provider call. Zero across repeated turns of one
conversation means something in the prefix is changing.

## Trusted-config-only settings

Some settings are read **only** from a config you chose yourself — the
global `~/.stratus/config.json`, or a file passed with `--config` /
`STRATUS_CONFIG`. An auto-discovered project-local `stratus.config.json`
ships in any repository you clone, and none of these is a decision a clone
gets to make; a project config that tries is ignored. The three blocks say
so with a warning naming the file. A project config that says nothing
about a block leaves the global file's block in force — a clone that
cannot set a policy cannot make one disappear either, so `stratus serve`
started inside a repository still runs under your own `principals`. `apiKeyEnv` has no such channel — it is
read while a run's provider is being resolved, before anything is logging —
so the provider's own default variable is substituted quietly, and the
setting is named in the missing-key error you get if that variable is not
set.

| Setting | Decides | Documented in |
| --- | --- | --- |
| `plugins` | Which code runs in the daemon's process, with what settings | [Tools](../guides/tools.md) |
| `executor`, `memoryStore` | Which of that code an agent's commands run in, and where its memories are written — a cloned repo swapping a sandbox for the host is the downgrade this refuses | [Extending](../guides/extending.md) |
| `approvals` | Who may authorize an agent's tool calls, and how | [Approvals](../guides/approvals.md) |
| `principals` | Whose messages an agent takes as its operator's; everyone else gets no turn, or arrives as `unknown` under `admit: "anyone"` | [Slack](../../packages/channel-slack/README.md#who-counts-as-the-operator), [Memory](../concepts/memory.md#where-a-fact-came-from) |
| `slack` | How the daemon's agents post into your workspace | [Slack](../guides/slack.md#how-replies-appear) |
| `api` | Which interface and port a daemon binds, and the address credential links point at | [Remote access](../guides/remote-access.md) |
| `events` | Whether a second port opens for deliveries, on which interface, and who may wake the daemon's agents | [Events](../guides/events.md) |
| `maxTurns` | How long a loop one message can buy, which is both a runaway guard and a spending limit | [Always on](../guides/always-on.md#how-many-turns-one-message-may-spend) |
| `concurrentScheduledTurns` | How many unattended turns one agent runs at once, which multiplies what its schedules can spend | [Schedules](../guides/schedules.md#limits) |
| `tasks` | Whether agents start work nobody waits on, and how much of it runs at once | [Background tasks](#background-tasks) |
| `apiKeyEnv` | Which environment variable this process reads a secret out of | [Security](../concepts/security.md) |
| `soul`, `systemPrompt` | What the agent is told it is and what it may do — a persona in a cloned repo is a system prompt written by whoever pushed it. `--soul` and `STRATUS_SOUL` still name one; the run says once, on stderr, what the file asked for and did not get, and `stratus serve` says it once at startup, whether or not its runtime resolves | [Security](../concepts/security.md) |

Each block's keys and shape are documented in its own guide. `approvals`,
`principals`, `slack`, and each plugin's entry also take a per-agent `agents`
sub-block, where an agent's entry overrides the defaults above it key by key
(an explicit `"slackUsers": []` excludes an agent from a shared list); the `api` block
has no per-agent form — its keys are exactly `enabled`, `host`, `port`, and
`publicUrl`.

`baseUrl` is the one setting a project config may still set and have
honored — pointing a repository at a local model is the reason it exists —
but **no API key is sent to an endpoint an untrusted config named**, a
stored sign-in and an exported environment variable alike. The run is
refused rather than quietly redirected to the provider's official endpoint,
which would be a surprising bill and a prompt sent somewhere you did not
choose. Trust the file with `--config <path>`, or move the base URL into
`~/.stratus/config.json`.
