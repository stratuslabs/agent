# Quickstart

The fastest paths from an installed CLI to something answering. If you ran
[`stratus setup`](./setup.md), `stratus chat` already works: setup made your
first agent. The paths below need no setup at all, or show every setting
spelled out.

No agent is defined in code, so without setup the first step is one. Print a
soul to a file and point the CLI at it; every command below then runs as it:

```bash
stratus agent new --name Stratus --format soul > stratus.md
export STRATUS_SOUL="$PWD/stratus.md"
```

## 1) Run the demo path — no account needed

The `demo` provider needs no account at all:

```bash
stratus run --provider demo "say hello"
```

Or trigger the demo tool:

```bash
stratus run --provider demo --prompt "please use the echo tool"
```

## 2) Open the local dashboard

```bash
stratus dashboard
```

The dashboard is two optional packages, `@stratusagent/control-api` and
`@stratusagent/dashboard`. When they are missing, the command says so and
offers to install them (the control API at the CLI's own version, the
dashboard at its latest release) before it starts anything; without a terminal to ask at, it prints the `npm install -g`
command instead. If an always-on daemon was already running, restart it
after the install so it loads the control API.

The command finds a running daemon (or starts one in the foreground, and
says which it did), mints a single-use sign-in link, and opens your
browser at it. More on how that works — and why the link only works
once — in [Remote access](../guides/remote-access.md).

## 3) Run a real provider path

`stratus setup` is the easy way in, but every setting has an env var and a
flag behind it. Without setup, install the provider's package yourself: the
CLI ships none, and setup is what installs the one you pick
([Installation](./installation.md) lists them). The flagship path is Claude
via the official Anthropic SDK:

```bash
npm install -g @stratusagent/provider-anthropic
export ANTHROPIC_API_KEY=your-key
stratus run --provider anthropic "say hello"
```

The Claude provider defaults to `claude-opus-5-5` and handles multi-turn tool
calling, the agent's persona and memory, and adaptive thinking out of the
box.

Any OpenAI-compatible API works too:

```bash
export STRATUS_PROVIDER=openai
export OPENAI_API_KEY=your-key
export STRATUS_MODEL=gpt-4.1-mini
stratus run "say hello"
```

And so does Codex, on a ChatGPT subscription (`codex login` on the same
machine) or an OpenAI API key (`CODEX_API_KEY`) — `stratus setup` records
which. Codex is a harness with its own loop, not another chat-completions
endpoint; Stratus disables its native shell and web tools and serves the
agent's own tools to it under kernel policy
([`packages/provider-codex/README.md`](../../packages/provider-codex/README.md)
has the details):

```bash
npm install -g @stratusagent/provider-codex
stratus run --provider codex "say hello"
```

Or with a config file `stratus.config.json` (start from
[`stratus.config.json.example`](../../stratus.config.json.example)):

```json
{
  "provider": "anthropic",
  "model": "claude-opus-5-5",
  "apiKeyEnv": "ANTHROPIC_API_KEY",
  "soul": "./examples/souls/blair.md"
}
```

Then:

```bash
export ANTHROPIC_API_KEY=your-key
stratus run --config stratus.config.json "say hello"
```

`--config` is what makes the file trusted. Without it the CLI still finds
`./stratus.config.json` and applies its run settings, but not its `soul` or
`systemPrompt`: a persona in a file that arrived with a `git clone` is a
system prompt somebody else wrote, so an auto-discovered config does not get
to set one. Which other keys a clone cannot set is listed under
[Trusted-config-only settings](../reference/config.md#trusted-config-only-settings);
the reasoning is in [Security](../concepts/security.md#what-a-cloned-repo-cannot-decide).

## What you'll see

A run prints a short event log followed by the final session messages.

A text-only demo prompt looks like this:

```text
Starting Stratus Agent local loop with provider=demo
• session.created <id>
• session.updated running
• provider.response 1 part(s)
• session.updated completed
• session.completed <id>

Messages
[user] say hello
[assistant] Demo provider ready. Prompt received: say hello

No tool call was needed, so this run stays text-only. Mention “tool” or “echo” to trigger the demo tool.
```

A prompt that mentions `tool` or `echo` runs the full multi-turn loop: the
provider requests a tool, the tool executes locally, and the result goes back
to the provider for a final answer:

```text
• provider.response 2 part(s)
• tool.called demo.echo
• tool.completed demo.echo ok=true
• provider.response 1 part(s)
```

```text
[assistant] → tool call demo.echo({"text":"please use the echo tool"})
[tool:demo.echo] { "ok": true, "output": { "uppercase": "PLEASE USE THE ECHO TOOL", ... } }
[assistant] The demo.echo tool finished with: {"received":"please use the echo tool", ...}
```

## Where next

- A persistent conversation: `stratus chat` — the session carries across
  turns and remembered facts accumulate ([Memory](../concepts/memory.md)).
  A block you paste is one message: paste it, then press Enter.
- Run as another named identity: `stratus agent new --name Blair --format soul > blair.md`,
  then `stratus run --soul ./blair.md "hi"` ([Agents](../concepts/agents.md)).
- The whole roster, always on: [`stratus serve`](../guides/always-on.md) and
  [Slack](../guides/slack.md).
- Real capability — files, shell, web, browser: [Tools](../guides/tools.md).
