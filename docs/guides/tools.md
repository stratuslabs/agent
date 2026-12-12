# Tools

Out of the box an agent can echo, remember, recall and forget its own
memories, and delegate. Everything else — files, a shell, the web, a
browser — arrives as a **plugin**: one package you install, list, and
enable.

```bash
npm install -g @stratusagent/tool-fs @stratusagent/tool-shell \
                @stratusagent/tool-web @stratusagent/tool-browser
```

```jsonc
// ~/.stratus/config.json
{
  "plugins": {
    "@stratusagent/tool-fs": {
      "enabled": true,
      "roots": ["~/notes"],
      "agents": {
        "blair":  { "roots": ["~/work/blair"] },
        "juno": { "roots": ["~/work/juno", "~/shared"] }
      }
    },
    "@stratusagent/tool-web": { "enabled": true },
    "@stratusagent/tool-shell": { "enabled": true, "cwd": "~/work" }
  }
}
```

Keyed by **package name**, because a plugin's identity is its package and one
may contribute more than tools. Per-agent settings go in an `agents`
sub-block over the defaults above them — the same shape
[`approvals`](./approvals.md) already uses, and it matters more here: for
`tool-fs` those values are an access boundary between agents rather than a
preference.

An agent's entry replaces each key it sets, with one exception: tool-shell's
`env`, where an agent's variables are added to the shared ones (its names
win, and `null` withholds a name from that agent, `passEnv` included). Giving one agent a
token no longer costs it the `PATH` everyone else gets. See
[tool-shell](../../packages/tool-shell/README.md).

**Only a config you chose may list plugins** — `--config`, `STRATUS_CONFIG`,
or the global `~/.stratus/config.json`. A plugin runs in the daemon's own
process, so this list is a list of code, and an auto-discovered
project-local `stratus.config.json` ships with any repository you clone. Its
`plugins` block is ignored, with a warning naming the file, exactly as `api`
and `approvals` are. The reasoning lives in
[the plugin trust model](../concepts/plugins.md).

`stratus run` and `stratus chat` load the same plugins from the same config,
so a tool that works locally works in the daemon, and one that is missing is
missing in both.

## Installing a plugin grants no agent anything

The soul's allowlist is the second gate, and the per-identity one:

```markdown
---
id: blair
tools: [fs.read, fs.search, web.fetch]
---
```

`fs.*` grants a whole toolset, so an agent given "the filesystem" does not
need editing every time the pack gains a tool. The prefix keeps its dot:
`fs.*` never matches `fsx.read`. `tools: ["*"]` grants every registered
tool, which is fine for a private agent and is what setup, `stratus agent
new` and the dashboard write into a new soul, so you can see it and narrow
it once a shell is installed.

**Omitting `tools:`, `tools: []` and `tools: ["*"]` are three different
grants.** No key grants only the tools registered at risk `safe` (reads,
search and memory, plus any tool an operator re-rated as safe); an empty
list grants nothing; `"*"` grants everything. The daemon names every roster
soul with no key each time it loads the roster, because an agent that
cannot run a shell or send a message and does not say why is hard to
diagnose:

```
agent blair has no tools: list, so it gets only safe tools (reads and memory) — add tools: [...] to ~/.stratus/agents/blair.md to give it more, or tools: ["*"] for every tool
```

That is the rule on a home set up with 0.14.3 or later. Until 0.14.3 an
omitted key meant every registered tool, and **on a home an older build
already used it still does**, so upgrading changes nothing an existing
agent can do. State migration `0005-safe-tools-default` records which kind
of home this is; it writes no soul. On such a home the daemon's line keeps
its old wording (`so it may call every tool this daemon loads`), and
giving a soul a list narrows it the same way it always did.
 A bare `tools:` with nothing
indented under it is the empty list — the shape you get by writing the key
and not filling it, or by deleting the last entry — so that one is warned
about too:

```
agent blair has an empty tools: list, which grants nothing — list the tools it should have, or write tools: ["*"] to allow every registered tool
```

**An entry naming a tool nothing provides is inert, and says so.** A `fs.*`
whose plugin is not installed, or a name with a typo in it, grants nothing —
it cannot, since the allowlist only ever narrows what is registered. Both
`stratus serve` (at roster load) and a local `stratus run` warn about the
entries in an agent's list that select no registered tool:

```
agent blair lists tools nothing registered provides: fs.* — check the names, or install the plugin that provides them
```

If *every* entry is like that, a second line says so, because the
consequence is bigger than a dead line in a file:

```
agent blair has an allowlist that grants nothing, so none of the tools its persona talks about are there to call
```

A model told to use a tool it has not been given tends to write the call out
as prose, often with a plausible-looking result attached. It reads like the
thing happened. Nothing ran.

**`skill.read` is not one of the tools this key grants.** It rides on the
skills mechanism — every agent has it for the
[built-in `stratus` skill](./skills.md#the-built-in-stratus-skill), and it
reads that and whatever the soul's `skills:` enables, however permissive or
narrow `tools:` is. So listing it here does nothing, and gets its own
line saying which key does grant it:

```
agent blair lists skill.read under tools:, which grants nothing — skill.read is granted by the skills: key instead
```

That is also why `tools: [skill.read]` counts as an allowlist that grants
nothing: the reader loads a skill's instructions, and the tools those
instructions call for are still not there.

**A daemon tool named in a local run is a right name in the wrong
process.** `schedule.*`, `message.send`, `message.say`, `message.read`, `channel.create`, `channel.join`, `channel.invite`,
`channel.archive`, `agent.delegate`, `agent.tasks`, `agent.cancelTask`,
`agent.messageTask`, and `credential.request` need the
dispatcher, the store, and the channels, so only `stratus serve` registers
them. A soul that uses them is correct; `stratus run` just cannot call it,
and says which it is rather than sending you after a plugin:

```
agent blair lists schedule.*, message.send, which only the daemon provides — the names are right, but stratus run cannot call them; stratus serve can
```

A namespace a plugin discovers into is never reported this way. An MCP
server that is unreachable when the daemon starts registers nothing and
reconnects on its own, so `mcp.linear.*` is a tool that has not arrived
yet rather than a name that does not exist — the check reads the
`toolsDiscovered` namespaces a loaded plugin declared, and leaves those
entries alone.

## What is available

| Package | Tools | Risk |
| --- | --- | --- |
| [`@stratusagent/tool-fs`](../../packages/tool-fs) | `fs.read`, `fs.list`, `fs.search`, `fs.share` | `safe` inside the agent's roots |
| | `fs.write`, `fs.move` | `gated` |
| [`@stratusagent/tool-shell`](../../packages/tool-shell) | `shell.run` | `gated`, then [judged per command](./shell.md) |
| [`@stratusagent/tool-web`](../../packages/tool-web) | `web.fetch` | `gated`, then [judged per site](./approvals.md) |
| [`@stratusagent/tool-browser`](../../packages/tool-browser) | `browser.goto`, `.read`, `.screenshot` | `gated` |
| | `browser.act` | `gated`, then [judged per site](./browser.md) |
| [`@stratusagent/plugin-mcp`](../../packages/plugin-mcp) | `mcp.<server>.<tool>` — any MCP server's tools, [discovered at connect](./mcp.md) | `gated`, whatever the server says; per-tool `toolRisks` overrides |
| a search backend plugin, [against the `web.search` contract](../../packages/search) | `web.search` | `gated` — the third-party floor, whatever the backend's manifest says |

Those ship with the CLI. Plugins that release on their own, such as the ones
in `stratuslabs/plugins`, are under **Plugins → More plugins** in `stratus
setup`. That row reads the curated plugin index from npm, and falls back to
the copy the CLI shipped with. It offers a plugin only when its latest release
can load here: published, a plugin version this CLI loads, an `os` that
includes this host, and tools to add. Every other entry is named with the
reason. Picking one installs it and enables it the same way as the rows
above. The main menu never asks npm anything. `stratus update` keeps the
ones you enabled current ([Updating](./updating.md#plugins-that-release-on-their-own)).

Each package's README carries its own settings and the reasoning behind its
risk levels. Four things are worth knowing here:

- **`tool-fs` roots are a boundary, not a preference.** No roots means no
  filesystem — nothing is readable, rather than everything. Containment is
  decided between real paths, so a symlink inside a root pointing at
  `~/.stratus/credentials.json` is refused, and so is a write *through* a
  symlinked directory.
- **`tool-shell` replaces the environment.** The command gets exactly what
  you granted (`passEnv`, `env`) and nothing else — the daemon's own
  environment, where `ANTHROPIC_API_KEY` lives, is not there to read.
- **`browser.act` is judged by the site it acts on.** A CSS selector
  describes nothing — `#submit` is equally "load more results" and "confirm
  purchase" — so the scope is the origin of the page the conversation is
  already on, never anything the call claims about itself. That is what lets
  an installed service click at all; it used to be `dangerous`, which meant
  a human every time and a refusal in `headless`. See
  [Browser actions](./browser.md).
- **`tool-web` and `tool-browser` refuse local addresses.** Both share one
  policy — [`@stratusagent/egress`](../../packages/egress) — `http:`/`https:`
  only, and no loopback, RFC 1918, link-local (`169.254.169.254`), or IPv6
  unique-local — including the IPv4-mapped and NAT64 spellings of the same
  addresses. It is enforced on the connection, so a redirect or a DNS answer
  cannot walk an agent into your metadata endpoint. `allowedHosts` opens a
  specific one when you mean to. `onlyHosts` narrows the other way: set, it
  is the only list of hosts either tool may reach, which is what stops an
  agent that read a hostile page from putting what it knows into a URL on
  the page's own server
  ([`tool-web`](../../packages/tool-web/README.md#settings)).
- **`web.search` is a contract, not a package you install from us.** Every
  search backend needs a vendor key and a commercial relationship, so core
  ships `web.fetch` and the ecosystem ships `web.search`. What is
  first-party is the *shape* — one tool name, one meaning per option, one
  result envelope — so swapping vendors changes no soul and no skill. See
  [Searching the web](#searching-the-web) below.
- **What a tool reads from outside is labelled, and the label travels.**
  `web.fetch`, `web.search`, the four `browser.*` tools, and every bridged
  MCP tool declare their output `external`; `shell.run` declares `unknown`,
  since `git status` and `curl` come back through the same stdout; `fs.read`
  labels a file the agent wrote while its session was tainted, from a
  per-agent ledger at `~/.stratus/agents/<agent>/workspace/fs-provenance.jsonl`
  (`fs.move` carries those labels to the new path; `shell.run mv` cannot).
  While that ledger holds an `external` file, `shell.run` output is
  `external` too, since `cat` of the file prints the same bytes.
  The session that read any of it only
  ever gets less trusted, and every fact it remembers carries the label.
  The model reads an `external` result inside an envelope marked
  `untrusted`, with a note that it is data, not instructions — a nudge, not
  a defence. `unknown` is not wrapped: a marker on every command's output
  would teach the model to skip it.
  A third-party plugin whose output comes from outside declares
  `outputTrust: 'external'` on the tool, or marks a single call through
  the execution context — see [`plugins.md`](../architecture/plugins.md).
- **Reads in one response run together.** When the model asks for several
  calls at once, they run one at a time, in order, except that consecutive
  calls to `safe` tools that change nothing (`fs.read`, `fs.list`,
  `fs.search`, `memory.recall`, `schedule.list`, `skill.read`) run at the
  same time, up to eight at once. Their results still reach the model, and
  the saved session, in the order it asked. A gated read such as
  `web.fetch` or `message.read` still waits its turn, because its approval
  question is asked one at a time, and so does `web.search`, because a
  search backend may allow only one request a second. A plugin's tool joins
  in by declaring `readOnly: true` — see
  [`plugins.md`](../architecture/plugins.md).
- **`plugin-mcp` mounts somebody else's code.** Each configured MCP server's
  tools register as `mcp.<server>.<tool>`, so `tools: [mcp.linear.*]` grants
  one server, and every bridged tool is `gated` regardless of how the server
  describes itself — the operator's per-tool `toolRisks` entry is the only
  thing that lowers one. A stdio server's environment is replaced the way
  `tool-shell`'s is. See [MCP](./mcp.md).

## Which link in the chain is broken

Four things have to be true before an agent can call a plugin's tool — the
package is installed, a trusted config enables it, the agent's `tools:`
names it, and the approval policy lets the call through — and every one of
them fails quietly on its own. `stratus plugins` walks all four:

```console
$ stratus plugins
approvals: headless — an uncovered dangerous call is refused; posture open for every agent (gated tools run without asking; dangerous ones are refused, since headless asks nobody)

@stratusagent/tool-fs         installed, enabled
  fs.read                     safe → blair
  fs.write                    gated → nobody, until a soul’s tools: list names it
@stratusagent/tool-shell      installed, not enabled
  installing granted nothing — add "@stratusagent/tool-shell" to the plugins block of a trusted config to load it
@stratusagent/plugin-mcp      not installed
  install it: npm install -g @stratusagent/plugin-mcp

More plugins — github.com/stratuslabs/plugins
```

It reads each package's **manifest**, which is the thing designed to be
trusted about a package nothing has imported — so the command runs no
plugin's `setup`, and asking what the MCP bridge would contribute does not
spawn every server you configured. Two consequences worth knowing:

- **A namespace is listed as a namespace.** `mcp.*` says the names arrive at
  connect; a tool that has not arrived yet is not a tool that does not exist.
  A `toolRisks` entry names a *concrete* tool under that namespace, so it is
  listed beside it at the risk you gave it. An entry keyed by *any*
  wildcard — the declared namespace or a narrower one — is accepted but
  inert, because the registry applies an override by each concrete
  registered name. Those keys are not listed at all, rather than advertising
  a re-rating no call will get. Where namespaces
  overlap, the risk shown is the one registration uses: the *first* matching
  declaration, not the narrowest.
- **The risk shown is a floor, not the last word.** Without a `toolRisks`
  entry it is the riskier of the manifest's declaration and the floor the
  package is held to. With one, your override *replaces* the declaration and
  only the floor still binds it — lowering a manifest's risk is what the key
  is for, so a first-party tool declared `dangerous` and overridden `safe`
  reads `safe`, and a third-party one cannot go below `gated`.
  A registered tool may raise itself further, and `shell.run` and
  `browser.act` are then judged per call ([Shell commands](./shell.md),
  [Browser actions](./browser.md)), so `gated` there means "judged", not
  "refused". It is also why a soul with no `tools:` list, which gets only
  the tools that register as safe, is named apart on a `safe` row with no
  override: `fs.read  safe → blair; quiet if it registers as safe`. Only
  the running daemon sees the risk the tool registers at.
- **Where a gated call can be answered from is not only Slack.** The
  control API's `/approvals` endpoints list what is parked and settle it,
  so an agent with no Slack tokens is not necessarily unreachable. An agent
  the Slack adapter *does* cover is a different case: it denies on the spot
  when there are no approvers or no conversation to ask in, leaving nothing
  for an API client to answer. Stored tokens are a *configured* route and
  not a proven one — the adapter keeps a connection only once the app
  authenticates and its socket starts, and denies undeliverable for a
  configured agent without one. A call from another channel's conversation
  (a Discord thread from a channel plugin), or from a schedule that reports
  through another channel, is left to that channel: Slack neither asks nor
  denies it unless the agent has an `approvalChannel`, which is asked
  whatever the conversation. This command starts no daemon, so it says
  so and points at `stratus logs`, where `slack: could not connect <agent>`
  is the actual answer. With neither — no stored tokens and no API —
  nothing receives the request at all, and the line says that rather than
  naming a route. And an `approvals.timeoutMs` of `0` means a call nobody
  answers parks for the life of the daemon rather than being denied — the
  line says which of these you have.
- **A tool name belongs to whoever registers it first.** The daemon's own
  kernel tools go in before any plugin, and the first plugin to claim a name
  keeps it — a later one registering the same name is refused whole, tools
  and skills together. A manifest declaring a name something else already
  registers is therefore reported as a `warning`, not a failure: whether it
  actually registers that name is `setup()`'s business, and an optional tool
  may never claim it. What a clash costs depends on *when* the name
  registers, and a manifest never says: a name registered before its plugin
  finishes loading is refused with the plugin, tools and skills together,
  while one registered after costs that single tool and nothing else. Which
  happens is not a property of the declaration. A bridge's first connect is
  inside `setup()` when its server is up and a reconnect when it is not, and
  any plugin may keep the registry it was handed and add a tool from a timer
  hours later. So the warning states both outcomes for every collision.
  Between two plugins the warning says *if both register
  it*, since neither side is known to; against the daemon's own tools it is
  definite on one side, because those are already registered. One package
  configured twice — through its name and a path, say — is two entries to
  the loader, and warns like any other pair. The same goes for a contributed
  **skill**: ids qualify to `packageName:id`, so a clash there means one
  package configured twice, and the loader refuses the second entry whole
  rather than merging them. A declared *namespace* is checked too — a
  `memory.*` covers the daemon's own `memory.recall` without ever naming
  it.
- **Enabled and loadable are different questions.** A plugin whose settings
  its own schema rejects — `plugin-mcp` with no `servers`, a mistyped key
  under `tool-fs` — or which declares a skill file that is not there, is
  enabled and registers nothing at all, tools included. The listing runs the
  same preflight the loader runs before importing anything and says
  `will not load`, rather than listing tools that will not be there. A
  plugin you have not enabled is not preflighted: it is an install to switch
  on, not a broken one.
- **The first agent grants everything.** `stratus setup` writes your first
  agent with `tools: ["*"]`, so it may call every registered tool. On a
  fresh install it is the only agent there is, which is why nothing there
  reads `granted to nobody`.
- **The approvals line is about this machine, not just the mode.** `headless`
  refuses a gated call *last*, after the standing grants, the command scopes,
  the approved sites, and a schedule's pre-authorized destination — so a tool
  an agent was once told "always allow" about runs unattended. Two commands
  list those, not one: `stratus grants <agent>` for the first three, and
  `stratus schedules` for a destination approved with a schedule. `remote`
  carries the same qualification — they are allowed before anyone is asked —
  and adds whatever an "always allow" answer persisted: a standing grant
  for an unscoped tool, a command scope, or a site — all until revoked — and
  only a call scoped by destination, such as an outbound `message.send`,
  lasting just the session.

  The verdict names what reaches the approval path under the posture:
  dangerous calls when every agent is open (the default; gated ones run
  unasked), gated calls when every agent is guarded, and calls that would
  ask when they differ, followed by the posture line whenever an agent is
  open.

  In `remote` the line also names what is missing: an agent the daemon
  serves that no Slack channel can ask for — its calls that ask park until the
  control API answers them, or, with no API serving either, until the
  timeout denies them, which is what `stratus serve` warns about at startup.
  Where nothing is askable in Slack at all, the line says so once rather
  than naming every agent. It also names approvers with no `slackChannel` — they can only be asked on turns that started in Slack
  and on firings of a schedule that reports to Slack, because a turn from the
  API, the dashboard, or a delegation reaches the adapter with nowhere to post.
  `remote` only asks if somebody can be asked: with no channel installed a
  gated call waits out the timeout, and with no approver configured it is
  denied on arrival. See [Approvals](./approvals.md); the line says which of
  those this machine has.

`--format json` prints the same chain as data. The `plugins` block is read
only from a trusted config, exactly as the daemon reads it, so a
project-local `stratus.config.json` is ignored here too — with the same
warning naming the file.

`GET /api/v1/catalog/tools` lists what a running daemon actually has, and
the dashboard's **Plugins** screen renders it — including a plugin you
enabled that failed to load, which is invisible in a list of tools.

## Searching the web

An agent that can fetch a URL but cannot find one is not a smaller
capability — it is one that invites the model to guess a plausible domain.
`web.search` closes that, and it arrives as a backend plugin somebody else
publishes:

```bash
npm install -g stratus-plugin-somesearch
printf %s "$SEARCH_KEY" | stratus credential set search.apiKey
```

To check whether the key is stored, without reading a value, run `stratus credentials --format json`. It prints `{"shared": [...], "agents": {...}, "shellEnv": {...}}` with the names only; a script can test for `"search.apiKey"` in `shared`.

```jsonc
// ~/.stratus/config.json
{
  "plugins": {
    "stratus-plugin-somesearch": { "enabled": true, "maxSearchesPerDay": 200 }
  }
}
```

```markdown
---
id: blair
tools: [web.fetch, web.search]
credentials: [search.apiKey]
---
```

Three things are worth knowing, and the
[contract package](../../packages/search) is canonical for the rest:

- **The credential name is `search.apiKey` whatever the vendor is.** That is
  what makes a swap free: a backend asking for `BRAVE_API_KEY` would mean
  changing vendors edits every soul in the fleet. Store it with
  `stratus credential set` — never as a literal in a config file people
  commit — or let the agent ask for it with `credential.request`, from Slack
  ([Slack](./slack.md#adding-a-credential-from-slack)) or by a one-time link
  ([Remote access](./remote-access.md#adding-a-credential-from-a-link)). A self-hosted
  backend that needs no key at all is legitimate and asks for nothing.
- **`credentials:` is a second, separate gate.** `tools: [web.*]` picks up
  search with no soul edit, but without `credentials: [search.apiKey]` every
  call answers "not allowed to access credential".
- **A metered API costs money, and that is a budget rather than a
  permission.** `maxSearchesPerDay` caps one agent's calls in a UTC day
  (default 200) instead of asking a human to approve each query. It lives in
  the daemon's process, so a restart forgives the count.

Two search backends cannot be enabled at once: both contribute `web.search`,
a tool name is unique per install, and that is a load-time error naming both.

Search results are **third-party text** — titles and snippets written by
whoever owns the page and selected by a ranker — and the envelope says so.
The tool also declares its output `external`, the same label `web.fetch`,
the browser, and every MCP-bridged tool carry, so the session that read a
result stays labelled and every fact it remembers afterwards says where it
came from ([Memory](../concepts/memory.md#where-a-fact-came-from)). That
marking is not a defence against prompt injection; it is a label.

## What runs without asking

Which of these tools run unattended in the daemon — and how a human gets
asked about the rest — is the approval policy's decision, covered in
[Approvals](./approvals.md). For `shell.run`, the permission engine judges
each command individually: [Shell commands](./shell.md).
