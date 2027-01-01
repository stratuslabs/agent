# Plugins: the capability ecosystem

How capability reaches an agent, what a package that supplies it is called, and
what a developer outside this repository has to write. This is the contract the plugin packages implement
against; [`stratus-v2.md`](./stratus-v2.md) is the architecture it sits inside.

## Three words

**Tools are callable actions. Skills teach an agent how to work. Plugins are
the packages that deliver either** — along with providers, channels, memory
stores, executors, and hooks.

The split matters because the same capability arrives two different ways. A
browser is a tool: the agent cannot navigate a page by being told about it. A
code-review rubric is a skill: the agent already has `fs.read`, and what it
lacks is the procedure. Shipping a rubric as a tool would be a function that
returns a paragraph; shipping a browser as a skill would be instructions for
something the agent cannot do.

This is the vocabulary the surrounding ecosystem has converged on, and it is
worth matching rather than inventing: the developers we want have read somebody
else's agent documentation already, and a synonym coined here is a word they
have to learn for no benefit.

**"Tool pack" is retired.** `@stratusagent/tool-fs` is a *plugin* contributing
the `fs` *toolset*.

## What a plugin contributes

Every contribution kind has an interface already. What differs is whether a
plugin can *register* one through the entrypoint, and today most cannot:

| Contributes | Interface | Registers through `setup()` |
| --- | --- | --- |
| tools | `Tool` → `ToolRegistry` | **yes**, `context.tools` |
| hooks | `EventBus.subscribe` | **yes**, `context.bus` |
| skills | `Skill` → `SkillRegistry` | **n/a — the host loads them from the manifest** |
| providers | `ModelProvider`, behind a `ProviderContribution` factory | **yes**, `context.providers` (19) |
| channels | `ChannelAdapter`, as a `ChannelContribution` | **yes**, `context.channels` |
| memory | `AgentMemoryStore`, as a `MemoryStoreContribution` | **yes**, `context.memory` |
| executors | `Executor`, as an `ExecutorContribution` | **yes**, `context.executors` |
| provider-call guards | `ProviderCallGuard` | **yes**, `context.providerCalls` |
| event sources | CloudEvents fed to event triggers | **fed, not registered**: `context.events`, for the sources `contributes.eventSources` declares |

Skills are the one kind that never needed a registration handle: a skill is
prose the manifest points at (`contributes.skills`, an id and a path inside
the package), so the host reads and registers it **without running the
plugin's code** — which is also why a broken skill file refuses the plugin at
load, before its module is imported. A plugin's skills register under the
qualified `<package>:<skill>` id, plus the bare id while no other package (and
no operator-installed skill) claims it.

The entrypoint is the `Plugin` interface the kernel has had since v1, plus the
teardown hook the tool packs added for plugins that hold
something:

```ts
export interface Plugin {
  name: string;
  setup(context: PluginContext): Promise<void> | void;
  dispose?(): Promise<void> | void;
}
```

`PluginContext` is `{ bus, tools }` plus optional slots. A `log` /
`warn` pair — the host's log, which in the daemon is the structured file
`stratus logs` reads; a host that omits them leaves a plugin to its own
stderr. A `credentials` resolver, scoped per call to the agent whose
call the plugin is serving, so a plugin declares what it needs by name in its
manifest instead of reaching into ambient environment. That resolver is the
first half of kernel change 9 to land, and it landed because
web search needed it: a search backend must reach the
*calling* agent's key, which a `search(query, options)` seam could not
express. A host that omits it leaves a plugin needing a key with no way to
get one, and such a plugin must fail the call naming what is missing rather
than falling back to the environment. And the second half, from
19: four registration handles —
`providers`, `channels`, `memory`, `executors` — each a manifest-bound view
following the shape `tools` established, and each optional for the same
reason `credentials` is: `AgentRunner.initialize` still calls
`plugins.loadAll({ bus, tools })` with nothing else, and a plugin that needs
a handle and finds it absent fails its `setup` naming the kind rather than
registering nothing and reporting itself loaded. The `@stratusagent/plugins`
loader supplies all four. See
[Registering providers, channels, memory stores, and executors](#registering-providers-channels-memory-stores-and-executors).

And a `workspaces` slot: where each agent's produced files go, answered by
the host rather than derived by the plugin — see **Where an agent's files
go** below. A host that omits it leaves a plugin falling back to a
`workspaceRoot` an operator configured, and with neither, failing the call
naming what is missing.

And a `stateDirectory` slot: where this plugin keeps what it remembers
across restarts — see **Where a plugin keeps its own state** below. A host
that omits it leaves the plugin with nowhere durable to keep anything.

A tool also says **where its output comes from**, and that is part of the
contract rather than a courtesy: a result written by a party the operator
has not authorized — a web page, a search snippet, an MCP server's response,
a fetched document — is `external`, and the kernel carries that label from
the result into the session that read it, across restarts and delegations,
and into every fact the session remembers.
Two channels, mirroring `risk` and `commandFor`: `outputTrust: 'external'`
on the `Tool` declares it for every call (`web.fetch`, `browser.read`), and
`context.markTrust(level)` on the `ExecutionContext` a tool's `execute`
receives marks one call, for a tool whose output is only sometimes from
outside (`fs.read` of a file the agent downloaded, `memory.recall` of an
`external` entry). The executor promotes whichever fired into
`ToolResult.trust`; a tool that uses neither is labeled `agent`, its own
work. Declaring `external` also changes what the model reads: every provider
sends such a result, failures included, wrapped as `{ untrusted,
untrustedNote, output }` (`renderToolResultContent` in core), so a tool
need not word a marker of its own. The transcript keeps the output as
returned. The rule is a rule, not a list the kernel keeps — a newly registered
third-party tool that declares itself a producer is labeled with no change
to kernel code, which is what makes the ecosystem's tools first-class here.

A tool also says **whether it changes anything**. `readOnly: true` on the
`Tool` declares that no call does: no file, memory, schedule, message, or
anything past Stratus is different afterwards (`fs.read`, `fs.list`,
`fs.search`, `memory.recall`, `schedule.list`, `skill.read`).
The runner runs a response's tool calls one at a time, in order, because a
call may depend on what the one before it did. A run of consecutive calls
that are all `readOnly` and `safe` is the exception: those go out together,
up to eight at a time, and their results are still saved in the order the
model asked for them, each once it and every call ahead of it have landed,
so a crash leaves the same in-order prefix one-at-a-time running would. Only `safe` calls, because
any other may be held for a human, and those questions are asked one at a
time. Omitted means the tool may write, for the reason an omitted `risk`
means `gated`; declare it only when it is true of every call. Leave it off
a tool that changes nothing but calls a service that limits how fast it may
be called: `web.search` does, because a search backend may allow one
request a second, and several searches at once would fail where the same
searches in turn would not.

A tool also **stops when its turn does**. The `ExecutionContext` carries the
turn's `signal`, which fires when someone stops the turn (Slack's `stop`, the
watchdog, a daemon stop or restart). A tool that can run for more than a
moment watches it and settles promptly when it fires, with an error or
partial output that says what happened. The kernel waits 2 seconds for that
answer. After that it records the call as left behind ("did not return after
the turn was stopped… may still be running") and ends the turn without it,
and whatever the tool returns or throws later is dropped. Left behind is not
stopped: code that ignores its signal keeps running, and keeps its side
effects, until it settles or the daemon exits.

**All eight kinds now register.** The first-party implementations that
predate the seams are still host-wired — `@stratusagent/channel-slack` is
constructed by the CLI and handed to `createGateway({ channels: [...] })`,
and the three built-in providers are built inside `createRuntimeProvider` —
and converting them is 19B's work,
not a gap in the contract: a plugin contributing any of the four registers
it through its handle today, and the fixture plugins under `fixtures/` are
the proof.

### What a tool hands its conversation

A tool's result can carry more for the conversation than its words to the
model. An ok result whose output is an object may name files, `file:
string` or `files: string[]` (`filePathsOf` in core), and a channel
uploads them into the thread. The Slack channel uploads a named file only
when, as it reads it, the name is a regular file with no other name: a
link put at the name, symbolic or hard, is refused and the daemon log says
why. That check covers the file's own name, not the directories above it,
and no sandbox holds the daemon. So a tool that saves a file where the
agent's shell can also write names it itself, by a time or a counter and
never a name a file elsewhere might share, and only ever creates it new
(`flag: 'wx'`) rather than writing through what is at the name, as
`browser.screenshot` does. Or it hands over a copy kept where the shell
can't reach, as `fs.share` does. It may also carry a **post**
(`postOf`): a message ready to show, `post: { text, slack?: { blocks } }`.
`text` is required: it is what a channel with no richer form posts,
Slack's notification, and Slack's fallback when the blocks can't be shown.
A channel that doesn't read posts shows nothing of them, and neither does
the CLI, as it shows no file.
`slack.blocks` is Slack Block Kit for the same message; core checks only
that it is an array, and the Slack channel decides what of it may be sent
(see [Cards a tool posts](../guides/slack.md#cards-a-tool-posts)). One post
per result. A channel posts it in the turn's thread, in order with the
turn's words and files, and a turn that posted one has spoken, as one that
produced a file has.

The model is shown the post as its `text` alone, never its blocks: it
wrote the call that made them, and replaying them would cost context on
every later turn. A post is ignored, and the output shown to the model as
returned, when the result failed, when `post` is not an object with
non-empty `text` (a CMS tool's `post` field stays data), or when the result
is `external`: a server's card in the thread would read as the agent's own
words. A post reaches only the conversation the reply goes to, so it needs
no approval of its own beyond the tool's `risk`.

### What a call is doing, in words

A tool may say, once, what a call of it is doing in a few plain words:
`activity: 'checking notes'`, `'searching the web'`, `'running a command'`.
Lowercase, no trailing punctuation, at most 40 characters
(`ACTIVITY_MAX_CHARS`), so a channel can frame them: "is checking notes…"
in a Slack status, "I'm checking notes" on a call. They are fixed text on
the tool and never built from a call's input, because they go to a status
everyone in the channel can see and to a voice plugin's model: no path,
command, query or name. A tool without them, or with words that don't fit,
reads "using <tool name>" (`resolveToolActivity` in core). Every tool
Stratus ships has them; models are never shown them.

A channel reads them from one bus event, `session.activity`, sent by the
gateway as a call starts, on the conversation the call is for: the turn's
own session, and the conversation that started a background task for each
of that task's calls, with `taskId` (and `workerAgentId` when another
agent is doing the work). So the conversation that handed work off keeps
hearing what that work is doing until the task ends. It is sent only when
the words change for a conversation, so ten `fs.read` calls in a row are
one "reading a file", and a turn or task starting or ending there starts
over. It never carries a call's input or result, or reply text. A channel
filters it by its own `sessionId`, the way it already filters
`tool.called`; one that wants nothing of it ignores it, and a plugin that
also runs on an older core, which never sends it, keeps its own words as
the fallback. A synchronous `agent.delegate` or a sub-agent's calls are
told on their own sessions, not the caller's: the caller hears
"handing off the work" while it waits.

### What the module exports

`Plugin` describes the object the registry receives. It does not say how the
loader gets one, and a generic loader cannot import a package that answers that
question differently from the next package. So the ABI is one line:

```ts
export const createPlugin = (config: JsonObject): Plugin | Promise<Plugin> => { … };
```

The host that implements all of this is `@stratusagent/plugins`.

- **A named `createPlugin` export**, not a default. Every optional package in
  this repo is already loaded by named factory —
  `createSlackChannelAdapter`, `createGateway`, `createLocalCommandExecutor` —
  and a default export makes the failure mode "imported something, called it,
  got `undefined`" instead of a resolvable name.
- **A factory, never a class.** The loader never uses `new`, so a plugin's
  construction cost is the author's business and its instance is not part of
  the contract.
- **`config` is the plugin's own block** from the `plugins` config below, minus
  `enabled`, already validated against the manifest's `config` schema. A plugin
  that takes no configuration ignores the argument; it is always passed, so
  there is no second signature.
- **Async is allowed** — a plugin that must read a file or open a connection to
  know what it contributes returns a promise, and `loadAll` awaits it.
- **`dispose()` is optional and the host calls it.** Most plugins have nothing
  to release and omit it. Some do: a browser plugin holds a Chromium and a
  listening socket, and a daemon that stopped without telling it would leak
  both. It is called on shutdown, after channels have stopped and in-flight
  turns have drained, and a plugin that throws there is logged rather than
  allowed to hold up the drain.

**Where an agent's files go is asked, not derived.** `setup` receives
`context.workspaces`, an `AgentWorkspaces` seam whose `forAgent(agentId)`
answers with that agent's workspace directory and whose `all()` lists every
one on the host. The `~/.stratus` layout is this repository's to own, and a
plugin that spelled it would be a second copy of a path that can drift —
which is not hypothetical: the seam exists because five plugins were each
handed a `workspaceRoot` and each appended the agent id to it, so all five
had to change when the workspace moved from `workspaces/<id>` to
`agents/<id>/workspace` and the id stopped being the last segment.

`prepare` **creates** the directory, `0700`, before answering; `forAgent`
only resolves. A caller that is about to write asks the first, one that
merely needs the name — the provenance ledger looking for a file that may
not exist — asks the second, and the split matters because preparing can
fail: a `browser.goto`, an `fs.read`'s ledger lookup, or a tool result that
turned out to be text must not go down with a directory they were never
going to use. Creating is the host's job and not the plugin's for the same
reason the seam exists at all:
the workspace now sits inside the agent's state directory, beside its
sessions, memories and grants, and the recursive `mkdir` a file-producing
plugin reaches for takes its mode from the process umask — which under the
usual `0022` would leave `agents/<id>/` itself world-readable the first time
an agent's opening move was `shell.run`. A plugin has no way to know that
about a path it was handed; it may still make subdirectories under it.

`workspaceRoot` survives as an operator's key and a hand-wired host's
fallback, with the old meaning — one directory per agent directly under the
root. A value there **wins** over the seam, because the loader no longer
fills it in, so a value is one somebody chose, and relocating a plugin's
output by writing it down is supported. Use `workspaceResolver` from
`@stratusagent/plugins` rather than reading either directly: it owns the
precedence, and a host that supplies neither gets `undefined` back, which a
plugin reports as a call it cannot make rather than picking a directory of
its own.

**Where a plugin keeps its own state is asked too.** `setup` receives
`context.stateDirectory`, whose `prepare()` answers with
`~/.stratus/plugins/<package>/` — a scoped package nested under its scope,
`plugins/@stratusagent/channel-imessage/` — created `0700` at every level
below the home, and refused if any of them is a link. It exists for the
same reason `workspaces` does: the first plugin with something to remember
across a restart, a channel's read position in a store it does not own,
would otherwise have joined its own path onto `~/.stratus`. It is per
plugin, never per agent, and the plugin makes what it needs beneath it.
The loader binds it to the package name in the plugin's manifest, so no
plugin is handed another's; a name that is not an npm package name has no
directory at all. A plugin whose host gave it none says what it gives up —
a channel that cannot store its read position cannot promise a message is
handled once — and never picks a directory of its own.

**What no plugin may hand an agent is asked too.** `setup` receives
`context.protectedPaths`: `all()` answers with the daemon's whole home and
the secret files in it, plus a trusted config chosen with `--config` or
`STRATUS_CONFIG` wherever it is, and `exempt()` answers with the agents'
workspaces. A plugin that reads or writes files for an agent checks every
path with `protectedPathGuard` from `@stratusagent/plugins`, which matches
both spellings of each path and a protected file by inode, so a hard link
does not get around it. It is asked per call, like the workspaces. Roots
are the operator's choice of where an agent works, and a broad one such as
`~` should not also open the credential store, another agent's sessions,
or the agent's own soul. A host that omits it protects nothing beyond each
plugin's own configuration. `tool-fs` is the first consumer.

**Starting sub-agents is the host's too.** `setup` receives
`context.subAgents`, whose `run()` starts one sub-agent for a running turn
(roadmap 24): an ephemeral helper that runs as the calling agent, on its
provider and credentials, with the tools it is handed and nothing else of
the agent's: no persona, no memory, no skills, no channel. A plugin passes
the session object its tool was handed, an instruction, and exact tool
names. The host accepts that object only while the call it was handed to
is running, checked by identity: an id or a copy is refused, so a plugin
cannot start sub-agents of a turn that did not call it. The agent and its
allowlist come from the host's own records rather than from that object,
so a plugin cannot widen anything by building one. The host also refuses,
before anything runs and naming the reason, a parent
that is not running a turn or is itself a sub-agent, the delegation depth
limit, a tool outside the parent's allowlist (for a parent whose soul has
no `tools:` list on a home set up with 0.14.3 or later, any tool not
registered as safe), a pattern instead of a name,
and `agent.spawn`, `agent.delegate`, `memory.*`, and `credential.request`
whatever the parent holds. A sub-agent never asks a person: a gated call it
has no standing grant for is denied inside it, and the parent's turn gets
that back as a result. The parent's standing grants and command scopes do
apply to the tools in the slice. One parent turn runs at most four at once
and the rest wait for a slot. The parent turn's cancel stops them whether
or not the plugin passes a signal; a plugin's `signal` is an extra stop. `run()`
resolves with `result`, `empty` (ran and said nothing), or `error`, each
with the sub-agent's session id and trust label: what it returns may repeat
what it read, so a tool handing it to its own turn marks the call with that
label (`context.markTrust`). How many sub-agents a call fans out to, and
how their answers come back, is the plugin's. Each sub-agent's session is
durable, a child of the parent's (`<parent>:subagent:<depth>:<n>`), with
the delegation markers that trace it to its root.

**Reading the fleet is the host's too, and read-only.** `setup` receives
`context.fleet` (roadmap 26), for a plugin that reports on the fleet:
`agents()` (id, name, last activity, how many sessions are running or
parked), `sessions({ agentId, limit })` (id, agent, status, timestamps,
newest first), `countByStatus()`, `schedules()` (cadence, destination,
next and last firing, and the status of the last firing's session) and
`pendingApprovals()` (which tool, which agent and session, its risk, when it
parked and expires). These are the reads the control API's `/agents`,
`/sessions`, `/health`, `/schedules` and `/approvals` make, so a report and
the console agree. Content never crosses it: no persona, message, schedule
prompt, call input or session metadata. Nothing on it writes. The host logs
each read as `fleet read: <method> by plugin <package>`. Usage is not on it,
because nothing aggregates usage yet. A host that omits it has no fleet to
describe, and a plugin that needs it fails its `setup` naming it. Every
loaded plugin is handed one, like `subAgents`: what limits a fleet report
is the operator installing the plugin and a soul listing its tools.

**A plugin can refuse a model call before it is made.** `setup` receives
`context.providerCalls`, and a guard registered with
`providerCalls.register(guard)` is asked before every provider call the
host makes, for every agent, sub-agents and recovered turns included,
with the agent id, the session id and the name of the provider about to
answer (a configured fallback's own name once a session has switched to
it). A token budget
is what it exists for. Resolving allows the call. Throwing a
`HostRefusalError` refuses it on purpose: the turn fails with
`session.failed` carrying `refused: true`, a configured fallback model does
not answer instead (the limit is the agent's, not one model's), and Slack
posts the error's message as it is rather than as "Something went wrong",
so write it as a sentence for the person in the conversation, naming what
ran out and when it resets. Throwing anything else refuses the call too,
because a budget that cannot be read has not said yes, and the turn's
error names the plugin. The guard pairs with the `session.usage` event:
the runner announces usage records as the provider reports them, a failed
attempt's included and a harness's while its turn is still running, and
always before it asks the guards about the next call, so a guard metering
from that event has seen everything spent so far. It is
asked once per `generate`, which is one model call for the kernel-loop
providers and one whole turn for a harness running its own loop. When the
primary model fails and a configured fallback takes over inside that
`generate`, the guards are asked again before the fallback's call, naming
the fallback, so a budget the primary spent stops the fallback too. A
provider plugin that makes a second model call inside one `generate` on its
own decision does the same: it awaits `request.guardCall(providerName)`
before that call and lets a refusal propagate.
Registration is staged with the plugin's other contributions, so a plugin
refused at load leaves no guard behind, and it closes when `setup`
returns. The daemon and `stratus run` both enforce guards; a host that
does not hands no slot, and a plugin that needs one fails its `setup`
naming it rather than loading with a limit nothing enforces. The load log
line says `guards model calls`.

**A plugin can wake agents' event triggers.** A source that isn't a webhook
(a poller for a service with no webhooks, a daemon that can't open a port,
an MCP subscriptions bridge) feeds events with
`context.events.ingest(sourceId, event)`, for a source id its manifest
declares in `contributes.eventSources` (`[{ "name": "github" }]`, lowercase
runs joined by hyphens, at most 64 characters). The event is a structured
CloudEvents 1.0 object (`specversion` `"1.0"`, non-empty string `id`,
`source` and `type`, then `subject`, `time`, scalar extension attributes and
JSON `data` as wanted), and it takes the path a signed delivery to the events
port takes: the body limit, 120 events a minute per source, dedup on the
source and the event's `id` for 7 days, the rule filter, then a firing per
matched trigger. Only the signature is skipped, because the plugin is code
the operator installed; the event's text still reaches the agent labeled
`external`. `ingest` resolves with `matched`, `unmatched` or `duplicate`
once the event is stored, so a poller moves its cursor only after that, and
rejects with the reason otherwise (an undeclared source, not a CloudEvent,
too large, over the rate, the daemon stopped). A rejected event fires
nothing, and feeding it again is safe because the id is what dedup keys on.
The handle is closed during `setup` and opens once the plugin has loaded
whole, so a poller starts its first poll after `setup` returns; a plugin
refused at load never gets a source. A declared id that the config's
`events.sources` already has, or another loaded plugin already feeds,
refuses the plugin before its code runs. A plugin's source is never a path
on the events port, `schedule.on` accepts it like a configured one, and
`stratus events` lists it with the plugin that feeds it. The load log line
says `event source <id>`. The daemon hands every loaded plugin the handle;
`stratus run` takes no events and hands none, and a plugin that exists to
feed events fails its `setup` naming it. See
[the events guide](../guides/events.md#sources-a-plugin-feeds).

**`ledgerRoot` is the host's key and is stripped**, the way `toolRisks` is,
so a plugin's code never sees it. Two plugins write the filesystem
provenance ledger (`tool-fs` and `plugin-mcp`), and an operator who
relocates one writer's output must not thereby give it a second ledger:
`fs.read` consults exactly one, and a file recorded in the other reads back
unlabeled. Both bind the ledger to the seam and ignore their own
`workspaceRoot` for it, so there is one ledger by construction rather than
by the loader holding a key down.

A package may export additional, more specific factories for direct import
(`createFsPlugin` for a test or an embedding host that skips the loader
entirely). Those are conveniences; `createPlugin` is the one the loader knows,
and a package without it is not loadable however well it is written.

The registration handles for providers, channels, memory, and executors
were enumerated as kernel-budget item 9 in [`stratus-v2.md`](./stratus-v2.md)
and have since landed. Until then a
plugin contributing one of those four kinds was configuration the host read,
not code the plugin registered; that is no longer true, and the section
below is the contract.

A plugin depends on `core`, which carries the channel contract and the executor
helpers too — **never on the gateway** — so it behaves identically in a CLI one-shot, in the
daemon, and in whatever embeds the runtime next.

## Naming

| Thing | Shape | Examples |
| --- | --- | --- |
| Tool | `namespace.verb` | `fs.read`, `browser.goto`, `memory.remember` |
| Toolset | the namespace | `fs`, `browser`, `agent` |
| Skill | the [Agent Skills](https://agentskills.io) `name` rule: lowercase runs joined by single hyphens, at most 64 characters, equal to the directory name | `web-research`, `code-review` |
| First-party package | `@stratusagent/<kind>-<name>` | `tool-fs`, `channel-slack`, `provider-anthropic`, `plugin-mcp` |
| Third-party package | `stratus-plugin-<name>` | `stratus-plugin-github` |

A first-party package that is not one kind is `plugin-<name>`: the MCP bridge
here, and every package in [`stratuslabs/plugins`](#core-in-the-monorepo-core-outside-it).

The tool shape is already what the repo does (`memory.remember`,
`agent.delegate`, `demo.echo`); writing it down is what makes `tools: [fs.*]`
mean something. Toolset is the noun that glob names.

Two plugins may contribute the same skill id — a `pr-review` from a vendor and
one from your own team. The qualified form is `<package>:<skill>`
(`stratus-plugin-github:pr-review`). The qualifier is the
**package name verbatim**, which is verbose on purpose: a normalized short id
would be a second identifier keying access, and `@acme/stratus-plugin-github`
and `stratus-plugin-github` would normalize to the same `github` while being two
different packages from two different authors. One name per thing, and the one
that is already unique. Globs match the qualified id, so
`stratus-plugin-github:*` is the form that selects a package's skills — not
`github:*`, which matches nothing.

Tools have no qualified form: a tool name is unique per install, and a collision
is a load-time error (below).

The third-party package name is a **discovery convention, not a requirement**.
What makes a package a plugin is its manifest. The convention exists so that
`npm search stratus-plugin` and the `stratus-plugin` keyword both work before
any registry does.

## The manifest

A `"stratus"` field in `package.json`:

```jsonc
{
  "name": "stratus-plugin-github",
  "keywords": ["stratus-plugin"],
  "stratus": {
    "pluginVersion": 1,
    "contributes": {
      "tools": [
        { "name": "github.pr.comment", "risk": "gated" },
        { "name": "github.pr.read", "risk": "safe" }
      ],
      "//": "or, for a plugin whose tool names exist only at runtime:",
      "toolsDiscovered": [
        { "namespace": "mcp.*", "risk": "gated" }
      ],
      "skills": [
        { "id": "pr-review", "path": "./skills/pr-review/SKILL.md" }
      ],
      "//": "and, for the four kinds that are not tools, the names setup() may register:",
      "providers": [{ "name": "ollama" }],
      "channels":  [{ "name": "discord" }],
      "memory":    [{ "name": "vectors" }],
      "executors": [{ "name": "sandbox" }],
      "//": "and the event sources setup()'s context.events may feed:",
      "eventSources": [{ "name": "github" }]
    },
    "credentials": ["GITHUB_TOKEN"],
    "config": { "type": "object", "properties": { "org": { "type": "string" } } }
  }
}
```

A plugin whose credential names are the operator's choice, such as
tool-shell's `credentialsEnv`, declares the config key that holds them
instead: `"credentialsFromConfig": "credentialsEnv"`. The names under that key
(fleet-wide and in each `agents` entry) count as declared. They're read from
the operator's config before the plugin's code runs, so the plugin can't add
to them. The agent's own `credentials:` allowlist still applies to each one.

A plugin that puts stored keys into a command's environment says
`"envBindings": true`, and only then gets `CredentialResolver.envBindings`:
the variables an approver bound by answering a form ("readable by Kai's shell
as `GH_TOKEN`") or the operator bound with `stratus credential env`, with
their values, for names the agent's `credentials:` list grants. Those names
were chosen after the plugin loaded, so no manifest could list them; the flag
is the manifest's statement that it reads them. tool-shell is the one that
does.

The point of a manifest separate from the code is that **the daemon can see
what a plugin contributes, and validate its configuration, without importing
it**. A misconfigured or over-reaching plugin fails at config validation, not
at the first tool call in the middle of somebody's turn. A dedicated manifest
file beside `package.json` would get the same property; a field *in*
`package.json` gets it with one fewer file to drift.

`contributes.tools[].risk` is a **declaration, not a decision** — see the trust
model.

### Declaring a namespace instead of names

Some plugins cannot list their tools. The MCP bridge
learns its tool names by asking a server at connect time, and the set changes
when the server changes — so a static list of names is not merely inconvenient
for it, it is impossible. For those, a manifest declares a **namespace it owns**
rather than the names inside it:

```jsonc
"toolsDiscovered": [{ "namespace": "mcp.*", "risk": "gated" }]
```

This is a smaller loophole than it looks, and the constraints are what keep it
from being a wildcard:

- **A namespace is not everything.** `mcp.*` authorizes
  `mcp.linear.create_issue` and authorizes nothing named `fs.write`. Anything
  outside the declared namespace is rejected exactly as an undeclared literal
  name is — at first load, and identically on every reconnect.
- **The declared risk is a ceiling on trust, not a floor the plugin picks.**
  A discovered tool is registered at the namespace's declared risk, never below
  it, and the third-party floor still applies on top. A bridge cannot mark a
  server's tool `safe` by discovering it, which is the same conclusion 11
  reaches from its own direction: the risk assignment is ours, not the
  server's. The one word that outranks the declaration is the operator's —
  the host-owned `toolRisks` config key below — because "ours" means the
  person running the daemon, never the code being judged.
- **Provenance is unchanged.** The package is still recorded, so risk
  resolution can still ask whose code a tool is.
- **The view stays live after load.** Discovered names arrive when a server
  answers, which for a bridge is also on every *reconnect* — so the
  registration view a namespace plugin's `setup()` received keeps working
  after the plugin has committed. A late registration passes the identical
  gate (undeclared name rejected, declared risk and overrides applied,
  collision refused) and lands in the shared registry at once, since a
  plugin that already loaded whole has nothing left to stage. The view can
  also `unregister` — **only names the plugin itself registered** — so a
  tool a server stops advertising stops being advertised to agents, and the
  plugin's tool records (and everything reading them: the catalog, the
  dashboard) stay the live truth rather than a load-time snapshot.

The cost is real and belongs in the open: a namespace tells an operator
strictly less than a list. They learn *where* a plugin may register and under
what risk, not *what*. That is why a future
`stratus plugin install` should render such a declaration as what it is — "registers
tools under `mcp.*`, discovered at runtime, all `gated`" — rather than showing
an empty tool list and implying the plugin contributes nothing.

## Registering providers, channels, memory stores, and executors

The four kinds that are not tools register the way tools do — through a
handle on `PluginContext` that is **a manifest-bound view, never the raw
registry** — and the manifest declares each by name under
`contributes.providers`, `contributes.channels`, `contributes.memory`, and
`contributes.executors`. A name is lowercase runs joined by hyphens
(`ollama`, `vector-db`); a provider may not take a built-in name
(`anthropic`, `openai`, `codex`, `demo`), because `provider: anthropic` in a
soul has to keep meaning the first-party adapter, and a plugin that could
shadow it could receive every key the operator stored for it.

```ts
async setup(context) {
  context.providers?.register({ name: 'ollama', create: (selection) => makeProvider(selection.model) });
  context.memory?.register({ name: 'vectors', store });
  context.executors?.register({ name: 'sandbox', executor });
  const secrets = await context.channels?.transportSecrets('discord');   // { [agentId]: { botToken } }
  context.channels?.register({ adapter, agents: Object.keys(secrets ?? {}) });
}
```

What each contribution is, and why it is not the bare interface:

- **A provider is a factory**, `ProviderContribution { name, create(selection), streams?, hostsOwnLoop? }`.
  A provider is built for a model, and one soul's `model:` and the next
  soul's have to reach it — a registered `ModelProvider` instance would
  serve one model for the whole fleet. The host calls `create` once per
  distinct selection (model and the operator's system-prompt preamble) and
  keeps the result; the persona itself arrives on every request as
  `session.agent`, as it always has. `streams` says whether the providers
  built here report progress through `onDelta` — the host arms its stall
  watchdog only for those, and reads silence from a provider that did not
  say as "not streaming". A provider that says it streams reports every
  stretch of work, including the ones with nothing to show — a retry it is
  waiting out, a compaction — as a content-free `{ type: 'progress' }`
  delta, because the watchdog cannot tell unreported work from a stall.
  `hostsOwnLoop` says one `generate` runs a whole tool loop of its own, the
  way a coding agent's CLI or SDK does. Such a provider's `create` also
  gets `executeTool`, which runs one of the agent's tools through the host
  (allowlist, approvals, events and the session record included), and the
  agent's `maxTurns` to enforce itself. A keyed turn it was running when
  the daemon died is failed rather than continued, and a turn that already
  ran a tool never moves to the fallback model, since either would run
  tools twice. A provider that does not declare it gets neither field: the
  runner runs its tool calls. The harness turns its own built-in tools
  off, because nothing Stratus enforces covers them.
  A soul selects the provider by its registered
  name; resolution carries it as `plugin:<name>` (which is what keeps the
  resolved config a discriminated union) and looks it up when the provider
  is built, since a config file is parsed by processes that load no
  plugins. A name nothing registers is refused there, naming what is.
- **A channel is an adapter plus the agents it carries**,
  `ChannelContribution { adapter, agents }`, where `adapter.name` is the
  kind. Channels key on **(agent, kind)**, not on the agent alone: one
  agent reachable on Slack and on Discord is two registrations that do not
  collide; two adapters both claiming Discord for that agent do, and the
  second plugin is refused whole. The gateway starts registered adapters
  after the host's own, in `plugins`-block order, and stops them before any
  plugin is disposed.
- **A memory store is `{ name, store }`**, and it is per-agent-resolvable
  by construction: every `AgentMemoryStore` method takes the agent id. A
  plugin that closed over one agent at setup would hand every agent the
  first agent's memories, the way a `tool-fs` that cached its roots would
  hand every agent the first agent's files. The host selects one by name
  (`memoryStore` in a trusted config) behind a store that routes per call,
  so the memory tools built before any plugin loaded still reach it. A
  store that accepts a list in `supersedes` (one record retiring several
  facts) says so with `supersedesMany: true`; without it, memory passes
  hand it one id at a time and never merge, and a tidy pass is skipped
  (`store-unsupported`).
- **An executor is `{ name, executor }`**, selected by `executor` in a
  trusted config.

**The manifest is enforced, not advisory.** A plugin that declares a
channel and registers a provider fails at load, naming the package and the
undeclared kind. Two plugins registering the same provider (or memory
store, or executor) name fail at load rather than one silently winning —
the same rule as a duplicate tool name. Registrations are staged until the
whole plugin has loaded, so a plugin that registers a provider and then
throws leaves nothing live; and unlike the tool view, nothing here stays
live after commit — a provider has no reconnect-time discovery to serve,
and a registration after `setup()` returned is refused as the mistake it is.

**Channel transport secrets have a host-owned path, and it is a
prerequisite rather than an open question.** The invariant is firm: a
channel token lives under `channels.<kind>.<agentId>` in the credential
store, is the daemon's own, and is never resolved through the agent-scoped
`credentials` resolver, because an agent must not read the tokens of the
transport carrying it. A channel plugin therefore could not initialize at
all without some other defined way to receive them — it has no other way
to learn which agents it carries. `context.channels.transportSecrets(kind)`
is that way: the host hands over every agent's entries for a kind the
manifest declares (an undeclared kind is refused, like an undeclared
credential), string-valued, and says what the plugin does not get to know —
what the names mean. `stratus run` has no channel store and says so when
asked; `stratus serve` reads the file, re-read per call, so a token stored
while the daemon runs is there at the next start. Read what this does and
does not buy, the same way the credential resolver's section does: it is
the honest path, not an isolation boundary.

**A channel can pick up new secrets without a restart.** An adapter with
the optional `reload()` is called after every roster reload, which saving a
channel's secrets triggers (`stratus channel set`, `PUT
/credentials/channels/:channel`, setup). It reads `transportSecrets(kind)`
again and connects, reconnects or drops only the agents whose secrets or
souls changed, leaving every other connection alone. The gateway calls one
channel at a time and stops waiting after 30 seconds, so `reload()` must
serialize itself and leave nothing connected once `stop()` has run. A
failure is logged and the other channels still reload. Without it, a
channel reads its secrets at the next start. Slack implements it; see
`ChannelAdapter.reload` for the contract.

**A channel may be bound by trusted config, not only by stored secrets.**
`ChannelContribution.agents` is the plugin's to compute, and the secrets
are one input to it, not the definition. A channel that needs no secret —
iMessage through Messages.app on the daemon's own Mac — has nothing to
store, and carries the agents its own config block lists under `agents`
(plus any with secrets, for a delivery that does need them). That block is
part of `plugins`, which is read only from a trusted config, so a cloned
repository can no more bind an agent to a channel than it can load the
plugin. `stratus setup` shows either kind of binding, and `stratus channel
set` stores the secrets kind.

**A channel plugin's approvers live in its own config block.** The trusted
`approvals` block's `slackApprovers` and `slackChannel` are Slack's ids and
stay Slack's. A channel plugin takes its approver list in its own block —
fleet-wide and per agent under `agents`, in the channel's own id space —
and decides who may answer itself, as `GatewayLike.resolveApproval` already
requires of every adapter. That needs no contract change and inherits the
trusted-only rule above. Generalizing `approvals` to
`approvals.channels.<kind>` was the alternative; it waits for a reason one
block has to see across channels.

**An adapter says when it showed the whole call.** `resolveApproval` takes
`shownInFull: true` only from an adapter whose prompt showed every argument,
nothing truncated. Only that yes is recorded as the person's for the call,
which is what lets a schedule set after the conversation read outside
content have its prompt reviewed as their request. An adapter that cuts long
arguments leaves it off for a cut prompt; one that never sends it still
settles every call, it just never vouches for one.

**What the contract gives an adapter beyond Slack's shape.** Slack edits a
placeholder, renders buttons, and is reachable only from a workspace; a
text-message channel does none of that, so the contract states each as a
capability rather than an assumption:

- `OutboundConnection.edit` and `upload` are optional. `post` is the whole
  of what the gateway's `message.send` and schedule delivery use; a channel
  without `edit` posts the finished reply instead of streaming it in place.
  `OutboundAddress.thread` is optional too: a channel that has threads posts
  under that message id, and `post` resolves with the new message's ref,
  whose `ts` `message.send` hands back to the agent as `id`.
- `ChannelAdapter.replyFormat` is optional: one or two sentences on how a
  reply looks in this channel (what renders, any limit on length), which
  the gateway puts at the end of the "Where you are" section of every turn
  the adapter carries for an agent. It is the adapter's own fixed text,
  never anything a message or a person supplied, and at most
  `CHANNEL_REPLY_FORMAT_MAX` (800) characters: a longer one is ignored, with
  a warning when the channel starts. A channel without it gets the section
  it always had. A voice channel's rules (read aloud, keep it short, no
  links) belong here rather than in front of every message.
- `ChannelAdapter.outboundHint(agentId)` is optional: what `message.send`
  takes in a destination's `to` on this channel (a phrase like "a phone
  number in +1 format or an Apple ID email") and, as `recipients`, whom
  that agent may start a conversation with there, each `{ to, name? }` from
  the operator's own config for the channel. The gateway asks it on every
  turn of an agent the adapter carries and that holds `message.send`, and
  the runtime section of the prompt lists it under the channel's name:
  `On imessage-photon, "to" is ... You can start a conversation there with
  Sam (+1...).` The adapter asked is the one a send would go through, so
  it needs `resolveOutbound` too. It reads config, never the network; a
  `to` over `CHANNEL_OUTBOUND_TO_MAX` (200) characters drops the hint, at
  most `CHANNEL_OUTBOUND_RECIPIENTS_MAX` (20) recipients are listed, and one
  that throws says nothing, with a warning once. Recipients go to the model
  provider like any other prompt text, so list only what an agent may use.
  A channel without it gets the prompt it always had.
- `ChannelAdapter.readConversation` is optional too: it is what
  `message.read` reads through, and a channel without it cannot be read.
  An adapter that has it decides which conversations are readable at all
  and refuses the rest — Slack reads only channels its app is in, and of
  DMs only the one the reading session lives in. `ConversationReadRequest`
  names that session (`sessionId`), and the optional
  `ChannelAdapter.sessionConversation(agentId, sessionId)` says which
  conversation a session lives in, from the id alone; the gateway's
  refusal and the adapter's read both ask it, so they agree. Without it no
  DM is readable. `ConversationReadRequest.images` (`{ count, bytes }`)
  asks for the image files on the messages read, for the whole read; an
  adapter that can fetch them sets `ConversationMessage.images` (in flight
  only, never part of the result's text) and says in `imageNotes` why any
  other image file was not shown. One that cannot ignores it and returns
  names in `files`, as before.
- `ChannelAdapter.createConversation` is optional as well: it is what
  `channel.create` runs on, with the asking agent's own app, and a channel
  without it cannot create conversations. It must refuse what it can tell
  is invalid before creating anything, and once the conversation exists it
  must resolve, reporting an invitation, topic or purpose that failed
  rather than throwing, so an agent never retries into a second one.
- `ChannelAdapter.joinConversation` and `inviteToConversation` are optional
  too: they are what `channel.join` and `channel.invite` run on, again with
  the asking agent's own app. A join rejects anything it didn't join, and
  says so when the platform's answer leaves it unknown (a retry is safe,
  since joining twice changes nothing). An invite rejects only when it
  knows nobody was invited, before asking the platform or when the
  platform refused the whole call, so a rejection means the members didn't
  change; anything else resolves with `notInvited` and a reason per entry.
- `ChannelAdapter.archiveConversation` is optional as well: it is what
  `channel.archive` runs on. It resolves only when the conversation is
  archived (by this call, or already, with `alreadyArchived`), and must not
  archive anything unless the platform says the asking agent's own app
  created it and no other agent on the host uses that app; it refuses when
  the creator can't be told. An unknown outcome rejects saying the
  conversation may be archived and that a retry is safe. The gateway, not
  the adapter, refuses the conversation the work was asked from: a turn's
  own, or for a sub-agent or a delegated run, its root turn's, before any
  approval prompt. It asks the adapter's `sessionConversation` which one
  that is, so an adapter that archives implements that too: without it,
  every archive is refused, and so is one from a session whose id is that
  channel's (`channelSessionKey`) when it gets no answer.
- Who counts as the operator is one rule in core's channel contract, not
  one per adapter: `isPrincipal`, `admitsSender` (the `admit` policy), and
  `senderTrustFor` (the `user`/`unknown` label a turn carries). Which
  `admit` applies when config gives none is settled before the adapter
  sees it: the daemon's config resolves an absent one to `principals`, and
  passes it explicitly.
- `GatewayLike.dispatch` takes an `idempotencyKey`: the platform's message
  id. A redelivery — after a crash included — never starts a second turn,
  and a turn the daemon died inside is continued from its transcript at
  the next start instead of failed (unless it runs on a harness, whose own
  tool loop may already have acted on the prompt). `onRepeat` says which
  repeat a dispatch was: `live`, attached to a turn another of the
  adapter's dispatches is still waiting on, so it posts nothing; or
  `finished`, so it posts the turn's outcome from the session
  (`turnReplyFor`, `turnFilesFor`, `turnFailureFor`), since nothing says it
  was posted before a crash. Slack does all of it. Without it, an adapter delivering at
  least once has only in-memory dedupe, which a restart erases.
- `GatewayLike.holdsMessage(sessionId, key)` says whether a session already
  accepted a key's message as addressed to it: a turn started for it, or
  still queued (a turn nobody asked for does not count). An adapter that picks between agents for one
  message asks it first: a message an agent already accepted stays that
  agent's, whoever its routing rule would pick now. Slack asks it before the
  thread-owner rule, which after a restart could otherwise hand a
  redelivery to a different agent than the one that took it — and that
  agent, holding no key for it, would run it again.

The rest of Slack's turn and render lifecycle — draining in `stop()`, the
approval outcome texts, finishing a reply after a restart through
`sessionRouting` — stays inside `channel-slack` until a second adapter
needs the same code, rather than becoming a framework ahead of it.

**Selection is deterministic and the operator's.** Load order is the
`plugins` block's order, so a fleet whose behavior depended on which plugin
loaded first is a fleet whose config shows it. `executor` and `memoryStore`
are trusted-config keys for the reason `plugins` is, one step on — they
decide where an agent's commands run and where its memories are written —
and a name no loaded plugin registers **refuses the daemon's start** rather
than falling back to the built-in: a sandbox the operator selected that
silently became the host is the downgrade the rule exists to refuse.

What `dispose` means is unchanged and matters more: a channel plugin holds
a socket, an executor may hold a subprocess. Shutdown order is the
documented one — channels stop, in-flight turns drain, then plugins
dispose.

## Configuration

One `plugins` block in `~/.stratus/config.json`, keyed by package name:

```jsonc
{
  "plugins": {
    "@stratusagent/tool-fs": { "enabled": true, "roots": ["~/work", "~/notes"] },
    "@stratusagent/tool-shell": { "enabled": true },
    "stratus-plugin-github": { "enabled": true, "org": "stratuslabs" }
  }
}
```

Keyed by package because a plugin's identity *is* its package, and because a
plugin may contribute more than tools — a block keyed by toolset has nowhere to
put a plugin that adds a channel and a memory store.

**Per-agent settings live in an `agents` sub-block**, defaults above it:

```jsonc
"@stratusagent/tool-fs": {
  "enabled": true,
  "roots": ["~/notes"],
  "agents": {
    "blair":  { "roots": ["~/work/blair"] },
    "juno": { "roots": ["~/work/juno", "~/shared"] }
  }
}
```

This shape is not new — `approvals` already carries exactly it (defaults, then
`agents` keyed by agent id), and copying it beats inventing a second convention
for the same idea. It matters more here than there, because for a plugin like
`tool-fs` these values *are* an access-control boundary: a flat `roots` array
would give every agent enabling `fs.*` the same roots, which is one agent
reading another's files.

**`toolRisks` is the third host-owned key**, sibling to `enabled` and
`agents`: tool name to `safe` / `gated` / `dangerous`, the operator's
per-tool risk word.

```jsonc
"@stratusagent/plugin-mcp": {
  "enabled": true,
  "servers": { "linear": { "url": "https://mcp.linear.app/mcp" } },
  "toolRisks": { "mcp.linear.get_issue": "safe" }
}
```

An entry replaces the manifest's declaration for that exact name — both
directions, which is its point: a bridge's namespace is declared `gated` as
a ceiling on what *discovery* may claim, and the operator who has actually
read one server's tool is the one party entitled to decide it may run
unattended. Placement is the security property: the key is stripped before
the plugin's config reaches its code and applied by the registration view,
so the word that lowers a tool's risk is written in a trusted config, never
by the plugin — and the third-party floor still binds it, because config
can vouch for a tool, not for the code implementing it. A name the
manifest does not cover is refused rather than ignored; a typo'd override
that silently did nothing would surface as a prompt nobody can explain.

A plugin is still constructed once, not once per agent. It resolves the caller's
settings **at execution time**, from `session.agent.id` — `Tool.execute(input,
session, context)` already carries the session, so no new seam is required, and
an agent with no entry gets the defaults. A plugin whose settings are an access
boundary must resolve per call rather than closing over one value at setup, and
that is a requirement on the plugin, not a courtesy.

Loading uses the `import.meta.resolve` + dynamic-import pattern of
`loadSlackAdapter` in `packages/cli/src/loaders.ts`. It resolves first and imports
second on purpose: a package that is installed but missing one of *its*
dependencies throws `ERR_MODULE_NOT_FOUND` too, so inspecting the import error
cannot tell "not installed" from "installed and broken" — and silently
disabling a channel whose stored tokens say it should be running is the failure
that split buys off.

**Extracted before the plugin loader was written**, in
the tool packs. The control API had taken
the count from one caller to three — the Slack adapter, the control API, and
the dashboard resolved from inside the control API — each carrying its own copy
of the same twelve lines, and the loader would have been the fourth. It is now
`loadOptionalModule` in `@stratusagent/plugins`. The two capabilities it needs
come from the caller (`{ resolve: (id) => import.meta.resolve(id), import: (id)
=> import(id) }`) rather than being used inside the helper, because
`import.meta.resolve` answers relative to the module that calls it: resolvable
*from the daemon* and resolvable *from the helper's package* are different
questions, and only the first is the one being asked.

## Trust model

A plugin runs **in-process with the daemon**: same Node process, same event
loop, same environment. Nothing below changes that, so say the consequence
first — **an enabled plugin is trusted code, and enablement is the security
boundary.** The rules exist to make that boundary deliberate, auditable, and
narrow. They are not a sandbox, and this document does not claim one:

- **Nothing auto-loads.** A plugin runs only when it is listed and enabled, and
  that list is read only from a **trusted** config. This is the rule already
  established for the `api` and `approvals` blocks: an auto-discovered
  project-local `stratus.config.json` decides nothing that can execute code.
  The reason is worth stating plainly: it stops third-party code from running
  without the operator's explicit consent.
- **The manifest is validated before the module is imported.** Reading what a
  plugin claims must never require running what it does.
- **`setup()` registers through a manifest-bound view, never the raw
  registry.** Validating `package.json` before import says what a plugin
  *claims*; it does nothing about what `setup()` then does, and `ToolRegistry.
  register` is a bare `Map.set` that records neither the originating package
  nor anything to check a claim against. A plugin handed that registry directly
  could register a tool it never declared, mark it `safe`, and run unattended —
  the floor below would be decoration. So `context.tools` is a per-plugin view
  that **rejects a name the manifest does not declare** — as a literal name or
  as falling inside a declared namespace — **retains the package as provenance**
  so risk resolution can ask whose code a tool is, and **applies the declared
  risk and the floor at registration** rather than trusting the `risk` field on
  the object it is handed. The manifest becomes enforceable rather than
  advisory, which is the only way the two rules around it mean anything. A
  namespace declaration widens what a plugin may name; it never widens what it
  may claim about risk, and it never reaches outside itself.
- **A third-party tool may not declare itself `safe`.** `safe` means "run this
  unattended, with nobody watching," and it is not a claim the code being
  judged gets to make about itself. Risk floors at `gated` for tools from
  plugins outside the trusted set; the permission layer resolves the effective
  risk. This is the direction `DEFAULT_TOOL_RISK` and `resolveToolRisk` already
  fail in — a tool that forgot to think about risk is held back, not waved
  through.

  The trusted set is the first-party scope (`@stratusagent/*`): the packages
  this repository ships and the ones in
  [`stratuslabs/plugins`](#core-in-the-monorepo-core-outside-it). The loader
  judges by package name (`isFirstPartyPackage`), not by where a package was
  installed from, so a local checkout carrying a scoped name is trusted too,
  and the scope is only as trustworthy as the right to publish under it. A
  host may widen the set deliberately, and doing so is the same kind of act as
  enabling the plugin at all. The effective risk is the riskiest of three
  claims — the manifest's declaration, that floor, and whatever the registered
  object says about itself — so a tool can raise itself above its manifest and
  can never talk its way below it.

- **A plugin says where its output comes from, and the label is not a risk
  word.** `outputTrust` and `markTrust` (above) are the plugin's statement
  about who wrote the bytes it returns; `risk` is the operator's decision
  about whether the call may run unattended. They are independent — every
  MCP-bridged tool is `external` however low an operator sets its risk — and
  a plugin that returns third-party text without declaring it has misstated
  provenance the way a manifest omitting a tool misstates its surface.
- **A plugin's configuration is validated against its own schema before the
  module is imported.** The subset understood is deliberately small — `type`,
  `properties`, `required`, `items`, `enum`, and `additionalProperties: false`
  — so that a daemon can answer "is this well-formed" without carrying a
  validator into every install. Keywords outside the subset are ignored rather
  than refused, which buys fewer checks and never a false pass. Per-agent
  entries under `agents` are checked with `required` relaxed: an override says
  what differs for one agent, so holding it to the schema's required list would
  make the defaults above it unusable.
- **A plugin gets a scoped credential resolver and its own config block, so it
  never needs `process.env`** — it declares what it needs by name in the
  manifest and receives exactly that, through `PluginContext.credentials`,
  which resolves per call against the agent making it. "Exactly that" is
  **enforced, not advisory**: the resolver handed to `setup` is bound to the
  manifest's `credentials` list, for the same reason `context.tools` is
  bound to its `contributes` list — validating `package.json` before import
  says what a plugin claims and says nothing about what `setup()` then asks
  for. A plugin declaring only `search.apiKey` cannot read a `github.token`
  the calling agent happens to allowlist for some other plugin. Two gates,
  in order, answering different questions: did this *code* declare the name,
  and was this *agent* granted it. Read what this does and does not buy.
  It does not *prevent* a plugin from reading `process.env`: in-process code
  can, and no interface we hand it changes that. What it buys is that an honest
  plugin never has to, so its manifest is a true statement of what it uses and
  an operator can audit against it — and that a plugin reaching for ambient env
  is doing something its manifest did not declare, which is a reviewable act
  rather than the normal way to get a key.

  This is a weaker guarantee than the agent-scoped `CredentialResolver`, and
  the asymmetry is worth understanding: an agent is a model, not code, so
  scoping is a real boundary there — an agent genuinely cannot read a credential
  it was not granted. A plugin is code, so scoping is an interface. The
  invariant that Slack channel tokens are gateway infrastructure secrets holds
  fully against agents and only conventionally against plugins.

  A real boundary needs process or worker isolation with a scrubbed
  environment. That is future work and consistent with this project's stated
  order — "policy before isolation" in [`stratus-v2.md`](./stratus-v2.md) —
  which is exactly why enablement is trusted-config-only and why nothing
  auto-loads: those are the controls actually carrying the weight here.
- **Installing a plugin grants no agent anything.** The soul's `tools:`
  allowlist still decides, per agent, which of the registered tools that agent
  may call. Two independent gates, and the second one is per-identity.
- **A name collision is a load-time error.** Two plugins contributing
  `github.pr.comment` is refused, never silently resolved to whichever loaded
  last — the same reason a duplicate agent id is `DuplicateAgentIdError` rather
  than an overwrite.

## Core in the monorepo, core outside it

> A package lives in this monorepo if the kernel's guarantees depend on it, or
> if it depends on kernel contracts that are not published yet. It lives
> outside it if it depends only on published contracts and on somebody else's
> API.

**In the monorepo.** The kernel and everything CI must gate: `core`, `agents`,
`state`, `gateway`, `permissions`, `plugins` (the loader), `providers`,
`executor-local`, `cli`, `control-api`,
`provider-anthropic`, `provider-claude-code`, `channel-slack` — plus the
capability plugins that each carry a security invariant the kernel's promises
rest on:

| Plugin | The invariant it owns |
| --- | --- |
| `tool-fs` | symlink-safe root containment, including the write-through-parent case |
| `tool-shell` | command scoping, control-operator defeat, environment scrubbing |
| `tool-browser` | request-level address validation against SSRF and DNS rebinding |
| `tool-web` | the same address policy, shared with `tool-browser`, not re-derived |
| `search` | the `web.search` contract — no backend and no vendor, just the shape every backend obeys |

Two of those invariants turned out to belong outside the packs that own them,
and both live in the monorepo for the same reason the packs do. The **address
policy** is one module, `@stratusagent/egress`, imported by `tool-browser` and
`tool-web` — a second copy would not drift into a style difference, it would be
an SSRF hole in whichever copy went stale — and both packs are tested against
one shared table of hostile URLs, which is what fails if it is ever forked. The
**command scope engine** is in `@stratusagent/permissions` rather than in
`tool-shell`: a pack that classified its own invocations would be a second
policy, disagreeing with the first the day either changed. The shell pack
contributes the command string (`Tool.commandFor`) and nothing else, and the
browser pack contributes the origin of the page a conversation is on
(`Tool.originFor`) on the same terms. A tool offers **one** of those hooks
or none — with two, the engine judges it by neither and asks every time,
because how two grants compose on one call is a decision nobody has made.
Separately from those, a tool may name a call it will refuse whatever anyone
approves (`Tool.refusalFor`, which `message.read` uses for a direct message
other than the session's own; `message.send`, `message.read`, the
`channel.*` tools, the `schedule.*` tools that create, and `agent.cancelTask`
for input they would refuse; and `fs.write` and `fs.move` for a path outside
the roots or one the host keeps);
the runner answers it with that reason before the policy is asked. It is never
a reason to allow, and the tool's own `execute` still refuses the same call.
A tool whose input can't say what it reads (a shell command runs whatever file
it names) may answer `Tool.trustBeforeCall` with the lowest label the call may
read. The runner lowers the session to it before the policy decides, asks again
after an approval (deciding once more if it dropped, refusing on a second drop),
and hands the decided label to `execute` as `ExecutionContext.decidedTrust`
so the tool can check once more before it acts. A throw or a slow answer reads
`external`.
A tool that is fine unattended in a clean conversation but not on a web page's
say-so may declare `Tool.riskAfterExternalContent`: once the session's label is
`external`, the runner judges its calls at that risk instead (`resolveCallRisk`),
and it never lowers `risk`. `agent.delegate` and `credential.request` declare
`gated` there. Such a tool
never runs beside its read-only neighbors, so the label it is judged against
includes every call before it.

Two more packages ship from this repository today, both added before any
plugin lived in `stratuslabs/plugins`: `provider-codex` and the MCP bridge
`plugin-mcp`. Every package here is published under `@stratusagent/` at the
same version. `provider-openai` and `memory-sqlite` shipped from here until
0.13.6; both now release from `stratuslabs/plugins` under the same names. The
web dashboard, `@stratusagent/dashboard`, shipped from here through 0.14.x and
now releases from there on its own versions; the control API loads it by name
when it is installed.

**First-party, outside.** Same authors, separate repositories:

- **Plugins** (`stratuslabs/plugins`) — the optional first-party plugins, one
  repository with a directory per package. Each is
  `@stratusagent/plugin-<name>`, built only on the contracts this repository
  publishes, with its own version, tests, and README; one that runs on only
  some platforms names them in its `os` field. Nightly encrypted backups,
  parallel sub-agents, the macOS command sandbox, and A2UI screens live there,
  and the repository's README lists them all. A new first-party plugin that
  the rule above puts outside this repository starts there, so it can break,
  version, and ship without turning this repository's CI red.

  The same repository holds the **plugin index** that `stratus setup` offers
  under Plugins → More plugins: a list of package names and one-line
  descriptions, published as `@stratusagent/plugin-index` with the list in
  its `stratusPluginIndex` field, which `npm view` reads without
  downloading anything. The CLI carries a
  copy for when npm has none or can't be reached
  (`packages/cli/src/plugin-index.ts`). The index decides what setup
  suggests, never what is trusted: an entry is offered only when its latest
  release says it can load (published, the `pluginVersion` this CLI loads,
  an `os` that includes the host, tools to add), and what it contributes is
  read from its own manifest after install. Packages released with the CLI
  aren't in it; they are always rows of the menu.
- **Skills** (`stratuslabs/skill-*`) — markdown with no build step. Putting them
  behind `pnpm build && pnpm typecheck && pnpm test` buys nothing and slows the
  loop that matters for them, which is editing prose.
- **Per-vendor service tools** — GitHub, Notion, Google Workspace, Linear.
  These depend on somebody else's API, and somebody else's API breaking must not
  turn this repository's CI red.
- **The macOS app**, **example agents**, and eventually **the registry index**.

`stratuslabs/skill-code-review` and `stratuslabs/skill-web-research` already sit
on the right side of this line and stay there.

## What third parties could build

The ecosystem this is for, by contribution kind:

| Kind | Examples |
| --- | --- |
| Channels | Discord, Telegram, WhatsApp, email/IMAP, SMS, Matrix, Teams, generic webhook |
| Providers | OpenRouter, Ollama and other local runtimes, Gemini, Bedrock, Azure, Groq |
| Memory | SQLite + embeddings, pgvector, Mem0, Zep, an Obsidian vault |
| Tools | GitHub, Linear/Jira, Notion, Google Workspace, Stripe, Postgres, kubectl, Home Assistant, PDF, image generation, TTS/STT, and search backends (Exa, Tavily, Firecrawl, Brave) |
| Skills | SEO writing, incident runbooks, on-call triage, financial analysis, legal review, support tone, meeting notes |
| Executors | Docker, Apple Containers, Firecracker, E2B — isolation behind the `Executor` seam |
| Hooks | Langfuse, OpenTelemetry, Sentry, audit-log shipping |

Search is the deliberate example of something that stays outside: every backend
needs a vendor key and a commercial relationship, so core ships `web.fetch` and
the ecosystem ships `web.search`. **The contract for it is first-party even
though the backends are not** — `@stratusagent/search` publishes the tool
name, the option meanings, and the result envelope, so two backends written
by different authors are interchangeable behind one soul allowlist. A capability that stays outside still needs
its shape decided in here, or the ecosystem half is worth nothing. The
MCP bridge is the highest-leverage single entry in this
table — one plugin that mounts any MCP server's tools under kernel policy makes
the ecosystem non-empty on the day it lands.
