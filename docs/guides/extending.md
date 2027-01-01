# Extending Stratus: providers, channels, memory stores, executors

Four things a plugin can supply besides tools and skills — and how each one
is selected once it is installed. The contract a plugin author writes
against is [`architecture/plugins.md`](../architecture/plugins.md); this
page is the operator's half: what to put in a config or a soul, and what
the daemon refuses.

Everything here follows the two rules every plugin already obeys. **A plugin
runs only when it is listed and enabled in a trusted config** — the global
`~/.stratus/config.json`, or a file passed with `--config` — never by being
installed. And **installing grants nothing by itself**: a provider has to be
selected by a soul, a channel needs tokens stored for an agent, and an
executor or memory store has to be named in the config before any of it
does anything.

```jsonc
// ~/.stratus/config.json
{
  "plugins": {
    "stratus-plugin-ollama":   { "enabled": true, "baseUrl": "http://127.0.0.1:11434" },
    "stratus-plugin-discord":  { "enabled": true },
    "stratus-plugin-vectors":  { "enabled": true },
    "stratus-plugin-sandbox":  { "enabled": true }
  },
  "executor": "sandbox",
  "memoryStore": "vectors"
}
```

`stratus plugins` lists what each installed plugin declares and how it is
selected:

```console
$ stratus plugins
stratus-plugin-ollama         installed, enabled
  provider ollama             a soul selects it with provider:
stratus-plugin-discord        installed, enabled
  channel discord             starts for the agents with tokens under channels.<kind> in credentials.json
```

## Providers

A plugin registers a provider under a **name** — `ollama`, `openrouter` —
and a soul selects it exactly as it selects a built-in:

```markdown
---
name: Blair
id: blair
provider: ollama
model: llama3
---
```

The same name works in the config file's `provider` and `fallbackProvider`,
in `--provider`, and in `STRATUS_PROVIDER`. A built-in name (`anthropic`,
`openai`, `codex`, `demo`) always means the built-in; a plugin cannot
register one of those.

Two things differ from a built-in provider, and both follow from the plugin
owning its own connection:

- **No sign-in is stored for it.** A plugin provider takes its endpoint and
  settings from its own block in `plugins`, and any key it needs through
  the credentials its manifest declares — a
  [named credential](../reference/config.md) the agent's soul allowlists,
  set with `stratus credential set`. `stratus setup` does not ask for one,
  and `stratus doctor` reports the provider without a key line.
- **`model:` is a hint the provider may leave unset.** A soul or config that
  names one gets it; one that does not runs on the provider's own default,
  and the roster listing says so rather than guessing.

Diagnostics show the resolved form, `plugin:ollama`, so a line in
`stratus doctor` or a session's metadata says at a glance that a plugin is
serving the run. A soul naming a provider no loaded plugin registers is
refused when its first turn is built, naming what *is* registered:

```
No provider named ollama is registered (plugins registered: fixture). Built in: demo, openai, anthropic, codex, chatgpt. Enable the plugin that contributes ollama in the plugins block of a trusted config, or select another provider.
```

A plugin provider works as a **fallback target** too: `fallbackProvider:
ollama` with a `fallbackModel` fails over to it when the primary errors
mid-run, under the same sticky-fallback rules as a built-in.

A plugin can also wrap a **harness**, a CLI or SDK that runs its own tool
loop. It registers with `hostsOwnLoop: true`, and `create` is then handed
`executeTool`, which runs the agent's tools through the same allowlist and
approvals as any other turn, and the agent's `maxTurns`. The plugin has to
turn the harness's own tools off and offer it only the tools in the request,
since Stratus cannot gate a tool it never sees. A turn such a provider was
running when the daemon stopped unexpectedly is reported as failed rather
than picked up again, because it may already have acted. See
[the plugin architecture](../architecture/plugins.md) for the full contract.

The first-party one is
[`@stratusagent/provider-openai`](https://github.com/stratuslabs/plugins/tree/main/provider-openai) (in `stratuslabs/plugins`): the same
chat-completions adapter the built-in `openai` selection uses, registered
as `openai-compatible`, with its endpoint in its config block and its key
resolved per agent from the `openai.apiKey` named credential.

## Channels

A channel plugin registers an adapter for a **kind** — `discord`, `matrix` —
and carries the agents that have transport secrets stored for that kind,
or, for a channel that needs none, the agents its own config block lists
under `agents` (iMessage on the daemon's own Mac is bound that way).
Those are the agents it speaks for, inbound and out: an agent's
`message.send` to that kind goes through the adapter carrying it, and an
agent no adapter of the kind carries is refused rather than posted under
another agent's identity.
The secrets live where Slack's tokens already do, in
`~/.stratus/credentials.json` under `channels.<kind>.<agentId>`, and the
plugin's README says which names to store:

```jsonc
// ~/.stratus/credentials.json (0600)
{
  "channels": {
    "slack":   { "blair": { "appToken": "xapp-…", "botToken": "xoxb-…" } },
    "discord": { "blair": { "botToken": "…" }, "juno": { "botToken": "…" } }
  }
}
```

Store them at the machine with `stratus channel set`, which asks for each
value without echoing it (or reads one per line from stdin) and never takes
one from the command line:

```console
$ stratus channel set discord --agent blair botToken
botToken (not echoed):
Stored botToken for blair on discord in ~/.stratus/credentials.json (readable only by you).
$ stratus channel list
discord:
  blair  botToken
```

`stratus setup`'s Channels row does the same for every kind an enabled
plugin declares, and shows an agent bound by its plugin's config too.
Remotely, the control API's `PUT /credentials/channels/discord` takes
`{ "agentId": "blair", "secrets": { "botToken": "…" } }`. Each replaces what
that agent had on that kind and never disturbs another kind's; `stratus
channel remove discord --agent blair` forgets one. `GET /credentials` lists
which agents are bound on each kind, ids only. A running daemon reads them
at its next start (`stratus restart`), unless the channel implements
`reload()` (Slack does), in which case it picks them up when they're saved.

Who may approve a channel's gated calls is in the plugin's own config
block, not the trusted `approvals` block, whose approver lists are Slack's —
see [the plugin architecture](../architecture/plugins.md#registering-providers-channels-memory-stores-and-executors)
for that and for what the channel contract gives an adapter that is not
shaped like Slack.

These are **the daemon's secrets, not the agent's**. A channel plugin
receives its own kind's entries through a host-owned handle; nothing
resolves them through a soul's `credentials:` list, so an agent cannot read
the tokens of the transport carrying it, whatever the token is called.

One agent may be reachable on several kinds — Slack and Discord both — and
that is not a collision. What collides is two plugins both claiming the
same kind for the same agent, which refuses the second plugin at load.
Channels start after the roster and stop before plugins are disposed, in
the order the `plugins` block lists them.

`stratus run` and `stratus chat` have no channels; a channel plugin listed
in the config still loads there, registers nothing, and is told so if it
asks for its secrets.

## Memory stores

A memory-store plugin registers a store under a name, and the config
selects it fleet-wide:

```jsonc
{ "memoryStore": "vectors" }
```

`file` (or the key absent) is the built-in store. The selected store backs
`memory.remember`, `memory.recall`, `memory.forget`, `memory.pin`, and the
memory each turn's prompt is built from, for every agent — still keyed per
agent by the [memory contract](../concepts/memory.md), so two agents on one
store never see each other's entries. `stratus run` reads the same key from
the same trusted config, so a local test remembers into the store the
daemon would.

A contributed store declares which **revision** of the contract it is built
against, and a host serving a newer one refuses it at registration rather
than routing it traffic. That is not ceremony: the change that broke
compatibility here was the *shape* of an argument rather than the number of
them, so an older store still accepts the call and answers wrongly — an
options object bound where a limit belonged reads as an unbounded search.
Nothing at runtime can tell the two apart from the function, so the plugin
says which it is.

Five of the contract's methods are **optional**, and a store that omits one
gives up exactly the thing it names rather than failing: `reassertTrust`
leaves its operator no way out of `unknown`; `pin`, `unpin`, and `pinned`
leave the prompt with no pinned core; `topics` leaves it with no index of
what the agent knows about; `importEntries` makes `stratus memory import`
refuse. The required half — `append`, `list`, `search`, `forget`, `audit` —
is what every store must answer identically, down to the ordering tie-break
and which entries a bounded read keeps.

A read may name the **ordering** it wants. `recency` is mandatory and is
what the parity tests assert; a store asked for `relevance` or `hybrid` and
lacking it serves `recency` and reports that in the result rather than
erroring — so an embeddings-backed store is an additive capability here
instead of a contract break. `memory.recall` asks for `hybrid`, and the
built-in file store serves all three (see
[Memory](../concepts/memory.md#searching-it-yourself)), so a store that
ranks only by date will be asked for `hybrid` on every recall and should
answer with `recency`.

`stratus memory` is the exception that proves the rule: it reads and writes
the built-in store directly, with no plugin host, so against a fleet
configured for a contributed store it **refuses** rather than answering
from a file that store's agents never read.

A `memoryStore` naming something no loaded plugin registers **refuses to
start** rather than falling back to the file store: a daemon writing
memories somewhere the operator did not select is a daemon whose agents
remember into the wrong place.

The first-party one is
[`@stratusagent/memory-sqlite`](https://github.com/stratuslabs/plugins/tree/main/memory-sqlite),
released from `stratuslabs/plugins`: the same contract on one owner-only SQLite file, with no derived index, selected
with `memoryStore: sqlite` and a `path` in its config block. Nothing is
migrated between stores when you switch.

## Executors

An executor plugin registers an executor under a name — the seam an
isolated or containerized runtime arrives through — and the config selects
it for every tool call:

```jsonc
{ "executor": "sandbox" }
```

`local` (or the key absent) is the built-in child-process executor. As
with the memory store, a name nothing registers refuses to start: an
operator who selected a sandbox must not find their agents' commands
running on the host anyway. A session's metadata records which executor
ran it (`local-command` for the built-in, the registered name otherwise).

## What is trusted-config-only, and why

`executor` and `memoryStore` are read only from a trusted config, exactly
like `plugins`. The plugins block decides which code runs inside the
daemon; these two decide which of that code an agent's commands run in and
where its memories are written. An auto-discovered project-local
`stratus.config.json` ships in any repository you clone, and swapping a
sandbox executor for the host's is precisely the decision a clone must not
get to make — its key is ignored with a warning naming the file, and the
global file's choice stays in force. `PUT /config` on the control API
carries both across a settings save untouched and never writes them.

## Writing one

The contract — the `contributes` manifest kinds, the handles a plugin's
`setup()` registers through, what the view refuses and why, and the shape
each contribution takes — is in
[`architecture/plugins.md`](../architecture/plugins.md#registering-providers-channels-memory-stores-and-executors).
The four fixture plugins under [`fixtures/`](../../fixtures/README.md) are
the smallest complete example of each kind.
