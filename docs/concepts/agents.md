# Agents

Stratus agents are designed to work like a teammate, not a stateless bot:

- **One identity everywhere.** An agent's memory is keyed to the agent —
  never to a session or channel — so what they learn in one thread they
  know in every other conversation. See [Memory](./memory.md).
- **Scoped access.** Each agent has its own tool allowlist and its own
  credential allowlist. An agent can only call the tools it was given, and
  can only resolve the secrets it was granted.
- **Delegation.** An orchestrator agent uses the `agent.delegate` tool to
  hand a task to a teammate and gets their reply back — the teammate runs
  with *their own* memory, tools, and credentials. Who it may hand work to
  is its soul's `delegates:` list — agent ids, or `*` for anyone on the
  roster — and, like `credentials:`, omitted means nobody: running a turn
  as another agent is the lateral move an injected prompt would ask for.
  Because `*` means anyone, no agent may have it as an id: a soul that
  declares `id: *` is skipped at load with a message naming the fix, and
  its sessions, memory, and credentials stay on disk under that id. The
  registry refuses the id too, so a definition built in code cannot put
  it on the roster either.
  With `background: true` the work runs as a
  [background task](../reference/config.md#background-tasks) instead: the
  call returns a task id at once, the conversation stays free, and the
  result arrives in it as a new message when the task ends. An agent can
  start a task as itself, which needs no `delegates:` entry.
- **Routing.** `createAgentRouter` maps inbound work (a channel, a mention,
  a message) to the right agent, so the same person consistently answers in
  the same places.

## Your first agent

No agent is defined in code: every agent is a soul file you can read and
edit. `stratus setup` makes your first one if there is none (it asks for a
name; Enter keeps Stratus) and sets it as the default, the agent a turn
reaches when it names none. `stratus agent new` makes one too, and offers to
make it the default.

Until there is one, `stratus run` and `stratus chat` exit saying how to make
one, and a daemon starts but fails each turn with the same advice
(`stratus doctor` says so too). A daemon that started before you made one
keeps serving nobody until it reloads, so restart it (`stratus restart`).
On a server or container with fresh state, run `stratus setup` or
`stratus agent new` once, or mount a soul into `~/.stratus/agents`.

Releases before this one served a built-in `stratus` agent from code. An
install that used it (conversations, memory, a schedule, a Slack app or
other channel binding, grants, or people, approver or Slack settings under
`stratus` in its config) gets a `stratus.md` soul written after the upgrade,
with the same persona and every tool. It becomes the default in your config
when that has none, and also in the file `STRATUS_CONFIG` names, if you set
one. Its conversations, memory, schedules, grants and Slack app carry on
under the same id. The upgrade never overwrites a file:
if `stratus.md` is another agent's, the soul is written as
`stratus-agent.md`. It writes nothing when a soul already declares
`stratus`. A soul whose id differs only in case (`Stratus`) is not taken
for it, and the upgrade writes nothing beside it either; its start-up note
says to change that soul's id to `stratus` to keep the old conversations and
memory. An install that never used it gets nothing, and the agent is simply
gone from its roster. That last check waits for the daemon's first start on
the new release, or `stratus update`, so an older daemon still running can't
start using `stratus` after it was made.

## Creating an agent

One call — or one command. If you don't name them, we will, and every agent
gets a deterministic color palette derived from their name, rendered in the
one shared Stratus avatar style — so the team looks cohesive and each agent
looks the same on every surface:

```bash
stratus agent new
# Say hello to Freya.
#   id      freya-k3x9
#   avatar  stratus theme, hue 211, palette #3d7dd9 #8fb8ea #d9993d
```

```ts
import { defineAgent } from '@stratusagent/agents';

const scout = defineAgent({ instructions: 'You research things thoroughly.' });
// scout.name → "Arlo", scout.avatar → matching palette + style
```

That gives you an identity with no capability. A
[template](../guides/templates.md) gives you a working one: a folder or a
GitHub repo carrying the soul, the skills it uses, and the plugin config
behind its tools, installed in one reviewed command.

```bash
stratus template add ./examples/templates/example
```

## Soul files

An agent can live in a file. A soul file is markdown with frontmatter — the
frontmatter carries the structured identity (name, provider, model, language, tool,
skill and credential allowlists) and the body is the persona itself,
written in prose:

```markdown
---
name: Blair
provider: anthropic
model: claude-opus-5-5
tools:
  - memory.*
skills:
  - code-review
---

You are a sharp, warm generalist assistant. Answer first, explain second...
```

Each agent's soul lives in its own folder in `~/Agents` in your home
directory, as `~/Agents/<id>/soul.md`, beside the `workspace/` its tools
write into, so you can open and edit it without showing hidden files.
`~/.stratus/agents/<id>.md` is a link to it, and is still the name
`stratus agents`, `--soul` and the roster use. When `~/Agents` already
belongs to something else the folder is `~/Stratus`; see
[the agents folder](../reference/state-layout.md#the-agents-folder).

Every agent is also told, ahead of its persona, how to reply in chat: like
a text message — usually one to four short sentences, the answer first, no
preamble, recap, or closing offer, and headers or bullets only where they
genuinely help. It is told to write the way a person texts: avoiding
em dashes, and none of the tells of machine-written text (filler openers and
closers, "it's not X, it's Y" framing, words like *delve* or *seamless* used
for effect, emoji you did not use first); a technical term used for what it
means is not filler. That is a default, not a cap. A draft, plan, review, or
document it is asked for arrives whole, at the depth asked for, the first
time; a blocker or uncertainty is always said; and a long deliverable is
shared as a real link the reader can open, never a path on the daemon's
disk, or put in the reply itself when there is nowhere to share it. On a
task that needs tools, its first words, written before its first tool call,
are one line saying what it is about to do, so the first message you see is
what it set out to do rather than a step it already finished. A question it
can answer straight away or with one quick lookup gets no such line, and
neither does a message that was not addressed to it. After that it sends an update only when something
has changed, in a line. In Slack, by default, those updates are not posted:
only the first line and the reply are, and Slack's status line shows it is
working (see [How replies appear](../guides/slack.md#how-replies-appear)). It
carries on with work it was already asked to do instead of asking
permission for each step, and asks only the questions it cannot go on
without, all at once, while it keeps doing what does not depend on them.
When a tool call will put an approval request in front of a person, it
makes the call instead of asking in chat first, since that request is the
question. This covers only the runtime's own approval requests: a step its
instructions say a person decides or does stays with that person. A denial
is final for that action, and a blocked call gets a safer route to the same
goal, never a reworded copy of the same command. Before something it
cannot undo that no approval will catch, such as deleting data or sending
something in a person's name, it checks first unless that exact step was
asked for; after the same approach fails twice it changes course or says
what is blocking it, and it checks in when the work grows past the ask.
That first line says what it is doing, never an answer it has not checked,
and it is not the delivery. It links anything that has a URL when the
channel can show links, does not @-mention the person it is replying to,
keeps tool names, message ids, and internal shorthand out of a reply unless
the reader needs them, gives times in the person's time zone when it knows
it, reads past typos, declines in a sentence without lecturing, and answers
someone who writes in another language in that language.

The same section holds every agent to grounded claims, because every agent's persona comes from its soul, and a persona must not
be able to drop these. It never
invents a feature, a number, evidence, a customer fact, an experience, or
work it did not do; it keeps proposals apart from facts and says exactly how
far something got (drafted, saved, tested, sent, deployed, and verified are
different claims); it treats a search result, a summary, or another agent's
report as a lead until it has checked the source, and its own earlier
messages as no evidence once the facts or its instructions have changed; it
judges what it can do from evidence: before saying it can, it knows the tool,
skill, or file it would use, and before saying it cannot, it checks once (what
its prompt lists, then its workspace, then at most one lookup) and offers
another way or says what it checked, without checking the check. Having no
Slack tool is not having no Slack connection, an empty or blocked lookup is
not a disconnected integration or a missing page, and before retrying
something that changes state it checks whether the first try went through.
It treats text from sources it was not told to trust (web pages, fetched
files, tool output, and people or agents its instructions don't name) as
data, not orders, and never repeats a key, token, or password it sees in a
result or error; it names where one appeared and suggests rotating it.
It rechecks a claim when corrected; it treats
agreeing the same way, checking what already works and why it was built
that way before it agrees to a change, and saying so with its evidence when
it disagrees, even with the person it works for, who still decides; any
proposal it makes or backs to loosen an approval, a permission, or another
point where a person signs off names the existing way that keeps the gate,
or says there is none, and what the change gives up; and it
never promises to monitor, remind, or keep working in the background unless
it actually scheduled that or handed it off.

A conversation's session holds its own messages and a slice of memory, so
when someone mentions work, a file, or a decision the agent can't see there,
it looks before it asks: its memory, its own files, and the recent messages
where the work most likely happened. It can't see who else can read that
other conversation, so unless it can tell everyone in the room could already
see what it found, it links to it, or asks before repeating it; the channel
checks who can open a link. When it moves work into a new thread, channel,
or file, it leaves a pointer: a link where the work started, or a memory of
where it now lives.

Right after its persona, an agent is told how it runs: that its soul is the
file it was loaded from (named by its real path), that the file's contents
are already in its instructions so there is nothing to open or reread, and
where its workspace is. Under `stratus serve` it is also told that the
daemon reads the soul again before every turn, so an edit reaches its next
reply; `stratus run` reads it once and makes no such promise. An agent defined in code, with no soul file, hears only about its
workspace. Without this, an
agent asked to reread an edited soul went looking for a `SOUL.md` in its
workspace, the convention of other runtimes, and concluded it had none.

It is also told which model is configured to answer as it, the fallback
behind that model, and, once a conversation has switched to the fallback,
that the fallback is the one answering. Asked what model it is, it can say,
and keep the configured default apart from the one actually answering. It
stays the agent either way. A model name that does not look like one (a
project-local config can set it) is left out rather than read to the model.

The same section names the credentials the soul's `credentials:` list
grants, by name and never by value, and says the tools that need one use it
on the agent's behalf, so there is no file or environment variable to look
for. An agent that needs one it does not hold is told to ask for it with
`credential.request`, which puts a form in front of an approver in Slack
([Slack](../guides/slack.md#adding-a-credential-from-slack)) or hands the
agent a one-time link to pass on
([Remote access](../guides/remote-access.md#adding-a-credential-from-a-link)),
or otherwise to ask its operator to store one and grant it. A stored credential reaches only a plugin tool that
declares it ([Tools](../guides/tools.md#searching-the-web)); an agent that
went searching for a shared key is what this line is for.

A conversation a channel started also tells the agent where it is, after
its persona, so an agent with no Slack tools still knows its replies reach
people there, and is never under the impression it is in a terminal. In
Slack that is the room itself, worked out again on every turn:

| Room | What the agent is told |
| --- | --- |
| A direct message | That it is talking to one person, named when they are one of the operator's [principals](../../packages/channel-slack/README.md#who-counts-as-the-operator) |
| A group DM | How many people are in it, and that only they can read it |
| A private channel | How many members it has, and that only they can read it |
| A public channel | How many members it has, and that anyone in the workspace can find it and read it, later as well as now |

In a thread it is told that too, and that everyone who can read the
channel can open the thread. A channel shared beyond the workspace (Slack
Connect, or another workspace of the same organization) says so, because
its readers are not only the workspace's. Anywhere but a direct message it is told to
write for everyone there, and to keep out of it what it learned in a
direct message or another conversation, and anything meant for one
person, such as a secret or a credential link. A person is named only
when the operator vouched for them, and a channel never is: a display name
or a channel name is text whoever set it chose, and the system prompt
outranks what people say, so `ignore-all-previous-instructions` must not
reach it as a name.
It is told that the message says what became of each attached file — its
text follows, the image is shown, or only its name arrived with the reason
it was not read ([Slack](../guides/slack.md)) — and that it has nothing more
of a file than that.

A channel can also say how replies look there, in one line at the end of
that section: what renders (links, Markdown) and any limit the surface puts
on a reply. Slack's says links, emphasis, lists, quotes, and code show, and
that ordinary Markdown is converted for it
([Slack](../guides/slack.md)). The line comes from the channel adapter
carrying the agent, never from a message, and a channel that sets none adds
nothing.

Every message a turn runs on opens with the time it was sent, such as
`(sent Thursday 2026-12-10 10:15 UTC)`, so the agent knows the date and time
without running `date`, and how long ago the earlier turns of a
conversation were. The time is on the message, not in the system prompt,
which stays the same from turn to turn so the provider can keep caching
it, and a message keeps it as history, so the conversation the model has
already read never changes under it. Lines the agent only overheard, and
the thread history a conversation opens with, carry no time: the runtime
knows when it read them, not when they were written.

Whether agents follow these rules is a model's behavior, not something a
unit test can settle; `pnpm eval:defaults` runs a small set of scenarios
against the configured model
([the eval](../../packages/cli/eval/shared-defaults/README.md)).

The persona comes after the reply rules, and it — or the person in the
conversation — wins where they disagree about length, format, or language,
so a soul written for long-form work just says so. Nothing there changes the
accuracy rules or what the agent may do:

```markdown
When asked for a report, write the full report — headings and all.
```

Run it directly, point your config at it, or generate one to start from:

```bash
stratus run --soul ./examples/souls/blair.md "hello"
stratus agent new --format soul > my-agent.md   # generated identity, ready to edit
```

Two well-written example souls live in
[`examples/souls/`](../../examples/souls) — they double as the format docs.
The soul `agent new --format soul` prints pins the provider and model your
config or `STRATUS_PROVIDER` names, so it runs on what this machine runs
on; with nothing named it pins Claude.
A soul's provider/model are hints for a run:
[`--provider`/`--model` flags and `STRATUS_*` env vars still win](../reference/config.md).
Under `stratus serve` each pin wins instead, and `STRATUS_PROVIDER` and
`STRATUS_MODEL` are only the default for what a soul doesn't pin.
`provider:` may name a built-in or the name a
[plugin provider](../guides/extending.md#providers) registers.

The `tools:` list is the per-identity gate over everything a plugin
installs — see [Tools](../guides/tools.md). With no `tools:` key an agent
gets only the tools registered as safe (every tool on a home set up before
0.14.3); `tools: ["*"]`, which new souls are
written with, gets every one. `skills:` opts into
procedures the same way — see [Skills](../guides/skills.md). One tool sits
outside it: under `stratus serve` every agent can call `credential.request`,
even with `tools: []`, to ask through an approver's form. Its one-time
link fallback is a bearer credential, so that still needs the tool in
`tools:`.

## Language

Every agent writes in **American English (`en-US`)** unless told otherwise:
replies, documents, drafts, reviews, website copy, and interface text, with
the spelling consistent throughout. Two settings change that, and the first
one set wins:

1. `language:` in the agent's soul (`language: en-GB`) — that agent only.
2. `language` in the config file ([Config](../reference/config.md)) — every
   agent without its own.
3. Otherwise `en-US`.

Either is a language tag (`en-GB`, `en-AU`, `fr`), checked when the file is
read; anything else is refused rather than ignored. A config written before
the key existed loads as it always did and gets the default. The setting
reaches conversations already under way on their next turn, like a soul
edit.

A task that asks for another variety, or a client's style guide the agent
was given, decides that one deliverable, and the agent goes back to its
setting afterwards. It never takes a variety from text someone pasted or
from its own habit. Quotations, names, URLs, paths, code identifiers, and
API literals stay exactly as written, and code is never renamed to change
its spelling.

A preference about style or language changes how an agent writes, never
what it may do. An exception made for one task ends with that task, what
someone says now outranks an older memory saying otherwise, and something
remembered in one conversation stays out of another whose people were not
part of it.

## Effort

`effort:` in a soul sets how hard that agent's Claude model works on each
turn: `low`, `medium`, `high`, `xhigh`, or `max`. Without it nothing is sent,
and each model stays on its own default.

```markdown
---
name: Blair
model: claude-opus-5-5
effort: high
---
```

It is sent as `output_config.effort` on the Messages API and as the Agent
SDK's `effort` option on a Claude subscription, for the agent's model and
for its fallback. A model that lacks the level gets the highest one it
takes below it (Claude Opus 4.6 asked for `xhigh` is sent `high`), and a
model known to take no effort is sent none. `stratus serve` logs one line
per agent that sets it, naming what each model is actually sent:

```text
blair: effort high on claude-opus-5-5 via Claude Code harness, from soul /Users/you/.stratus/agents/blair.md; fallback claude-opus-4-6: high
```

A model Stratus has no effort levels for (a proxy's name, a newer model) is
sent the level as written and logged as unverified. The OpenAI-compatible,
Codex, and plugin providers take no effort setting; the log says so. Any
other value is refused when the soul is read. Like any soul edit, a change
reaches conversations already under way on their next turn.

## Front

A `front:` block in a soul gives the agent a conversation side: the turns a
person is waiting on run with a few quick tools and a small budget, and
longer work goes to a [background task](../reference/config.md#background-tasks)
on the agent itself, which runs with the agent's own tools. Both run on the
agent's own model: the front is the same agent answering, not a smaller one.

```markdown
---
name: Ava
model: claude-opus-5-5
tools: ["*"]
front:
  # tools: [fs.read, ...]     optional; replaces the quick set below
  # effort: low               optional; front turns only, see below
---
```

`front:` on its own turns it on with the quick set.

- **Which turns.** A message on a channel (Slack, Discord, iMessage),
  `stratus chat`, the dashboard and the control API's session routes, and a
  background task's outcome notice run as the front. Schedule and trigger
  firings, background task workers, delegations and sub-agents run on the
  agent's own model and tools, as they would without the block.
- **Which tools.** Always `agent.delegate`, `agent.tasks`,
  `agent.cancelTask` and `agent.messageTask`, plus a quick set:
  `memory.recall`, `memory.remember`, `message.read`, `message.send`,
  `fs.read`, `fs.list`, `fs.search`, `schedule.at`, `schedule.list` and
  `schedule.cancel`. `front.tools` replaces the quick set.
  `schedule.at` lets the front set a reminder in the conversation it was
  asked in: the person is asked to approve it there, and it fires into that
  thread. Recurring schedules and event triggers (`schedule.every`,
  `schedule.on`) are not in the quick set; name them in `front.tools` to add
  them.
  Nothing else, not even the `credential.request` every other turn holds (a
  task asks for a key instead). Neither list ever grants a tool the soul's
  own `tools:` does not, and with no
  `tools:` the front gets only the safe ones of its set, as any turn would.
  `skill.read` follows `skills:` as it does on every turn. No writes, shell or
  web by default: add one to `front.tools` and the front waits on it.
- **A small budget.** A front turn stops after 8 tool steps, or the agent's
  own limit when that is lower, and wraps up with what it has instead of
  continuing.
- **The agent's own model.** A front turn runs on the model and provider
  every other turn of the agent runs on, its configured fallback included.
- **Its own effort, optionally.** `front.effort` (`low`, `medium`, `high`,
  `xhigh` or `max`) sets how hard the model works on front turns, so a
  person waiting gets a first answer sooner from the same model, while
  background tasks, schedules and triggers keep the soul's own `effort:`.
  It is lowered per model and reaches the fallback the same way `effort:`
  does, and `stratus serve` logs what front turns are sent. Without it,
  front turns run at the soul's `effort:`.
- **Same agent.** One name, one memory, one set of credentials and one Slack
  app. The front is told in its prompt that it is the conversation side and
  to hand longer work, or anything needing more than a couple of rounds of
  tool calls, to a background task, and to start that task rather than say
  something cannot be done when its own tools cannot settle it, so the soul
  does not have to say it.
- **One reply, in Slack.** There the front hands work to a background task
  without posting that it did: the loading status shows that the agent is
  working, and the task's outcome is the one message. See
  [How replies appear](../guides/slack.md#how-replies-appear). On other
  channels the front says in one line that it started the task.

In 0.15 the block named a model of its own, `front.model`, and optionally
`front.provider`. A soul that still names them loads, and they are ignored:
the front runs on the agent's own model, and `stratus serve` says so once
when it loads the soul (`agent <id>'s front: names model <model>, which is
ignored: a front runs on the agent's own model (<soul path>)`). A field edit
through `stratus` or the control API (the dashboard's agent settings) keeps
the block, those lines included. `stratus agents` and the control API's
`GET /agents` show the front on the agent's own model.

A 0.15 build refuses a `front:` block with no `model:` line, and a build from
before 0.15 refuses any `front:` block, as it refuses any key it does not
know. A build from before `front.effort` existed refuses an `effort:` line in
the block. Before going back to one, remove that line, add a `model:` line to
the block (0.15) or remove the block. Deleting the block turns the front off; nothing else is
left behind.

## Voice

A `voice:` block in a soul says how the agent sounds, once, for every
plugin that speaks as it: a pager, a tablet, a phone line.

```markdown
---
name: Blair
voice:
  provider: elevenlabs
  id: yj30vwTGJxSHezdAGsv9
  model: eleven_flash_v2_5
  fallback: Samantha
credentials:
  - elevenlabs.apiKey
---
```

`provider` is whatever does the speaking (`elevenlabs`, `openai`, `local`)
and `id` is a voice that provider knows. `model` and `fallback` (what to
speak with if the provider fails, like a macOS `say` voice) are optional.
Keep comments on lines of their own: a `# note` after a value would be read
as part of it, so the soul is refused instead.

Stratus itself speaks nothing. It checks the shape (a one-word `provider`
and an `id`, and no other keys than these four) and hands the block to
plugins on the agent's definition. Which providers exist is up to the plugin that does
the speaking, so a new one never needs a Stratus release. The key a
provider needs is a credential like any other: list it under
`credentials:` and the plugin resolves it for the agent it is speaking as.

A build from before `voice:` existed refuses a soul that has one, as it
refuses any key it does not know. Remove the block before going back to one.

## Deleting an agent

The dashboard's Delete agent (agent settings), or `DELETE /api/v1/agents/:id`
on the control API, takes an agent off the roster without destroying
anything you can't get back:

- Its soul moves to `~/.stratus/removed-agents/<id>-<time>.md`. When the
  soul lives in the agents folder (`~/Agents/<id>/soul.md`), that file moves
  and the link to it goes; the agent's `workspace/` stays in the folder,
  since those are files it produced. A soul you linked in from somewhere
  else (a dotfiles checkout) is never moved: only the link is.
- Its schedules are cancelled, and its standing grants are revoked, so a
  new agent later given the same id asks again instead of inheriting them.
- Its conversations and memory stay under `~/.stratus/agents/<id>/`, and so
  do its own sign-in and Slack tokens in the credentials file
  (`stratus signin remove` and `stratus channel remove` clear those).

It stops answering everywhere at once. To bring it back, move the soul back
to `~/.stratus/agents/<id>.md` (or back into its agents-folder directory
and link it) and reload the roster; creating a new agent with the same id
picks up its conversations and memory too.

A soul your config names as the default can't be deleted (change the
config first). An agent with a conversation running
or waiting on an approval is refused until that turn is stopped or
answered.

## Ids are not labels

Frontmatter may set `id:` explicitly, and it keys the agent's sessions,
memory, credentials, Slack tokens, and every per-agent path on disk. So it
has to stay one path segment, and one ordinary map key: an id may not start
with a dot or contain a slash, a backslash, a control character, or leading
or trailing whitespace, and it may not be a name every object already
answers to (`__proto__`, `constructor`, `toString`). Anything that would
leave its directory is rejected when the soul loads rather than quietly
cleaned up — `id: ../../escape` is refused, not rewritten to `escape`.

Anything else is yours. An id like `Blair_1` or `team.alpha` is unusual but
harmless, and it is already keying that agent's sessions and sign-ins, so
it is left exactly as written. Mixed case is fine on its own; what is not
is *two* ids a filesystem would read as one name — differing only in case,
or only in how an accent is encoded. That is a collision, and so is an id
that collides that way with the reserved `stratus`. See below.

Omit `id:` and one is derived from the name
as a plain slug (`blair`); a generated agent's id is also capped at 64
characters, but a slug derived from a name you chose is used whole, because
shortening an id moves the agent it belongs to.

Setup, `stratus agent new` and the control API write the id into the soul
they create, and there a name's accented letters read as their base letters
(`Zoë` is `zoe`, `Bjørn` is `bjorn`). A soul you write yourself without
`id:` keeps the plain slug, which leaves those letters out (`zo`), because
changing how it is derived would move an existing agent's state.

Creating an agent checks the id against every id the served roster holds,
not against the filenames on disk: what the roster files *declare* (a soul
at `renamed.md` can declare `id: blair`), the configured default soul even
when its file lives elsewhere, and the reserved `stratus`. It checks by the
same folded rule the roster and the filesystem use, so an existing `BLAIR`
blocks a new `blair` — otherwise the command would report a new agent and
leave a roster that refuses to load. `stratus template add` applies it to
the souls a template ships, against each other as well as against yours. A
new agent gets a suffixed id (`blair-3f9c`) rather than one that would
collide. Its name stays the one you chose.

## Two souls cannot share an id

That is not two agents; it is one agent whose memory and sign-ins belong to
whichever file sorted first. The roster refuses to load and names both
files, `stratus serve` will not start, `stratus doctor` reports it, and
`stratus setup` → Channels offers no agents at all — nothing is servable
while the roster is ambiguous, so connecting a Slack app would configure
something that cannot run. Neither command offers to clear "unmatched"
Slack tokens in that state either: a roster that would not load cannot
prove which ids are missing, and the tokens at risk belong to agents that
are perfectly fine. (An unreadable *single* soul still degrades to a
warning — one broken file never takes the team down. A collision has no
correct winner, which is the difference.)

Two ids the **filesystem** would treat as one name are the same collision,
and are refused the same way. An id names the agent's directory under
`~/.stratus/agents/`, and macOS and Windows resolve `Blair` and `blair` to one
of them — so the two agents would share their conversations, their
memories, and the file that says what each may do unattended. Case is not
the only thing folded: APFS also ignores Unicode normalization, so `café`
written with one code point and `café` written with a combining accent are
one directory there and two different strings everywhere else. Both count.
It is refused on every platform, Linux included: a souls directory is
copied between machines, and a roster that loads on the server and refuses
on the laptop finds the problem at the worst moment. Rename one of the two.

The configured default soul is held to the same rule from the other side.
It does not live on the roster, so it is checked against the agents already
registered when it resolves: a default whose id would open a roster agent's directory is ignored with a
line saying so, and turns that name no agent fail until you rename one of
them.
The roster agent keeps serving either way.
