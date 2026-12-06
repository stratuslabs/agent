# Stratus Agent documentation

Everything user-facing, organized by what you are trying to do. The two
READMEs — [the repo front door](../README.md) and
[the npm page](../packages/cli/README.md) — stay short and link here; this
tree is where the depth lives.

## Find what you need

| I want to… | Read |
| --- | --- |
| Install Stratus | [Installation](./start/installation.md) |
| Run the setup menu, sign in, create my first agent | [Setup](./start/setup.md) |
| Run something *right now*, account or not | [Quickstart](./start/quickstart.md) |
| Talk to my agents in Slack | [Slack](./guides/slack.md) |
| Let people call an agent on the phone | [Phone calls](./guides/phone.md) |
| Give agents files, a shell, the web, a browser | [Tools](./guides/tools.md) |
| Let an agent search the web, or write a search backend | [Tools](./guides/tools.md#searching-the-web) · [`search`](../packages/search/README.md) |
| Control which shell commands run unattended | [Shell commands](./guides/shell.md) |
| Control which sites an agent may click on unattended | [Browser actions](./guides/browser.md) |
| Teach an agent a procedure | [Skills](./guides/skills.md) |
| Set up an agent from a folder or a repo | [Templates](./guides/templates.md) |
| Write a skill that works on every agent, or check one against the spec | [Skill format](./reference/skill-format.md) |
| Decide what runs unattended and approve the rest from Slack | [Approvals](./guides/approvals.md) |
| See what an agent may do unattended, and take a grant back | [Approvals](./guides/approvals.md#standing-grants) |
| Let agents act on their own schedule | [Schedules](./guides/schedules.md) |
| Take signed webhooks from GitHub or another service | [Events](./guides/events.md) |
| Keep the daemon running after I close the terminal | [Always on](./guides/always-on.md) |
| Run it on a server — Docker or a system unit, backups, upgrades, hardening | [Deployment](./guides/deployment.md) |
| See what the daemon did overnight | [Logs](./guides/logs.md) |
| Upgrade without losing anything | [Updating](./guides/updating.md) |
| Figure out why a run used the wrong provider | [Troubleshooting](./guides/troubleshooting.md) |
| Mount an MCP server's tools | [MCP](./guides/mcp.md) |
| Run agents on a provider, channel, memory store, or executor a plugin supplies — or write one | [Extending](./guides/extending.md) |
| Use the web dashboard, or reach a daemon from another machine | [Remote access](./guides/remote-access.md) |
| Look up a command or flag | [CLI reference](./reference/cli.md) |
| Look up a config key, or understand precedence | [Configuration](./reference/config.md) |
| Know what is in `~/.stratus`, and what belongs to one agent | [State layout](./reference/state-layout.md) |
| Understand souls, ids, and agent identity | [Agents](./concepts/agents.md) |
| Understand what an agent remembers | [Memory](./concepts/memory.md) |
| See where an agent's facts came from, and vouch for the ones that are yours | [Memory](./concepts/memory.md#where-a-fact-came-from) |
| Keep a fact in front of an agent every turn, or move its memory to another machine | [Memory](./concepts/memory.md#pinned-facts) |
| Understand what installing a plugin does (and does not do) | [Plugins](./concepts/plugins.md) |
| See the security posture in one place | [Security](./concepts/security.md) |
| Know what doesn't work yet, or works with a catch | [Known limitations](./concepts/limitations.md) |
| Drive a daemon over HTTP/WebSocket | [Control API reference](../packages/control-api/README.md) |
| Understand the design and why it was built that way | [Architecture](./architecture/stratus-v2.md) |

## How this tree is organized

- **`start/`** — the path from nothing to a working agent.
- **`guides/`** — one task each: doing a thing with a running install.
- **`reference/`** — lookup tables: every command, flag, and config key.
- **`concepts/`** — the ideas underneath: agents, memory, plugins, and
  security, plus the known limitations.
- **`architecture/`** — design documents; [`plugins.md`](./architecture/plugins.md)
  is the contract the ecosystem builds against.

Package READMEs stay canonical for their own surface:
[`channel-slack`](../packages/channel-slack/README.md) for the Slack app
setup, [`control-api`](../packages/control-api/README.md) for the HTTP + WS
contract, [`plugin-mcp`](../packages/plugin-mcp/README.md), the
[`tool-*`](../packages/tool-fs/README.md) packages,
[`provider-openai`](https://github.com/stratuslabs/plugins/tree/main/provider-openai) and
[`memory-sqlite`](https://github.com/stratuslabs/plugins/tree/main/memory-sqlite) (both in `stratuslabs/plugins`) for their own settings,
and [`search`](../packages/search/README.md) for the `web.search` contract
every search backend implements.
