# @stratusagent/tool-browser

`browser.goto`, `browser.read`, `browser.screenshot`, `browser.act`: a real
browser, one per daemon, with a page per conversation and every request
pinned through a proxy this plugin owns.

Reach for [`@stratusagent/tool-web`](../tool-web) first. `web.fetch` is what
an agent wants twenty times for every once it needs this, and it costs no
Chromium.

## Install

```bash
npm install @stratusagent/tool-browser
```

The dependency is **`playwright-core`** — a few megabytes, and it downloads
no browser. Installing this plugin costs you nothing you did not ask for;
the browser is one you already have, or one you fetch deliberately:

```bash
npx playwright install chromium      # ~150 MB, if you want a dedicated one
```

```jsonc
// ~/.stratus/config.json — a trusted config only
{
  "plugins": {
    "@stratusagent/tool-browser": {
      "enabled": true,
      "channel": "chrome"            // or "executablePath": "/path/to/chrome"
    }
  }
}
```

Nothing here is loaded until a `browser.*` tool is actually called, so a
daemon with the plugin enabled and no browser installed runs normally and
fails that one call with a message naming the fix.

## Chromium's sandbox

The plugin starts Chromium with its own sandbox on. Playwright's default is
off (`--no-sandbox`), and the sandbox is what keeps a page that breaks the
renderer away from the daemon's files and credentials, so leave it on
wherever it starts.

Some hosts can't start it. There the first `browser.*` call fails with an
error that says why and names the setting below:

- **macOS, inside another sandbox.** macOS won't start one sandbox inside
  another, so a daemon running under `sandbox-exec` can't start Chromium's.
  A daemon started by `launchd` or from a terminal can. Chromium doesn't
  fail its launch there (its helper processes die and the first page never
  opens), so the plugin checks first, once per process.
- **Linux without unprivileged user namespaces.** Chromium's sandbox needs
  them. Docker's default seccomp profile refuses them, so a container
  can't start it, and so does Ubuntu 24.04's AppArmor restriction
  (`kernel.apparmor_restrict_unprivileged_userns=1`) for Playwright's
  Chromium.
- **Linux, with the daemon running as root.** Chromium won't start its
  sandbox as root, whatever the host allows. Run the daemon as a non-root
  user, or turn the sandbox off.

On a host like that, turn it off:

```jsonc
"@stratusagent/tool-browser": {
  "enabled": true,
  "chromiumSandbox": false
}
```

When the config doesn't set `chromiumSandbox`, the default comes from the
`STRATUS_BROWSER_CHROMIUM_SANDBOX` environment variable: `false` or `0`
turns the sandbox off, `true`, `1` or unset leaves it on, and any other
value stops the plugin from loading, with an error naming the variable.
The [Docker `browser` image](../../docs/guides/deployment.md#first-run-docker)
sets it to `false`, because the config lives in the volume and an image
can't write it. A key in the config outranks the variable either way.

Pages then run without Chromium's sandbox. The address policy and the proxy
below still apply, and whatever contains the daemon (the container, the
outer sandbox) is what contains the browser.

This is about the browser the plugin starts inside the daemon. A Playwright
script an agent runs through `shell.run` launches its own browser, inside
the shell's sandbox, and makes this choice itself.

## Risk model

Under the default `approvals.posture: "open"` a `gated` call runs without asking; the column below is what each mode does with a call that still needs approval, which under `"guarded"` is every uncovered `gated` call.

| Tool | Risk | What approval mode does |
| --- | --- | --- |
| `browser.goto` | `gated` | `interactive` asks, `remote` asks in Slack, `headless` refuses. |
| `browser.read` | `gated` | Same. Navigating and reading reach a service outside Stratus. |
| `browser.screenshot` | `gated` | Same. Writes a PNG into the agent's workspace and returns it as `file`, which a channel delivers as an attachment. |
| `browser.act` | `gated`, then judged per site | `interactive` and `remote` ask, naming the site; `headless` runs it only on an origin the agent has been granted. See below. |

All four label their output `external`: each returns a page-supplied
`title`, and `read` returns the page's text — the most attacker-controlled
surface in the repository, reached by a page the agent was merely pointed
at. The session that read it, and every fact it remembers afterwards,
carries the label ([Memory](../../docs/concepts/memory.md#where-a-fact-came-from)).

`read` returns what the page renders: the first visible `article` or `main`
(else the body), without navigation, headers, footers, asides, forms, or
scripts, and without anything the page hides — the `hidden` attribute, a
`display: none` or `visibility: hidden` from any stylesheet. An `article`
the page hides is skipped for a visible one rather than read as raw text.
That is a match for what a reader sees, not a filter: text a page shows only
to a model (white on white, off-screen) still arrives, which is what the
label is for.

### Acting is scoped by origin

A click submits, buys, and deletes: navigating somewhere else undoes a
`goto`, and nothing undoes a click. `browser.act` was `dangerous` for that
reason for a long time — a human every time, in every mode, which in
`headless` meant a flat refusal and an installed service that could never
click anything at all.

That position was hard to defend on its own terms. A shell command can be
far more destructive than a click and *is* allowed unattended inside
command scopes; the difference was never the blast radius, it was that a
command string describes its own effect and a CSS selector does not.
`click("#submit")` is equally "load more results" and "confirm purchase",
so `dangerous` was standing in for **no scope model exists for this**.

There is one now, and it is the vocabulary the address policy already
speaks: the **origin of the page the conversation is on**.

```jsonc
// ~/.stratus/agents/blair/whitelist.json — in the agent's own directory, 0600
{ "version": 1, "scopes": [], "origins": [{ "origin": "https://app.example.com", "tool": "browser.act" }] }
```

Name the tool. A grant without `tool` covers every tool judged by site,
`web.fetch` included, which is how a grant written before grants named a
tool keeps working, and not what a hand-written browser grant should mean.

`Tool.originFor` is how the tool answers. It is handed the call's input,
because `web.fetch` is judged by the URL it was asked for, but the browser
deliberately **ignores** it. An origin parameter would be the model's claim
about where it is, which is precisely what a grant must not take on trust;
the pool already tracks a page per conversation, so the origin comes from
there. A conversation that has not navigated has no origin, so nothing
covers the call and it asks — and `browser.act` never receives a tool-wide
grant on any answer, so one yes to a page is never a yes to every page.

**A per-origin scope does not make a click safe.** Acting on
`app.example.com` still covers "delete the record" alongside "load more".
It makes the blast radius *nameable*, which is what one risk word gave up
on. Two things it does not cover:

- The origin is read when the call is judged, again as the last thing
  before the call is allowed, once more by the kernel immediately before
  the tool is dispatched, and a fourth time inside `browser.act` after its
  page is opened — including when the judgment was *no page at all*, so a
  page that appears in that window is refused rather than clicked — so none of the waits in between can have a yes given for
  one site land on another: a human's fifteen minutes, the write that
  persists a grant, the session-store checkpoint, a `tool.called`
  subscriber, or the browser launch that opening a page can trigger. A
  grant already written names the site the approver read, never the one the
  page moved to. What is left is Playwright's own wait for the selector
  (`navigationTimeoutMs`), which nothing outside the browser can close.
- It is checked in this process, where the pool holds the page. A browser
  driven somewhere else would need the check to happen where a compromised
  runtime cannot skip it — the concern the egress proxy already carries for
  addresses.

[Browser actions](../../docs/guides/browser.md) is the operator-facing
version of all of this.

## Settings

| Key | Default | What |
| --- | --- | --- |
| `channel` | none | Use an installed browser: `chrome`, `msedge`. |
| `executablePath` | none | Use the browser at this path. |
| `headless` | `true` | Set `false` to watch it work. |
| `chromiumSandbox` | `true` (`false` in the Docker `browser` image) | Chromium's own sandbox. Set `false` only where it can't start; see [Chromium's sandbox](#chromiums-sandbox). Unset, `STRATUS_BROWSER_CHROMIUM_SANDBOX` decides. |
| `allowedHosts` | none | Hosts exempt from the address check. |
| `onlyHosts` | unset (every public host) | The only hosts the browser may reach — every navigation **and every subresource**, so a page's CDNs, fonts, and APIs need entries too (`*.example.com` covers subdomains, not the apex). A refused name is never looked up. `allowedHosts` entries stay reachable. `["*"]` under `agents` lifts an inherited list. See [`tool-web`](../tool-web/README.md#settings) for why. |
| `allowPrivateAddresses` | `false` | Reach non-global addresses. The trusted-workstation posture. |
| `idleMs` | `300000` | Close a conversation's context after this much quiet. |
| `maxContexts` | `4` | Contexts at once; the least recently used goes first. |
| `maxTextBytes` | `100000` | Cap on `browser.read` in UTF-8 bytes, cut between characters, then a `truncated` marker. A call's own `maxBytes` may ask for less, never more; one under 1 counts as not set. |
| `navigationTimeoutMs` | `30000` | Per navigation, per action, and on reading a page — one whose script never yields is given up on, its context closed, and the next call opens a fresh page. Opening a page is bounded too: a browser that doesn't open one in time is closed, and the next call launches a fresh one. A browser that crashes or is killed is replaced the same way, at once. A value above 2147483647 (about 24.8 days, Node's longest timer) counts as that. |
| `workspaceRoot` | the host's answer | Where screenshots go. Under the daemon the host answers per agent, so they land in `~/.stratus/agents/<id>/workspace/screenshots/`. Set here, it means one directory per agent under the root you name (`<root>/<agent-id>/screenshots`) — which is also how a host wiring this plugin by hand supplies one. |

Address settings apply per agent under `agents`, and they are enforced —
including when an agent's policy is *narrower* than the default. A proxy is
chosen when Chromium launches, so a browser can only ever enforce one
address policy: agents whose policy differs get their own browser, and
agents that share a policy share one. Interception inside the browser cannot
substitute, because it does not resolve names and so cannot narrow a
hostname destination without re-opening the rebinding race the proxy closes.

The practical cost is one Chromium per distinct policy. Most deployments
have exactly one; a config that gives every agent its own posture pays for
every one of them.

## Why a proxy rather than request interception

Playwright can intercept requests, and this plugin does — but interception
happens *in the browser*, and Chromium resolves names for itself afterwards.
Validating an address there and letting Chromium resolve it again is DNS
rebinding with one more process in the way: the attacker's DNS answers
`93.184.216.34` for the check and `169.254.169.254` for the connection.

So every connection goes through a proxy this plugin starts on loopback,
which resolves the name, checks the address, and dials **that address**.
Redirects and subresources come back through it too, because every request
does. The launch carries `--proxy-bypass-list=<-loopback>`, without which
Chromium would bypass the proxy for exactly the addresses it exists to
refuse.

Interception still does the half a proxy cannot: `file:`, `data:`, and
other local schemes never reach a proxy at all, and this process can read
the files they name. Those are refused before navigation and again on every
request the page makes.

Each conversation's context browses through a proxy of its own, under the
same policy as the browser's. What was refused is reported once, as
`blockedRequests` on the next result of the conversation whose page was
browsing — never to another conversation, however alike their policies,
never to one that began after it, and never twice. A proxy keeps its last
hundred refusals for that, so a page refused something on every load does
not grow the daemon's memory.

The address policy itself is [`@stratusagent/egress`](../egress) — the same
module `tool-web` uses, tested against the same table of hostile URLs. A
second copy would not drift into a style difference; the stale one would be
an SSRF hole.

## Screenshots come back as files, not bytes

`browser.screenshot` writes to `screenshots/` inside the agent's workspace —
`~/.stratus/agents/<id>/workspace/screenshots/` under the daemon — and
returns `{ file, url, title }`. The `file` key is the channel contract's
convention for a result that refers to a local file, so a Slack thread that
asked for a screenshot gets the image posted into it rather than a path nobody
can open. Base64 in a tool result would be a transcript no human can read and
a provider bill nobody wanted.

Each screenshot is a new file, named for the moment it was taken
(`2026-12-06T09-30-00-000Z.png`, then `…-2.png` if that name is taken). It
never writes over what is already at a name, a link included, so a link put
in `screenshots/` can't turn the daemon's write into one over another file.

## Lifecycle

One browser per address policy, started on the first call that needs it.
One **context** per conversation, so two conversations never share a cookie
jar or a login. A context that has been quiet longer than `idleMs` is
closed; when a browser's last conversation goes, so does the browser and its
proxy. `maxContexts` bounds how many contexts can exist at once, dropping
the least recently used.

A turn stopped while `browser.act` waits for its element (Slack's `stop`,
the watchdog, a daemon stop) closes that conversation's context, because
Playwright's wait takes no stop signal and closing the page is what ends
it. The click or the typing can't land after the stop, the call says so at
once, and the next call opens a fresh page, without the cookies or login
the old one had.

The sweep runs on the plugin's own timer — unref'd, so it never holds a
one-shot `stratus run` open, and disarmed once no browser is left. It also
takes the current time as an argument, which is what makes the lifecycle
testable without a test that sleeps.

Shutdown is the kernel's `dispose` hook, which the gateway calls after
in-flight turns drain and `stratus run`/`chat` call when they finish. Every
context, every browser, and every proxy goes with it.

The stop signals belong to the host, so the browser is started without
Playwright's own handlers for SIGINT, SIGTERM and SIGHUP. On SIGINT they
close its browsers and then exit the process with 130: in a daemon, that
cut the drain off a few seconds in, on Ctrl+C and on the SIGINT Fly sends
for a machine restart. On SIGTERM and SIGHUP they close the browsers the
moment the signal lands, so a turn finishing during a service stop's drain
found its page gone. A host that embeds this plugin handles those signals
and calls `dispose` on its way out; Playwright still kills the browser
whenever the process exits.
