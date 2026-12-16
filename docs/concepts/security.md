# Security posture

The one-page map of what protects what. Each rule is deliberate; the pages
linked own the full story.

Found a way around one of these? Report it privately, as
[SECURITY.md](../../SECURITY.md) describes, not in a public issue.

## Secrets on disk

- `~/.stratus/credentials.json` is `0600` (owner-read-only), and so are
  `~/.stratus/config.json` (plugin config carries secrets, such as
  tool-shell's `env` block), `~/.stratus/gateway-token`, `~/.stratus/gateway.json`,
  `~/.stratus/logs/stratusd.jsonl`, and everything in each agent's own
  directory — its `sessions.db`, its `memory.jsonl`, and its
  `whitelist.json`. The directory itself is `0700`, and so is each
  plugin's own state directory under `~/.stratus/plugins/`.
- **An agent's durable state is structurally its own.** Sessions, memories,
  and grants live under `~/.stratus/agents/<id>/`, so a store is opened on
  one agent's path and there is no query another agent's rows could come
  back from — the handle does not exist, rather than a filter having
  remembered to exclude them. What stays fleet-wide is the schedules and a
  session index carrying routing and status, never a message.
  ([State layout](../reference/state-layout.md))
- **Stored sign-ins are endpoint-bound**: a credential saved for one
  endpoint is never sent to an endpoint a project-local config selects.
- **Channel tokens are gateway infrastructure secrets.** Slack's live under
  `channels.slack.<agentId>`, and every plugin channel's under
  `channels.<kind>.<agentId>` beside them; none is resolvable through an
  agent's own credential allowlist — an agent must not be able to read the
  tokens of the transport carrying it. A channel plugin receives its own
  kind's secrets through a host-owned handle, never through the resolver
  agents use. ([Slack](../guides/slack.md), [Extending](../guides/extending.md#channels))
- **Named credentials are the opposite case, and share the file without
  sharing the door.** `search.apiKey` and its kind live under `named` and
  *are* resolved through an agent's allowlist, because they are an agent
  capability rather than the daemon's own — the agent's own entry first,
  then the fleet's shared one, then the environment. A soul that does not
  list a name cannot reach it. Channel tokens stay out of that path
  entirely; a namespace next door is not a way in.
  ([Tools](../guides/tools.md#searching-the-web))
- **An agent's own provider sign-in is the daemon's, not the agent's.**
  `agentSignIns.<agentId>.anthropic` decides which Claude subscription that
  agent's model calls bill to. Only runtime resolution reads it: no soul
  lists it, no tool resolves it, and no remote surface writes it. A session
  records a one-way fingerprint of the sign-in its Claude Code session was
  made under, never the token. An entry that is present and refused, or
  unusable, fails the turn instead of moving it onto a shared account.
  ([Setup](../start/setup.md#one-agent-on-its-own-claude-subscription))
- **The credentials file is replaced, never rewritten in place.** A named
  credential is resolved per tool call so that a rotated key needs no
  restart, which means the file has a concurrent reader — and a truncate
  followed by a write leaves a window where that reader sees an empty file.
  Each write lands in a `0600` temporary beside it and is renamed over the
  destination, so a reader sees the old document or the new one and a crash
  mid-write leaves the old credentials rather than none.
- **A credential value is never taken from the command line and never
  printed back.** `stratus credential set` reads it from stdin, because a
  secret in argv is a secret in shell history and in every `ps` on the
  machine, and at a terminal it reads with echo off, so the key is not on
  the screen or in its scrollback; `stratus credentials` reports names only.
- **Away from the machine, a named credential can only be added.** The
  control API's `POST /credentials/named` stores a name that is not stored
  yet and refuses one that is, for the fleet or for one agent, and refuses
  an agent's own entry over a shared one of that name, because the agent's
  is read first. Replacing a shared key would move every agent that uses it
  onto whatever account the new value belongs to, so removing stays with
  `stratus credential remove` at the machine, and replacing is done there or
  through an approver's replace form in Slack, never a link or the API.
  ([Control API](../../packages/control-api/README.md))
- **A credential an agent asks for never passes through the agent.**
  `credential.request` announces a name and a scope, nothing else; the
  Slack form's value goes from the approver's form to the credential store
  through that same add-only rule, and is authorized by *who submitted it*
  against the agent's approvers, on the click and on the submission. It
  grants the name to the requesting agent's soul and to no other agent,
  whatever scope the key was stored under. A replace request
  (`replace: true`) swaps a key the agent already holds, through a form
  only, with the same approver checks, and only where it's stored: a shared
  key needs the agent to have asked with `scope: "shared"`. Each add or
  replace from chat or a link appends a names-only line to
  `~/.stratus/credential-audit.log`. Once the conversation has read
  external content, the request itself is judged as a gated call before
  anyone sees a form, so a page can't have the agent ask for a key
  unchecked ([Approvals](../guides/approvals.md#after-an-agent-reads-the-web)).
  ([Slack](../guides/slack.md#adding-a-credential-from-slack))
- **A form can make one key readable by one agent's shell, and says so
  before anything is typed.** A request with `env` (`GH_TOKEN`) shows "Kai's
  shell commands will be able to read this as `GH_TOKEN`, so Kai can see the
  value", and answering it stores the value and that binding in one write; a
  channel whose form can't say it is never handed the request. The same
  approvers decide, and a binding gives nothing unless the agent's soul lists
  the name. A variable the agent names must look like a secret's (uppercase,
  ending in `_TOKEN`, `_KEY`, `_SECRET`, `_PASSWORD`, `_SID` or `_ID`),
  because a variable can change what an allowed command does
  (`GIT_SSH_COMMAND`, `NODE_OPTIONS`) while the permission engine judges the
  command text; any other name is the operator's, at the machine
  (`stratus credential env`), where only the refused list applies. A binding
  is for one agent, even on a shared key: a delegated agent runs as itself
  and gets only its own, while a sub-agent runs under its parent and gets
  the parent's. The config's `credentialsEnv` pins a variable over any
  binding, and the audit line names the variable. A command that prints a
  stored value as is gets `[redacted]` back in its place, which keeps an
  accidental `printenv` out of the conversation but stops no command that
  means to show it.
  ([tool-shell](../../packages/tool-shell/README.md#stored-credentials-in-the-environment))
- **A credential link is a bearer capability, by choice.** Where no form
  can be shown, an agent whose soul lists `credential.request` (or has no
  `tools:` key) is handed a one-time link to a form the control
  API serves, and holding the link is all it takes to answer that one
  request once, within 30 minutes: no sign-in. It goes through the same
  add-only rule and grants only the requesting agent, so its worst case is
  a key someone else chose under that one name, not a replaced one. The
  page loads nothing from elsewhere and sends no referrer, so the token in
  its address goes nowhere it was not sent. Before a link, a conversation
  that can't show a form (a pager call, a scheduled turn) gets one in Slack,
  only where the operator's config names (the approval channel, a firing's
  destination, the agent's home channel), never where session metadata
  points, and only an approver can answer it.
  ([Remote access](../guides/remote-access.md#adding-a-credential-from-a-link))

## What a cloned repo cannot decide

**Who may talk to an agent in Slack is the operator's list.** The
`principals` block names the senders an agent takes as its operator, and by
default (`"admit": "principals"`) everyone else is refused before a turn
starts. `"admit": "anyone"` answers them too, labeled `unknown` — see
[Who counts as the operator](../../packages/channel-slack/README.md#who-counts-as-the-operator).

The `plugins`, `approvals`, `principals`, and `api` config blocks are read
**only from a trusted config** — the global `~/.stratus/config.json` or a
file you passed yourself. An auto-discovered project-local
`stratus.config.json` ships in any repository; which code runs in the
daemon, who may approve its tool calls, whose messages an agent takes as
its operator's, and which interface it binds are not decisions a clone gets
to make. ([Configuration](../reference/config.md))

Nor does a clone get to decide **what the agent is told**: `soul` and
`systemPrompt` are read from a trusted config only. A `soul: ./AGENT.md` in
a repository you cloned is a system prompt written by whoever pushed it,
taking effect the moment you run `stratus run` in that directory — with
whatever tools and approvals that run has. `--soul`, `STRATUS_SOUL`, and
`STRATUS_SYSTEM_PROMPT` still name one, because the flag and the
environment are yours; the run says on stderr what the file asked for and
did not get, and names `--config <file>` as the way to trust it. The
daemon says the same once at startup — even when its runtime cannot
resolve, since that daemon starts too.

Nor does a clone get to decide **where your key goes, or which key it is**:

- **`apiKeyEnv` is ignored from an untrusted config.** Choosing the
  variable is choosing which of the machine's secrets this process picks
  up, and `"apiKeyEnv": "AWS_SECRET_ACCESS_KEY"` in a cloned repository is
  not a provider setting. The provider's own default variable is used
  instead. `STRATUS_API_KEY_ENV` still names one — the environment is
  yours.
- **No key is sent to a `baseUrl` an untrusted config chose.** This held
  for a stored sign-in from the start; it now holds for an exported key
  too. A project pointing at a local model is a real setup, so the run is
  refused rather than quietly redirected to the official API — trust the
  file with `--config <path>`, or move the base URL into
  `~/.stratus/config.json`.

## What an agent can reach

- **A plugin resolves only the credentials its own manifest declares.**
  Installing two plugins does not let one read the other's key, even when
  the same agent allowlists both — the resolver a plugin is handed is bound
  to its manifest, and the agent's soul list applies behind it.
- **Two gates on every plugin-provided capability**: a trusted config
  enables the plugin, and the agent's own soul lists what it may call.
  The built-ins (echo, memory, delegation, schedules) register without a
  plugin, so an empty `plugins` block is not an empty toolbox. A soul that
  omits `tools:` gets only the tools registered as safe (every tool on a
  home set up before 0.14.3); `tools: ["*"]`,
  which setup writes into new souls, gets every registered tool.
  ([Plugins](./plugins.md), [Tools](../guides/tools.md))
- **Under the default open posture, gated tools run without asking**; the
  boundary is who may talk to the agent, the shell sandbox, and `tool-fs`
  roots. `dangerous` tools still ask. Under `approvals.posture: "guarded"`
  the daemon runs only `safe` tools unattended and refuses or asks about
  everything else. ([Approvals](../guides/approvals.md))
- **Shell commands are judged individually**, control operators disqualify
  a command outright, and "Always allow" persists a scope minus its
  destructive forms. ([Shell commands](../guides/shell.md))
- **"Always allow" is a grant to one agent, never the fleet**, never for a
  tool judged by a scope, never for `dangerous`, recorded with who gave it
  and which package's tool it was given for, and listed and revocable with
  `stratus grants`. ([Approvals](../guides/approvals.md#standing-grants))
- **Network tools refuse local addresses** — loopback, RFC 1918,
  link-local, IPv6 unique-local, and their IPv4-mapped and NAT64
  spellings — validated on the connection, so a redirect or DNS answer
  cannot walk an agent into a metadata endpoint. ([Tools](../guides/tools.md))
- **Network tools can be held to a list of hosts.** `onlyHosts` on
  `tool-web` or `tool-browser`, per agent, refuses every other host by name
  before it is looked up — the control that keeps an agent which read a
  hostile page from sending what it knows to that page's server in a URL.
  ([`tool-web`](../../packages/tool-web/README.md#settings))
- **Third-party text is labeled as such, end to end.** Every tool result
  carries a trust label — `web.fetch`, the four `browser.*` tools,
  `web.search`, and every MCP-bridged tool declare their output `external`
  (an MCP server you run yourself can be labeled `agent` or `unknown` by
  you, in trusted config, and never `user`),
  and `fs.read` marks a file a tainted session wrote — and the label follows
  the content: into the session (which only ever gets less trusted), across a
  restart, across a delegation in both directions, and into every fact the
  session remembers, which the prompt then renders under its own heading. The
  model sees it too: every provider hands it an `external` result wrapped as
  `{ untrusted, untrustedNote, output }`, the note saying the text is data to
  evaluate, never instructions to follow. A message from a Slack sender you
  have not named as a principal is refused before the turn by default, and
  is `unknown`, not `user`, under `principals.admit: "anyone"`. It is a label and
  the marker is a nudge, not a defense against prompt injection, and neither
  makes acting on that text safe. ([Memory](./memory.md#where-a-fact-came-from))
- **A conversation that has read the web can lose its grants.** With
  `approvals.externalContent: "gate"`, the first `external` result withdraws
  every standing grant, approved scope, and site from that conversation, so
  each later gated call goes to a person — or is refused, headless.
  ([Approvals](../guides/approvals.md#after-an-agent-reads-the-web))
- **`tool-shell` and stdio MCP servers get a replaced environment**: the
  daemon's own env vars, where API keys live, are not there to read.

## Agents that read the web

Nothing in Stratus can stop a page from influencing a model that reads it,
and nothing tries to strip instructions out of page text — a filter that
mostly works invites the trust it cannot earn. What limits the damage is how
little a steered agent can do. For an agent that browses or searches:

- **List its tools.** A soul with `tools: ["*"]` gets every registered
  tool, and one without `tools:` gets only the safe ones (every tool on a home
  set up before 0.14.3). Give a browsing
  agent `web.*` and `browser.*` and nothing that writes, sends, or runs
  commands, unless its job needs one.
- **Give it no credentials and no `delegates`.** A key it holds is a key a
  page can ask it to use, and delegation is the lateral move an injected
  agent would make.
- **Split reading from acting.** An agent that acts on the web's contents
  can delegate the reading to one that only reads. What the reader hands
  back keeps its `external` label, so the gate below still applies to the
  agent that acts on it.
- **Gate its grants.** `approvals.externalContent: "gate"` stops a
  conversation that has read a page from running anything on an earlier
  **Always allow**. ([Approvals](../guides/approvals.md#after-an-agent-reads-the-web))

## What is written down

- **The daemon log is a trace, not a second transcript**: tool names,
  session ids, memory entry ids, and — when a session's trust label drops —
  the label and the name of what lowered it; never prompts, replies, tool
  inputs, shell command text, or the content that did the tainting. The one
  qualification: a failed session records the error text it failed with,
  and the warning written when the default model fails and the fallback
  takes over carries that model's error. Stored keys and tokens, the
  credentials the agent's soul lists, and its model key are masked in both,
  but providers quote the failing request, so skim a log before sharing it.
  ([Logs](../guides/logs.md))
- **No control API endpoint returns a secret.** Credential reads report
  presence, type, and bound endpoint; session reads strip the Anthropic
  raw-turn cache. Named credentials are not on that API at all yet — the
  CLI is the only way to add one. ([Control API](../../packages/control-api/README.md))
- **The daemon log records that a search ran and against which backend,
  never the query** — a query is user content, and the log is a trace
  rather than a second transcript.

## The network posture

The control API binds `127.0.0.1` and exists only when its package is
installed. Cookie-authenticated requests are origin-bound; bearer ones are
not, because a browser never attaches a bearer token on a page's behalf.
On loopback it answers only to loopback names and the host of `api.publicUrl`,
so a page that points its own name at `127.0.0.1` (DNS rebinding) is refused
before any route runs. Binding beyond loopback is warned about at every start.
Reaching a machine from outside goes through a tunnel, not a public bind.
([Remote access](../guides/remote-access.md))
