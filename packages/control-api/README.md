# @stratusagent/control-api

One authenticated HTTP + WebSocket surface over a running `stratusd`. It is
the only doorway any surface uses: the web dashboard consumes it, the macOS
app consumes it, and a hosted deployment is largely built on it.

Optional on purpose. `stratusd` runs without it, and installing it is how you
say you want a port open — which is also what lets it carry a real WebSocket
dependency without weighting the always-on core.

```bash
npm install -g @stratusagent/control-api
stratus serve                       # binds http://127.0.0.1:4123
```

The **web UI is a separate package** (`@stratusagent/dashboard`, which
releases from [`stratuslabs/plugins`](https://github.com/stratuslabs/plugins/tree/main/dashboard)).
This one serves `/api/v1` and nothing else, because its other two
consumers — the macOS app and a headless VM — want the API and not a web
page. When the dashboard is installed where this package resolves it, the
API loads it by name and serves it at `/`: the contract is a
`createDashboardAssets()` export returning `{ serve(pathname, response) }`,
which answers `true` when it wrote a response.

## Authentication

Two credentials, one check. Every endpoint requires one of them, except
three: two that carry a single-use token of their own in their address (the
one-time sign-in exchange below, and a [credential link](#credential-links)),
and `GET /livez`, which needs nothing and answers only `{ "ok": true }`, for
a platform's liveness check.

**Bearer token** — generated into `~/.stratus/gateway-token` (0600) the first
time the API binds. Programmatic clients read the file and send it:

```bash
curl -H "Authorization: Bearer $(cat ~/.stratus/gateway-token)" \
  http://127.0.0.1:4123/api/v1/agents
```

The file is claimed by linking an already-written file into place, so two
daemons starting together on one home agree on a token instead of the loser
authenticating against a value no client can read, and a process killed
mid-write leaves no half-created file. A token file that *is* empty is
refused with a message naming it rather than repaired: repair means replacing
a file another daemon may have just claimed, and there is no conditional
replace to do it safely. Delete it and start again.

**Session cookie** — a browser can do neither half of that: page JavaScript
cannot read the token file, and a WebSocket upgrade cannot carry an
`Authorization` header. So `stratus dashboard` mints a **one-time token** and
opens the browser at it:

```
POST /api/v1/auth/ott          → { ott, url }          (bearer only)
GET  /api/v1/auth/session?ott= → 302 /, Set-Cookie      (single use, 60s)
```

`POST /auth/ott` answers with `{ ott, url, path }`. `path` is the exchange
link with no origin on it, and a client holding the address it just reached
should prefer joining that to its own base: `url` is built from the request's
`Host` (and `x-forwarded-proto`, read for nothing else), which is right for a
LAN address or a tunnel but is still the daemon's best guess rather than the
caller's own knowledge.

The cookie is `HttpOnly`, `SameSite=Strict`, and rides along on the WebSocket
upgrade, so `/api/v1/events` authenticates the same way. It carries no
`Secure` flag: the gateway serves plain HTTP on loopback, and a `Secure`
cookie would simply never be sent back — the flag would read as hardening
while breaking every request. TLS is a tunnel's job.

Sessions live in memory and are never written to disk. An announced restart
(`stratus restart`, `POST /restart`) hands them from the stopping process to
the one replacing it, so the browser stays signed in; a crash or a plain
stop-and-start signs it out, and so does rotating the token (a handed session
is adopted only under the token it was minted with). Run `stratus dashboard`
again for a new link.

**Origin binding.** `SameSite` matching ignores ports, so a page served from
another port on the same host counts as the same site and its requests carry
the cookie automatically — and WebSockets get no CORS protection at all. So
every WS upgrade and every state-changing request *made with a cookie* is
checked against this gateway's exact origin, port included. Bearer requests
are exempt: nothing attaches that header on a page's behalf, so there is no
ambient authority to forge.

"Exact origin" means the address the browser actually reached the daemon on,
which is routinely not the one it bound to — a wildcard bind is reached over
a LAN or Tailscale address, and a tunnel terminates TLS in front of a
loopback one. So an origin equal to the request's own `Host` is accepted,
under `http` or `https`. That is a same-origin check rather than a
concession: a browser sets `Host` from the address it connected to, never
from the page making the request, and cannot be made to send another one —
`Host` is a forbidden header name for `fetch`, `XMLHttpRequest`, forms, and
WebSockets alike. A page on another port, or another host, still fails.

**Host names.** Bound to loopback (the default), the API answers only to
`localhost`, `127.0.0.1`, `[::1]`, the address it bound, the name `api.host`
gave it, and the host of `api.publicUrl`. Whether it is on loopback is read
from the address `listen` actually bound, not from how `api.host` is spelled,
so a name that resolves to loopback (`localhost.`, or an `/etc/hosts` alias
such as `ip6-localhost`) is checked like `127.0.0.1`. Any other `Host`, on any route and on the WebSocket upgrade,
gets `403 host_not_allowed` before anything else is read. That is the DNS
rebinding defense: a page on `evil.example` that re-resolves its name to
`127.0.0.1` reaches this port as its own origin, sending `Host: evil.example`.
It carries no cookie (the cookie belongs to the name it was set on) and no
token, so every authenticated route refuses it anyway; the name check is what
holds for the routes that authenticate themselves, and for any added later.
A tunnel passes its public name as `Host` too (Tailscale Serve, Cloudflare
Tunnel and ngrok all do by default), so **a tunnel to a loopback daemon needs
`api.publicUrl` set to the tunnel's address**. A wildcard or LAN bind checks
no names, since it is reached on addresses it cannot list; `stratus serve`
warns at every start that it is bound beyond this machine, and `stratus
doctor` shows it as a note under Daemon.

A request whose target isn't a valid URL path, such as `//%`, gets `400
invalid_url` right after the host check, and a WebSocket upgrade for one is
refused with `400 Bad Request`.

Localhost binding is the posture. Remote access is the operator's tunnel
decision — Tailscale is the pattern we recommend for reaching a machine at
home. There are no user accounts; that belongs to a hosted deployment.

## Endpoints

Everything is under `/api/v1`. A path prefix rather than a header, because
the macOS app pins against it and a version you can see in a curl, a proxy
log, and an address bar is one that gets noticed when it changes.

| Method | Path | What |
| --- | --- | --- |
| GET | `/livez` | **No token.** `200 { ok: true }` while the API answers, and nothing else: for a platform's own check (a Fly machine check, a Kubernetes probe) that cannot send the bearer token. Reveals no version, roster, or state |
| GET | `/health` | Uptime, roster, session counts, pending approvals, intake (`{ paused, message?, since?, unreadable? }`), resolved runtimes, `startup` (`{ warnings, configs?: [{ path, sha256 \| null }] }`) when the host reports it, and `events` (the `GET /events/sources` summary) when an event source is configured |
| GET | `/agents` | The roster as data — soul metadata, avatar palette, resolved provider/model, memory counts, activity |
| POST | `/agents` | Create an agent: writes a soul file and reloads the roster. A `name` is written without the spaces around it, and one of only spaces counts as none, so a name is generated. A `name` or `model` holding a line break answers `400 invalid_body`, since a soul keeps each value on one line |
| GET | `/agents/:id` | One agent in full: complete instructions, the raw soul markdown, its pins, and its `language` and `effort` when the soul sets them |
| PUT | `/agents/:id` | Edit a soul, by field (`name`, `instructions`, `tools`, `skills`, `credentials`, `provider`, `model`, `listens` — one of `mentions`, `thread`, `judge`, an empty string clearing it; anything else answers `400 invalid_listens` — `language` — a language tag, an empty string clearing it back to the config's or the default; anything else answers `400 invalid_language`; a field edit that omits it keeps the soul's; a field edit keeps the soul's `effort` and its `front:` block, which only a raw edit changes; a field value holding a line break answers `400 invalid_body`, since a soul keeps each value on one line; a `name` is written without the spaces around it, and a blank one answers `400 invalid_body`) or as raw markdown |
| DELETE | `/agents/:id` | Delete an agent, keeping what can be kept → `{ agentId, soulMovedTo, schedulesCancelled: [id…], grantsRevoked }`. The soul moves to `~/.stratus/removed-agents/<id>-<time>.md` (a soul in the agents folder moves out of it and its link goes; a soul linked from elsewhere loses only the link), the roster and channels reload so it stops answering, its schedules are cancelled and its standing grants revoked. Its conversations, memory, workspace and stored tokens stay. `grantsNote` instead of `grantsRevoked` when its grant file can't be read. `404 agent_not_found`; `409 agent_not_removable` for the default soul the config names, or a soul outside the agents directory; `409 agent_busy` while a conversation of its is running or waiting on an approval. See [Deleting an agent](../../docs/concepts/agents.md#deleting-an-agent) |
| GET | `/grants` | Whose grants exist: `{ agents: [id…] }`, every agent id with a grant file under `~/.stratus/agents` (the current `<id>/whitelist.json` or the older `<id>.whitelist.json`), sorted, whether or not the agent is still on the roster. Ids only; `GET /agents/:id/grants` lists each one's. A linked file or directory is not counted, as a grant read never follows one. `501 grant_owners_unavailable` from a grant store that cannot list them, `501 grants_unavailable` from a daemon with no grant store |
| GET | `/agents/:id/grants` | What this agent may do unattended beyond the built-in safe list — its command scopes, commands granted by name (`commands`: `{ command, grantedAt, grantedBy? }`), origins, and standing tool grants, from `~/.stratus/agents/<id>/whitelist.json`. A tool grant the engine would not honor carries `stale` saying why (the tool is now contributed by another package, or nothing loads it). The id is validated but not looked up: a grant can outlive its agent, and this is how it is found. `501 grants_unavailable` from a daemon started without a grant store |
| POST | `/agents/:id/grants/revoke` | Take one back: exactly one of `{ tool }`, `{ scope }` (the listed `description`, such as `git push`, or a command granted by name, such as `grep`), `{ origin }`, or `{ destination }` (every tool granted on that conversation) → `{ revoked: true }`. Through the daemon's own store, so the next call is judged without it — no restart. `404 grant_not_found` when nothing matched; `400 invalid_grant` for none or several; `409 grants_unreadable` when the agent's whitelist file exists but will not parse, since nothing is written over a grant list nobody can read |
| GET | `/agents/:id/memory/passes` | The agent's memory passes, newest first, from `~/.stratus/agents/<id>/memory-passes.jsonl`: `passId`, `kind`, `mode`, `model`, `claimedAt`, `sessionId` and `slice` (with `cut` when a message was cut to fit), `status` (`done`, `nothing-new`, `skipped`, `failed`, `interrupted`, or `open` while a pass runs or until the next start settles one a crash cut off), `reason`, `saved`, `superseded`, `endedAt`. Only passes that claimed a slice are recorded. Never any content. The id is validated but not looked up, like grants. What `stratus memory passes` shows |
| GET | `/agents/:id/memory/passes/:passId` | One pass as `pass`, plus `entries`: what it wrote, from the store this daemon writes to, forgotten ones included (in shadow mode, what it would have written). `404 memory_pass_not_found` when the ledger has no such pass. What `stratus memory list --pass` shows |
| POST | `/roster/reload` | Re-read the agents directory and the configured default soul, then reload every channel that can. Answers `{ agents, channels }`, where each channel entry is `{ name, outcome }`: `reloaded`, `failed` (with `reason`), or `still-reloading` after 30 s |
| POST | `/skills/reload` | Re-read `~/.stratus/skills` and serve it, no restart — the `skills` half of `/catalog/tools` as the response. A skill that will not load answers `422 skills_reload_refused` naming the file, and the previous set keeps serving |
| GET | `/intake` | Whether the daemon is taking new work: `{ paused: false }`, or `{ paused: true, message?, since, unreadable }`. `unreadable` is true only for the pause the daemon started in because `intake.json` could not be read, and false once a pause or resume has replaced it |
| PUT | `/intake` | Pause or resume: `{ paused: true, message? }` or `{ paused: false }`. While paused, turns already running or queued finish; a new message from any channel is answered with `message` (or a default sentence) and runs no turn; `POST /sessions/:id/messages` answers `503 intake_paused`; due recurring schedules are skipped to their next slot and one-time ones wait. Channels stay connected and the daemon stays up. The pause is written to `~/.stratus/intake.json` and survives a restart until resumed. `message` is at most 500 characters. `400 invalid_body` otherwise |
| POST | `/promote` | End a held start (`stratus serve --held`): connect the remaining channels, start the scheduler, run the recovery sweeps → `200 { held: false }`. A no-op on a daemon that is not held. `409 not_promotable` when a required channel fails to start, and the daemon stays held. `/health` says `"held": true` until then |
| POST | `/restart` | Announce a restart: `{ reason?, drainTimeoutMs? }` → `202 { restarting, reason?, drainTimeoutMs, inflight }`. New turns are refused from here, in-flight ones get the window, and the daemon comes back. `501 restart_unsupported` from a host that cannot bring it back; `409 not_restartable` while the daemon is still starting or already stopping, or when its host refuses before anything is announced — `stratus serve` does while the trusted config will not load, since the replacement would refuse to start on it |
| GET | `/sessions?agent=&limit=&q=` | Durable sessions, newest first. `limit` bounds the result — the table grows for the life of an install. Each row carries `title` when the conversation has one: the first line of the first message said to the agent (an overheard one only when nothing was said to it), whitespace collapsed, at most 120 characters. `q` keeps the rows whose title contains it, ignoring case in any script (`über` finds `Über`), with `agent` or across every agent; it is a title search, not a search of the transcript, and at most 200 characters (`400 invalid_query`). The first search on a home from before titles fills in each old conversation's title once. A row whose latest message ran out of steps and wrapped up carries `stoppedEarly: { reason, continuations, at }` (`reason` is `turn-limit` or `repeated-failure`); its `status` is still `completed` |
| GET | `/sessions/:id` | One session, provider replay state stripped — including `usage`, the token records of every provider call it has made |
| POST | `/sessions/:id/messages` | Dispatch a message; returns `202 { sessionId, turnId }`. A `schedule:`-prefixed id answers `400 session_id_reserved` — those belong to scheduled firings. An optional `metadata` object is attached to a new session as given, except the keys the daemon writes for itself (`pendingApproval`, `fallbackActive`, `delegatedBy`, `rootSessionId`, `delegationDepth`, `scheduled`, `scheduleId`, `sessionTrust`, `sessionTaintedBy`, `rolledOverFrom`, `rolledOverTo`, `executor`, `contextFloor`, `subAgent`), which answer `400 metadata_reserved`. `senderTrust` may be set to `unknown` to say the message is from someone the operator has not vouched for; it is read for the turn and never stored. Omitted, the sender is the operator; present with any value but a trust label, the sender reads `unknown` — a misspelled authorization is not one. An existing session whose agent has since left the roster answers `404 agent_not_found` |
| POST | `/sessions/:id/stop` | Stop the turn running on a session, the way "stop" does in Slack: every turn running there is aborted and fails with a reason naming who stopped it (`Stopped from the dashboard.` for a browser session, `Stopped through the control API.` for a bearer token), its session saved, and the background tasks the conversation started are stopped too → `200 { sessionId, stopped, tasks, reason }`: the counts of turns and tasks now stopping, and the reason the stopped turns fail with, which their `session.failed` carries. A message sent through this API that is still queued or not yet started is stopped too, so it never runs; one another caller queued (a Slack thread) is left to that caller. Nothing running or waiting answers `stopped: 0`, not an error. `404 session_not_found` for an unknown id |
| POST | `/sessions/:id/rollover` | Start the conversation over under the same id: the transcript so far is saved as a new session (`<id>:rolledover:<time>-<suffix>`) and the live row is emptied, keeping only the routing metadata a channel needs → `200 { sessionId, archivedAs }`. The remedy for a session from before trust labels existed, which reads `unknown` for as long as it lasts. `409 session_busy` while a turn is running or parked, `409 session_archived` for an archive, `404` for an unknown id |
| GET | `/approvals` | Calls parked on a human right now. A background task's call carries `taskId` |
| POST | `/approvals` | Resolve one: `{ requestId, answer, actor?, shownInFull? }`, where `answer` is `once`, `always`, or `deny` — see [below](#always-means-one-thing-and-the-request-says-which) |
| GET | `/schedules` | Every schedule the fleet has set — cadence, prompt, pre-authorized destination, next firing, last firing. A schedule its agent slowed with `schedule.extend` also carries `approvedCadence`, the cadence a person approved. An event trigger has no next firing and carries `event` (`source`, `filter`, and `quietHours` / `maxPerHour` when set); its last firing is when its newest batch went out. The audit list: each row with a destination is a standing permission to speak |
| DELETE | `/schedules/:id` | Cancel a schedule. Also revokes the destination grant riding on the row — a still-running firing's next send is gated normally. 404 when no such schedule exists |
| GET | `/tasks` | Background tasks (`tasks` in the config): every one running or whose outcome isn't in its conversation yet, newest first, then the 20 most recently finished. Each carries `id`, `agentId` (who started it), `workerAgentId`, `originSessionId`, `workerSessionId`, `status` (`running`, `waiting_approval`, `completed`, `failed`, `cancelled`, `interrupted`, read live from the worker session), `delivery` (`pending`, `delivered`, `dropped`), `stoppedBy` once someone asked for a stop, `steps`, `createdAt`, `updatedAt`, `endedAt`. Never a prompt or a result. `?agent=<id>` for the tasks one agent started. Listed whether or not tasks are on |
| POST | `/tasks/:id/cancel` | Stop a task: the stop is written on the task before anything is aborted, and its conversation gets a notice that it was cancelled, naming who stopped it: `cli` for a bearer token, `dashboard` for a browser session. `{ task, stopped: true }`, with `already: true` and `stoppedBy` when an earlier cancel had stopped it; `{ task, stopped: false, status }` when it had already ended, and nothing is written. 404 `task_not_found` when no such task exists |
| GET | `/events/sources` | Per event source, configured or fed by a plugin (whose package is `plugin`): `lastDelivery`, `lastRefusal` (the newest of a refused delivery and a request refused before it left a row), `deliveries` and `firings` by status since `since` (24 hours ago; waiting firings always count), and `refusedBeforeRow` (`badSignature`, `tooLarge`, `rateLimited`, `notReady`) since the daemon started, plus `unknownSource`. `sources` is `{}` when none is configured and no plugin feeds one. What `stratus events` shows |
| GET | `/events/deliveries` | Delivery rows, newest first: `seq`, `source`, `eventId`, `type`, `subject`, `status`, `reason`, `receivedAt`. Never a body. `?source=`, `?limit=` (1 to 1000, default 100) |
| GET | `/catalog/models` | Models the stored sign-ins can actually reach, listed live, as `{ provider, id }`. When the install is signed in with ChatGPT (`~/.stratus/chatgpt-sign-in.json`, plan usage allowed), the account's own models come first as provider `chatgpt`; a list OpenAI refuses or doesn't answer leaves them out |
| GET | `/catalog/tools` | Every registered tool with the risk a call will face, every skill a soul's `skills:` can name, the plugins that contributed them (with the providers, channels, memory stores, and executors each registered), and `providers` — every name a soul's `provider:` can select on this daemon, built-ins and plugin-registered alike |
| GET | `/credentials` | Which sign-ins exist — presence and endpoint, never a value — `channels`: which agents have transport secrets stored on each channel kind, ids only, and `named`: `{ shared: [name…], agents: { id: [name…] } }`, names only |
| POST | `/credentials/verify` | Live-check a key before storing it: `{ provider, key, type?, baseUrl? }` |
| PUT | `/credentials/:provider` | Store an `api_key`, or an `oauth_token` for Anthropic (a Claude setup token) or Codex (a marker that the machine's `codex login` sign-in serves runs — the value is never read). A codex key refuses a `baseUrl`: the harness owns its endpoints, so a bound key could never be honored there |
| DELETE | `/credentials/:provider` | Remove the shared sign-in for `anthropic`, `openai` or `codex` → `{ provider, stored: false }`. The next turn runs without it; a turn already running finishes on the old one. An agent's own sign-in (`stratus signin`), channel tokens and named credentials are untouched, and a key the daemon's environment supplies (`ANTHROPIC_API_KEY` and the like) keeps working, since it was never in the file. `404 credential_not_found` when none is stored, `400 unknown_provider` for any other name |
| PUT | `/credentials/channels/:channel` | Store one agent's transport secrets for a channel kind, under `channels.<kind>.<agentId>`. `slack` takes `{ agentId, appToken, botToken }`; any other kind — one a [channel plugin](../../docs/guides/extending.md#channels) declares — takes `{ agentId, secrets: { name: value, … } }`, the names its README documents. A kind that is not a contribution name answers `400 unknown_channel`; an agent not on the roster `404 agent_not_found`. Saving one kind never disturbs another's. The save then reloads the roster and the channels, and answers `reloaded: true` when that kind's channel picked the secrets up (Slack does), or `reloaded: false`, with a `reason` sentence when it tried and failed, when they wait for the next start |

| POST | `/credentials/named` | Add a named credential — the `search.apiKey` kind an agent resolves through its soul's `credentials:` list: `{ name, value, agentId? }`, the fleet's shared entry without `agentId`, that agent's own with it. **Add-only**: a name already stored answers `409 credential_exists`, and so does an agent's own over a shared one of that name, since the agent's entry is read first, and so does a name the daemon's environment already supplies, since a stored one would replace it. A name outside the credential-name rule answers `400 invalid_credential_name`; an `agentId` not on the roster `404 agent_not_found` |
| GET | `/credential-links/:token` | The form behind a credential link, as an HTML page. No bearer or cookie: the token is the credential. Showing it spends nothing. `404` once the link is spent or expired |
| POST | `/credential-links/:token` | Answer it: an `application/x-www-form-urlencoded` body with `value`, answered as an HTML page. `200` added, `400` a refusal a corrected value can clear (the form again, reason beside the field), `409` a final one (the link is spent), `404` spent or expired |
| GET/PUT | `/config` | Settings, whitelisted to keys this API owns |

**Named credentials can be added here, never replaced or removed.** This API
is reachable from away from the machine, and replacing a shared key would
move every agent that uses it onto whatever account the new value belongs
to. Replacing and removing stay with `stratus credential set` and
`stratus credential remove`, which the `409` names. Storing one grants no
agent anything: a soul still has to list the name under `credentials:`.

`POST /credentials/verify` reports `ok`, `rejected`, or `unreachable`, and
only an explicit 401/403 is `rejected` — a compatible endpoint with no models
route says nothing about the key. Pass `type` with it: a `oauth_token` cannot
call a models endpoint at all — a Claude subscription token, or a codex
ChatGPT sign-in that has no key to check — so it answers `unreachable`
rather than condemning a credential that works perfectly well once saved. A
codex `api_key` is an OpenAI platform key and is checked against the
platform's models endpoint. Provider names on these routes are `anthropic`,
`openai`, and `codex`.

`PUT /config` writes the `principals` block along with the other settings —
who counts as the operator on each channel is a trusted-config setting, and
the only file this endpoint writes is a trusted one — so the GET-modify-PUT
round trip keeps it. The same goes for `vision`, the boolean that tells a
text-only OpenAI-compatible model to take images as a note: `GET` returns
it, so `PUT` takes it back, and for `language`, the fleet's writing
language, which the loader refuses with a `400` unless it is a language tag. `PUT /config` does not write the `plugins` block, nor the `executor` and
`memoryStore` selections. `GET` returns them, and a `PUT` carrying them back
is accepted (the round trip has to work) but the values are ignored and the
file's existing ones are preserved rather than deleted by the replace.
Enabling a plugin runs somebody else's code inside the daemon — that is the
boundary the whole trust model rests on — and choosing which of that code
an agent's commands run in, or where its memories are written, is the same
boundary one step on; all three stay a deliberate edit to a file rather
than a settings save. Every other setting in the file this endpoint does not
write is kept the same way — the turn and cost limits (`maxTurns`,
`turnMinutes`, `autoContinue`, `concurrentScheduledTurns` and their
per-agent forms), `maxTokens`, `promptCache`, `tasks`, `slack` and `events`:
a `PUT` sending one back is accepted, the value sent is ignored, and the
file's is kept. A key the file does not have and this endpoint does not
write answers `400 unknown_config_key`.

### Reload and restart

Three things change under a running daemon without a restart, and the API
is how each takes effect: a soul (re-read before every turn; a file added
or deleted needs `POST /roster/reload`), a skill (`POST /skills/reload`),
and an MCP server's tools (discovered on reconnect). A skills reload is a
whole-catalog swap: it rebuilds what a restart would produce — operator
skills first, then each loaded plugin's, in load order, so an operator's
bare id still outranks a plugin's alias and a contested bare id stays
contested — and a file that will not load refuses the whole reload with
`422` rather than serving half a catalog. Loaded is not enabled: a reloaded
skill reaches only the agents whose souls list it.

A plugin is code, and code gets a restart — `POST /restart`, which answers
`202` at once and then refuses new turns (a `POST /sessions/:id/messages`
during the drain fails with "stratusd is restarting and will accept new work
once it is back up"), lets in-flight turns finish for `drainTimeoutMs`
(default 30 000), aborts what is still running at the end of it (a turn
sent with an idempotency key is left for the new process to continue once,
and its request fails with "stratusd is restarting; this turn was cut short
and continues once it is back up"; any other session is saved as failed
with `Run aborted: stratusd is restarting`), stops, and
comes back — this API's connections and event streams included, so a client
reconnects, and a dashboard session still authenticates: the stopping daemon
hands its live sessions to the replacement in memory, over the channel
between the two processes, and never writes them down (a crash or a plain
stop still signs the browser out). `~/.stratus/gateway.json` is rewritten by
the new process. What
needs a restart and what does not is tabled in
[Always on](../../docs/guides/always-on.md#what-needs-a-restart-and-what-does-not).

`PUT /config` **replaces** the file rather than merging into it — `GET` hands
you the whole document and `PUT` takes the whole document back, so a partial
body silently drops the settings it omits that this endpoint writes (the
ones it does not write are kept, above). Every accepted key is type-checked
first: the config loader ignores values of the wrong shape, so writing one
would leave the file, the response, and the running daemon disagreeing about
what was just saved.

It edits the config the *operator* chose — the file named by `--config` or
`STRATUS_CONFIG`, or the global `~/.stratus/config.json`. Never an
auto-discovered project-local `stratus.config.json`: that file ships in a
repository, and writing settings into somebody's checkout because the daemon
started there would surprise everyone (its `api` and `approvals` blocks are
ignored for the same reason).
| WS | `/events` | The live event stream |

### `GET /catalog/tools` answers three questions, not one

```jsonc
{
  "tools": [
    { "name": "demo.echo", "risk": "safe" },
    { "name": "skill.read", "risk": "safe" },
    { "name": "fs.read", "risk": "safe", "package": "@stratusagent/tool-fs", "trusted": true },
    { "name": "notes.read", "risk": "gated", "package": "stratus-plugin-notes", "trusted": false }
  ],
  "skills": [
    { "id": "stratus", "name": "stratus", "builtin": true,
      "description": "Use whenever someone asks how Stratus itself works or how to set something up in it, …",
      "path": "…/@stratusagent/agents/skills/stratus/SKILL.md" },
    { "id": "code-review", "name": "code-review",
      "description": "Use when reviewing a diff or a pull request.",
      "path": "/home/me/.stratus/skills/code-review/SKILL.md" },
    { "id": "stratus-plugin-github:pr-review", "name": "pr-review", "alias": "pr-review",
      "description": "Use for GitHub pull requests.",
      "package": "stratus-plugin-github", "path": "…/skills/pr-review/SKILL.md" }
  ],
  "plugins": [
    { "package": "@stratusagent/tool-fs", "name": "@stratusagent/tool-fs", "trusted": true,
      "tools": [{ "name": "fs.read", "risk": "safe", "package": "@stratusagent/tool-fs", "trusted": true }],
      "skills": [] },
    { "package": "stratus-plugin-typo", "error": "Cannot find package 'stratus-plugin-typo'" }
  ]
}
```

All three halves, because any alone misleads. The **tools** say what an agent
can be granted and at what risk; the **skills** say which procedures a soul's
`skills:` can name (and which one, marked `builtin`, every agent has
without naming it); the **plugins** say what this daemon was *asked* to load —
including one that failed, which is invisible in the other two and is usually
why somebody opened the screen.

A tool with no `package` is the kernel's, which is the honest answer for it
rather than an omission. `risk` is read from the live registry, so it is the
risk a call will actually face: a third-party package cannot declare its own
tool `safe`, and this reports the floored value rather than the manifest's
claim. A tool bridged from an MCP server shows the same way — `package:
"@stratusagent/plugin-mcp"`, and the `mcp.<server>.` prefix names whose
server it is — including one discovered after startup, on a reconnect: the
list is derived per read from the plugins' live records, never a load-time
snapshot.

A skill's `id` is the canonical form an allowlist names — bare for one the
operator installed under `~/.stratus/skills/`, qualified
`<package>:<skill>` for a plugin's. `alias` is the bare id a plugin's skill
also answers to, present only while no other package or operator skill claims
it. Skills are **descriptors only** — id, name, description, provenance;
bodies never leave the daemon except through `skill.read`, on the agent's own
turn and under the soul's allowlist.

Nothing here says which *agent* may call what — that is the soul's allowlist,
and it is per identity. `GET /agents/:id` carries it.

### `runsOn` is absent when the daemon cannot say

Each agent in `GET /agents` and `GET /health` carries `runsOn` — the provider
and model a turn as that agent would actually resolve to, normalized through
the same soul-pin rules dispatch applies.

It is **omitted** rather than defaulted when the agent's soul file cannot be
read. The gateway keeps dispatching from a cached soul when its file is
deleted or momentarily unparseable, and that soul may pin a provider, so the
daemon is still billing somewhere it can no longer name. A default of `demo`
there would be a false statement about money, made exactly when someone is
looking to find out what is running.

### `front` runs on the agent's own model

An agent whose soul has a `front:` block carries it in `GET /agents` as
`front: { model?, tools?, effort? }`: `tools` and `effort` as the soul writes
them, and `model`, the
one its conversation turns run on, which is always the agent's own, the same
as `runsOn.model` and absent when that is (see
[Front](../../docs/concepts/agents.md#front)). A `model` or `provider` an
older soul still names in the block is ignored, and never shown here. Absent
for a soul with no block. It is set by editing the soul.

### The listing summarizes; the single read does not

`GET /agents` carries `persona`: the agent's first instruction line, trimmed
to fit a table row. `GET /agents/:id` carries `agent.instructions` in full,
plus `soul` — the file's own bytes, which is what `PUT /agents/:id` accepts
back as its `soul` field.

The distinction matters to anything that edits. An editor seeded from the
roster's `persona` and saved would write that snippet back as the whole
persona, permanently truncating the agent to a fragment of its first sentence
the first time someone changed its name. Read the agent before editing it.

### Activity, for a roster that shows who is busy

Each entry in `GET /agents` carries `activeSessions` (turns running or parked
on a human right now) and, once the agent has done anything, `lastActiveAt`.

Both, because neither is sufficient. A timestamp alone reads a turn parked on
an approval as idle — the save that recorded the park is the last thing that
touched the row, and a turn waiting twenty minutes on a person is exactly when
you want the agent lit. A count alone loses an agent that finished a moment
ago.

What counts as "recently active" is the client's decision, so this reports a
timestamp and a count and never a verdict. A daemon that baked a window in
would need upgrading to change it.

### The client mints the session id

There is no `POST /sessions`. A conversation begins the first time
`POST /sessions/:id/messages` is called with an id the store does not have,
and that call must carry `agentId` — there is no stored agent to recover one
from, so it answers `400 agent_required` without it. Every later message to
the same id resumes that conversation; passing an `agentId` that disagrees
with the stored one answers `409 session_agent_mismatch`, because sessions
never cross agent identities. The stored agent is held to the roster on
every message too: a session whose agent's soul has since been removed
answers `404 agent_not_found`, naming the agent, rather than accepting a
turn that can only fail on the event stream.

Mint the id the way the dashboard does — a UUID the client generates — and
keep it for the life of the conversation. The daemon does not hand one out,
so a client that waits for the server to name a session waits forever.

The consequence to design around: an id the daemon has never seen is a *new
conversation*, not a 404. A mistyped id gets `202` and a durable conversation
under that name, because there is nothing to distinguish it from a client
opening its second chat. Unlike `agentId`, which is checked against the roster
and answers `404 agent_not_found` on a typo, a session id names something that
does not exist yet.

What *is* checked, on a new id only, is that it could be an address at all:
`400 invalid_session_id` for an empty id, one that is not its own trimmed
self, a leading dot, a path separator or control character, and the strings
JavaScript prints when an id was never computed — `undefined`, `null`, `NaN`,
`[object Object]`. The dashboard shipped the first of those, posting to
`/sessions/undefined/messages` and creating a durable conversation literally
named `undefined`.

Length is bounded too, at 200 characters **on top of the agent id the session
id contains**. Budgeted that way rather than flat because every convention
above embeds the agent id and agent ids have no length bound of their own — a
flat cap would cap them through the back door, leaving a long-id agent on the
roster and unable to hold a conversation. Two things keep the allowance from
becoming a loophole: it is measured against an `agentId` already checked
against the roster, and it applies only to an id that actually contains that
agent id. A bare UUID, or any id that does not embed it, is held to the flat
200 whichever agent the request names.

Shape beyond that is deliberately not enforced: the ids in circulation are
colon-joined addresses (`web:<agentId>:<uuid>`,
`<channel>:<agentId>:<team>:<conversation>:<thread>`, a bare UUID), and no
pattern admitting all of them would have excluded `undefined` anyway. **An id
already in the store is never re-judged** — it addresses a real conversation
whatever shape it is, and a rule written afterwards does not get to lock its
owner out of their own history.

### Usage is a set of records, never a total

`GET /sessions/:id` carries `usage`: one record per provider call, in the
order the calls completed.

```jsonc
{
  "usage": [
    { "turnId": "s-42:turn:1", "provider": "anthropic", "model": "claude-opus-5-5",
      "inputTokens": 40, "outputTokens": 210, "cacheReadTokens": 9100, "cacheWriteTokens": 300 },
    { "turnId": "s-42:turn:2", "provider": "openai", "model": "gpt-5.5",
      "inputTokens": 12, "outputTokens": 88 }
  ]
}
```

**Tokens, not money.** Turning these into a cost is a projection against a
price table that is per-model, per-vendor, and per-contract — one living here
would be wrong here, silently, and stale within a quarter. What this surface
owes a projection is the attribution to do the conversion correctly, which is
why nothing is summed away: a thousand tokens of one model is not a thousand
of another, the four buckets are priced differently from each other, and a
session that fell back mid-run crosses *providers*. Sum the records if you
want a total; the total is a view, and this is the stored form.

The four counts are **disjoint**: `inputTokens` is prompt input billed at the
full rate, with cache reads and cache writes counted in their own fields and
never again in it. Adapters whose vendor reports an all-inclusive prompt count
normalize to this shape, so records from two providers are comparable.

**A turn that failed still keeps the tokens it spent.** A record is written
for every provider call that reported a count, whether or not the turn went
on to complete: a paid call that produced nothing usable, a primary attempt
that failed over to the fallback, and a stream cut before it finished — by
the idle watchdog, a cancelled turn, or a dropped connection. That last kind
always carries the input side (`inputTokens` and the cache buckets, which the
API announces when the stream opens); it carries `outputTokens` only when the
stream reached the final `message_delta` frame that reports it, and omits
the field otherwise — a stream cut earlier generated output nothing counted.

**An absent count means the provider reported none — not zero.** A local
OpenAI-compatible server that omits `usage` produces a session with no
records at all, and a turn that cost real money would look free if a consumer
read that absence as a measurement. `usage` itself is absent until something
reports.

`turnId` is the Stratus turn the tokens belong to — one pass through the
runner, which is one provider call for the API providers and several for a
harness provider running its own inner loop. It is on the record rather than
reconstructed from ordering, because ordering cannot recover the boundaries
once one turn contributes several records. It is **not** the `turnId` on an
event envelope, which is assigned per dispatch by this API.

Records are durable session state, so they survive a restart and a resumed
session adds to what it already had. A failed run keeps the tokens it spent
before it failed.

**What each provider can tell you differs, and the records say so rather than
smoothing it over.** The two API providers report one record per turn, with
the model the API says served it. The two harness providers own their own
inner loops, so one turn produces several records: `claude-code` reports one
per model the loop touched — a sub-agent on a cheaper model shows up as its
own row — and `codex` reports one per completed codex turn against the
configured model, because codex publishes no per-model breakdown. A codex
turn that *fails* reports nothing at all: its failure event carries no counts,
which is a limit of that harness rather than a claim that the turn was free.

Subscription-billed providers report tokens too, even though the operator is
not billed per token for them. That is deliberate: it is how you compare what
a run *would* cost across providers, and a session that fell back mid-run
makes that a live question rather than a hypothetical.

### `always` means one thing, and the request says which

`POST /approvals` takes `answer` as exactly `once`, `always`, or `deny`;
anything else is `400 invalid_answer`. Who decided is recorded on the
resolution event and, for a standing grant, as `grantedBy` in the grants
listing. A Slack click records the clicker's user id; a decision through this
endpoint records how the caller authenticated — `api` for a bearer token,
`dashboard` for a browser session — with the optional `actor` from the body
appended after a colon (`api:ops-bot`). The body never sets the recorded
actor bare, so a request cannot spell a Slack approver's id and read as that
approver's decision. A request that has already been decided, has expired,
or whose turn was cancelled answers `409 approval_not_pending` rather than
silently doing nothing twice.

`shownInFull: true` is the client's word that it showed the person the call's
whole input, nothing cut or left out (the dashboard sends it for every card
but a shell call's, which shows only the command). Only then is the yes
recorded as that person's for the call, which is what lets a schedule set
after the conversation read outside content have its prompt reviewed as their
request. Leave it off when your client truncates or hides any argument; the
call still runs on `once` or `always`. Anything but a boolean is
`400 invalid_body`.

`once` and `deny` mean what they say, for this call. **`always` is a grant to
the agent, and it lasts until an operator revokes it** — for every tool but
one shape, described last. What it grants depends on how the tool is judged,
and the request says so in advance: `tool.approval-requested` and the
`GET /approvals` rows carry **`always`** with one of four values, or omit it
when `always` would remember nothing.

- **`scope`** — a tool whose call carries a **command** (`shell.run`) remembers
  a *command scope*, durable and per agent. Approving `git push origin main`
  persists `git push` minus its destructive forms, so `git push --force` still
  asks.
- **`origin`** — a tool judged by an **origin** (`browser.act`) remembers that
  origin, durable and per agent, in the same file. Approving a click on
  `https://app.example.com/reports` persists `https://app.example.com`, so
  `https://admin.example.com` still asks. The origin rides as `origin` on the
  event and the rows, and a client offering **Always allow** must render it:
  the call's arguments are a CSS selector and say nothing about which site is
  being widened.
- **`tool`** — every other gated tool that names no scope remembers the
  **tool itself**: a standing grant, durable and per agent, recorded with the
  package that contributed the tool and with who answered. It is consulted on
  every later run, `headless` included — the only path such a tool has to
  running unattended — and it follows the tool as it was when granted: the
  same name contributed by a different package after a plugin update asks
  again. `GET /agents/:id/grants` lists it and `POST /agents/:id/grants/revoke`
  removes it, and a revoke is the next call's answer, with no restart. Never
  for a tool with `commandFor` or `originFor` — a standing yes to `shell.run`
  would be a yes to every command — and never for a `dangerous` tool.
- **`destination`** — a tool judged by a **destination** (`message.read`,
  `message.send`): that tool on that one conversation (`slack:C0123ABCD`),
  durable and per agent, until revoked. Never the tool on every
  conversation, which would be a standing yes to every channel the app is
  in. Listed under `destinations` and revoked with `{ destination }`.
- **`session`** — the one shape that is not durable: a destination-judged
  call whose input names no conversation, remembered against the tool name
  for this session and this process only.

For a **one-shot** request `always` is absent and **`oneShot: true`** is
present: the call runs once and the next one asks again. Four cases reach
this — a `dangerous` tool, which means a human every time whatever is
answered; a call judged by an origin whose conversation has no page to grant;
a command this daemon's parser cannot reduce to a scope, such as a pipe or
a subshell; and any call from a conversation that has read external content,
for an agent whose `approvals.externalContent` is `gate` (see
[Approvals](../../docs/guides/approvals.md#after-an-agent-reads-the-web)). **A client must not offer an unconditional "always" on such a
request** — it does exactly what `once` does, under a label promising a grant
nobody gets. The Slack channel drops the button and says why. `POST
/approvals` still *accepts* `always` on such a request — the endpoint takes
all three answers whatever was rendered — and the engine treats it as `once`,
which is also how the resolved message describes it.

So a client can word the button and the outcome from the request alone:
`always: 'tool'` is "always allow for Blair, until revoked", `always: 'session'`
is "for the rest of this session", and the three scoped values (`scope`,
`origin`, `destination`) name what they widen. One thing the request cannot promise is the disk write: the daemon
does not write over a whitelist it could not read, and a policy can be built
without one, in which case the grant holds for the process and the daemon's
log says it was not saved. The `tool.approval-resolved` event carries the
`answer` that was submitted plus a `reason` of `decided`, `timeout`,
`cancelled`, or `undeliverable` — why the request stopped being pending, not
how long the grant lasts; the request already said that.

### Two invariants worth stating

- **Channel tokens have their own door.** Slack app and bot tokens are
  gateway infrastructure secrets, not agent capabilities. Only
  `PUT /credentials/channels/:channel` writes them; the provider-credential
  and config endpoints cannot reach that namespace.
- **No endpoint returns a secret.** Credential reads report presence, type,
  and bound endpoint; named credentials, their names. Session reads strip the Anthropic raw-turn cache, which
  exists for replay and carries raw model turns.

### Health does not probe

`GET /health` reports what resolution already knows: uptime, the roster, each
agent's resolved provider and model, session counts by status, pending
approvals, and the distinct runtimes the daemon would serve with how each got
its credentials. It makes **no** network call — a monitoring view polls this,
and a live call per poll would spend the operator's rate limit to say
something resolution can answer for free.

`startup` is what the daemon met while starting: each warning it logged before
it began serving, and every config file a start consults (the named one, or the
project file then the global one) with a SHA-256 of its bytes then, or `null`
when it was not there. `stratus doctor` compares each with the file now, because a daemon runs
on the config it started with and a file fixed afterwards changes nothing
until a restart. The warnings are the daemon's own startup log lines, the same
ones `stratus logs` shows, and never conversation content. Warnings from a
held start's later `POST /promote` are not included.

Both the roster and the runtimes come from the roster the gateway is
**serving**, with each soul re-read the way `refreshAgent` re-reads it before
every dispatch — so a pin edited on disk is reported by the same poll that the
next turn will bill it on. It is the roster, not the agents directory.

The two ways a re-read can fail are not the same answer. An **unreadable**
file keeps its cached pins, because the gateway goes on dispatching from the
soul it loaded. A file that now declares a **different agent id** contributes
no runtime at all: `refreshAgent` refuses every dispatch for the old id until
the roster reloads, so there is nothing being served under it to report. The two diverge in ordinary use: a
soul dropped on disk is not dispatchable until a reload, and a soul deleted or
left momentarily unparseable is still dispatched from the copy the gateway
loaded. Reading the directory would name a provider and model for turns the
daemon refuses to run, and omit the pins it is really billing — in the one
endpoint whose job is to say what the daemon is doing right now. `POST
/roster/reload` is what closes the gap.

### Credential links

`credential.request` falls back to a link where the agent's conversation
cannot show a form, and gives one whenever the agent asks with
`via: "link"`. The link needs the agent's soul to list `credential.request` under
`tools:` (by name, a glob, or `"*"`); the daemon grants the form to every
agent, including one with no `tools:` key, but not the link. This API issues it (the adapter's `requestCredentialLink`):
a 256-bit token, kept in memory, minted for one pending request, and built
on `api.publicUrl`, or on the bound address when that is unset. A request
with `env` carries it to the page, which says the agent's shell will be able
to read the key as that variable before anything is typed.

- **The token is the whole credential.** The operator chose a link that
  works by itself over one that also asks for a dashboard session, so the
  person asked can open it on whatever device they have. It answers one
  request, once, through the gateway's `provideCredential`: add-only,
  granted only to the agent that asked, the value going to the credential
  store and nowhere else. The submission's actor is recorded as `link`.
- **Spent on a final answer, never on a look.** A `GET` renders the form and
  changes nothing, so a chat app unfurling the link does not use it up. A
  submission that adds the key, or is refused for good (`retired`: the name
  was stored since, the agent's soul moved), spends it. An empty value does
  not.
- **Dies on its own.** 30 minutes after it was minted, or at a restart.
- **A key file keeps its line breaks.** The field is a text area masked with
  `-webkit-text-security`, not a password input, which strips the line
  breaks out of a pasted PEM private key. A browser submits a text area's
  line breaks as CRLF, so the route stores LF. The gateway drops line breaks
  at either end of any form value, and refuses (`400`, the link stays good) a
  value that is a PEM block with no line breaks left, naming the
  `stratus credential set <name> < key.pem` command instead.
- **The page keeps its address to itself.** No script, nothing loaded from
  elsewhere, `Referrer-Policy: no-referrer`, `Cache-Control: no-store`, and a
  CSP of `default-src 'none'; style-src 'unsafe-inline'; form-action 'self';
  frame-ancestors 'none'; base-uri 'none'`.

The full flow is in
[Remote access](../../docs/guides/remote-access.md#adding-a-credential-from-a-link).

## The event stream

`WS /api/v1/events`, filterable at connect (`?session=`, `?agent=`) or with a
frame:

```json
{ "type": "subscribe", "sessionId": "…", "agentId": "…" }
```

Frames are envelopes:

```json
{ "sessionId": "…", "turnId": "…", "event": { "type": "provider.delta", … } }
```

The `event` is the existing `StratusEvent` union, unchanged — no new
vocabulary. (`session.tainted` joined that union with provenance: it carries
the session's new trust label and the name of what lowered it, never the
content. `session.observed` joined it with overhearing: a message entered
the session with no turn run on it — its own event rather than a
`session.updated`, because a client that takes `running` as "a reply is
coming" would wait on a turn that never speaks. Session and agent ids only.
`session.context-trimmed` joined it with context management: the
conversation outgrew the model's window, so its oldest messages are no
longer sent — `droppedMessages` is what this trim gave up and `floor` is
the total now held back. Counts only, and worth surfacing rather than
swallowing: nothing else tells a client that the agent it is showing has
stopped being able to see the start of the thread. It can arrive more than
once in a turn, since the window is narrowed by halving until the request
fits, and it is not replaced by a model switch — a configured fallback
rethrows an overflow so the conversation is trimmed rather than moved to
another model for good. `provider.delta` gained a `progress` delta beside
`thinking`: content-free, saying only that the provider is working — a
retry, a compaction, a message boundary — so a client draws nothing for it.
`session.stopped-early` joined it with the stopped-early marker: the
message ended in a wrap-up instead of finishing, sent just before its
`session.completed`, with `reason` and `continuations` and no content. The
session's `stoppedEarly` says the same until its next message starts.
`task.started`, `task.completed`, `task.failed`, `task.cancelled` and
`task.interrupted` joined it with background tasks: a task started, or
ended, on the conversation that started it (`sessionId`, `agentId`), with
`taskId`, `workerSessionId` and `workerAgentId` and never what the task was
asked or answered. A task outlives the turn that started it, so these carry
no `turnId`. Its end goes out before its outcome is added to the
conversation, and once: only a restored home that finds a task it had
called finished was cut off sends `task.interrupted` after it.
`session.activity` joined it with the activity feed: what the agent is doing
in a tool's own fixed words (`activity`, `toolName`), sent as a call starts
and only when the words change, on the conversation the call is for. A
background task's calls are sent to the conversation that started it with
`taskId` (and `workerAgentId` when another agent does the work), and carry
no `turnId` for the same reason the task's events don't. Never a call's
input or result.
`task.waiting-approval` joined them when a task's worker asks a person to
approve a call: sent just before the `tool.approval-requested` that
carries the same `taskId`, and again for a later question once the earlier
ones are answered. Nothing is sent when one is answered; the task is
running again.
`permission.decided` joined it with decisions you can see: why a call was
allowed or refused, sent just before that call's `tool.called` or
`tool.denied` with the same `callId`: `toolName`, `risk`, `allowed`,
`layer` (the check that decided: `risk`, `scope`, `parse`, `autonomy`,
`grant`, `gate`, `approver`, `cancelled`) and a one-line `reason` with no
tool input, plus `verdict`, `reviewCode` and `shadow` when a review step
decided. Only a policy that reports its decisions sends it, which the
daemon's does. A call judged again because what it may read became less
trusted during its approval can have more than one; the last stands, and
it is the runner's own, with layer `trust`, when that happened twice and
the call was refused.)
A side run sends nothing but its `session.usage`: the review posture's
reviewer call (`review:…`) and a memory pass (`memory-pass:…`) are model
calls the daemon makes for an agent, not conversations, so their
`session.created`, deltas and `session.completed` stay off the stream, and a
reviewer's words never reach it. Their usage does, to unfiltered clients
and to that agent's subscribers, so a client that meters counts them; it
carries no `turnId`. `memory.pass-completed`, sent once a pass has ended,
comes through as before, to that agent's subscribers too.
The **turn id lives on the envelope** because `StratusEvent`
carries none and should not grow one: a session processes several messages in
sequence, and without this a client that queued one has no way to tell its own
deltas from the next caller's. The id is assigned at dispatch and returned by
`POST /sessions/:id/messages`.

`session.completed` carries the session's `usage` records in the same shape
`GET /sessions/:id` returns — the whole set, not just this run's, because that
is the stored form and a resumed session's earlier turns are just as real. It
is absent when nothing reported, and a client must not read that as zero. A
run that *fails* emits `session.failed` without them; its records are still
saved on the session, so read them back rather than treating a failure as
free. `session.usage` arrives as each provider call lands, failed calls
included, with the records that call added (`sessionId`, `agentId`,
`records`). Each record has an `id`, unique to the call, and `at`, when it
was recorded, so a client that meters from both events counts each call once.

`session.failed` carries `refused: true` when the host stopped the turn on
purpose, a plugin's spent budget, rather than something breaking. Its
`error` is then a sentence written for the person in the conversation: show
it as it is, not as a failure.

Deltas are dropped for a client whose socket has backed up past 1 MB, and only
deltas: losing a token from a reply is a cosmetic gap, while losing a
completion, a failure, or an approval leaves a UI stuck on a turn that already
ended. A `{ "type": "dropped", "deltas": n }` frame says when it happened.

The same 1 MB bounds what a client may send: a request body past it is
`413 body_too_large`, and a WebSocket frame past it closes the socket with
code 1009. A subscribe frame is a few hundred bytes; nothing a client has a
reason to send comes near either.

## Configuration

```jsonc
{
  "api": {
    "enabled": true,        // false, or `stratus serve --no-api`, to turn it off
    "host": "127.0.0.1",
    "port": 4123,
    "publicUrl": "https://mac-mini.example.ts.net"  // optional: your tunnel's address; credential links are built on it, and a loopback bind answers to its host
  }
}
```

The bearer token is `~/.stratus/gateway-token` (0600), generated the first
time the daemon starts. A deployment that wants to choose it sets
`STRATUS_GATEWAY_TOKEN_FILE` to a file holding the token, and the daemon
uses that instead, copying it into `~/.stratus/gateway-token` for local
clients. A missing or malformed file refuses the start. (That variable is
the daemon's; `STRATUS_GATEWAY_TOKEN` is a *client's* way to name the token
of a gateway it talks to, and the daemon never reads it.)

While it is serving, `~/.stratus/gateway.json` (0600) says where:

```json
{ "url": "http://127.0.0.1:4123", "host": "127.0.0.1", "port": 4123, "pid": 4242, "version": "0.7.0" }
```

Clients read it instead of guessing at a default the operator may have
changed. It is removed on a clean stop, and only by the process that wrote it.
A second daemon on the same home is refused by the home's lock
(`~/.stratus/stratusd.lock`, held by the gateway's `claimHome`), not by this
file — it exists only while the API is bound, which is inside the window that
matters; `stratus serve` reads it to name the holder in its refusal.

The API is a required channel. A port it cannot bind fails the gateway's
start — after the channels already up are stopped, and before the scheduler
starts or any parked approval is re-asked — rather than being logged past
while the daemon serves on unreachable.
