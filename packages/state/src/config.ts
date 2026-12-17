import type { EffortLevel, JsonObject } from '@stratusagent/core';
import type { ParsedSoul } from '@stratusagent/agents';
import type { ClaudeCodeTransport, CodexTransport } from '@stratusagent/providers';
import type { ReviewRule } from '@stratusagent/permissions';
import type { ChatGPTSignInLocation } from './chatgpt-sign-in.ts';
import {
  type RegisteredProviderName,
  type StratusProviderName,
  isBuiltinProviderName,
  type CredentialProviderName,
} from './provider-names.ts';

/**
 * What reading `external` content — a web page, a search result, an MCP
 * server's reply — does to a conversation's grants. `label`, the default,
 * records it and changes nothing else. `gate` withdraws every grant from
 * that conversation from then on: each gated call asks a person, and a
 * headless daemon refuses it.
 */
export type ExternalContentApprovals = 'label' | 'gate';

/** Whether gated tools ask. See `AgentApprovalConfig.posture`. */
export type ApprovalPosture = 'open' | 'guarded' | 'review';

/**
 * How the review posture reviews. Each key overrides per agent on its own,
 * so an agent can turn shadow off and keep the shared model.
 */
export interface ReviewApprovalConfig {
  /** The model the reviewer runs on, on the agent's own provider. Default: the agent's model. */
  model?: string;
  /**
   * Work the review out without acting on it: calls run as under `open`,
   * and each decision is logged and shown marked shadow.
   */
  shadow?: boolean;
  /** How long one review may take before the call is asked about instead. Default 20000. */
  timeoutMs?: number;
}

/**
 * Who may approve one agent's gated calls, where they are asked, and what
 * reading outside content costs its grants. Approver ids are
 * channel-native (Slack user ids) because that is where the click comes
 * from — mapping them through a Stratus identity would add a lookup that
 * can only ever be wrong.
 */
export interface AgentApprovalConfig {
  /**
   * Slack user ids allowed to decide. Nobody listed means nobody may — an
   * explicit empty array is how an agent is excluded from a global approver
   * list, and is kept distinct from the key being absent, which inherits.
   */
  slackApprovers?: string[];
  /**
   * Conversation to ask in when the turn is not itself in Slack. A turn
   * that arrived through Slack is answered in its own thread regardless.
   */
  slackChannel?: string;
  /**
   * Whether this agent's grants survive its conversation reading
   * `external` content. See `ExternalContentApprovals`. Per agent because
   * the answer is: an agent that browses all day is the one a page can
   * steer, and one that only reads the operator's repository loses
   * nothing by keeping its grants.
   */
  externalContent?: ExternalContentApprovals;
  /**
   * Whether gated tools ask at all. `open` (the default): a gated call runs
   * without asking, in interactive, scheduled, and delegated turns alike;
   * who may talk to the agent (`principals`) and where its commands run
   * (`tool-shell`'s sandbox) are the boundary instead. `dangerous` tools
   * still ask every time, and `externalContent: "gate"` still sends a
   * conversation that read the web back to asking. `guarded`: every gated
   * call asks (or, under `headless`, is refused) unless a scope or grant
   * covers it, which is the behavior before postures existed.
   * `review`: like `open` until the conversation reads outside content;
   * after that, the operator's `rules`, the built-in review rules and a
   * reviewer model decide each gated call (allow, ask or block), and every
   * ask is one-shot. See `review` and `rules`.
   */
  posture?: ApprovalPosture;
  /** Under posture `review`: the reviewer's model, shadow mode and timeout. */
  review?: ReviewApprovalConfig;
  /**
   * Under posture `review`: the operator's standing answers, first match
   * wins, held in every session (an `allow` holds after outside content, a
   * `block` always blocks). An agent's list comes before the top-level one.
   * Ignored under `open` and `guarded`.
   */
  rules?: ReviewRule[];
  /**
   * How much an agent may do in its own workspace without asking.
   * `workspace`: commands that only read, and only inside the agent's
   * workspace directory, run unattended. `off` (the default): nothing
   * beyond the built-in safe list and what was granted. Overrides per
   * agent like the keys above.
   */
  autonomy?: 'off' | 'workspace';
  /**
   * Commands the operator installed for the agent to use, which run without
   * asking: `gh pr`, `pnpm test`, `make`. Each is a command and
   * optionally the subcommands it is limited to; what follows may vary.
   * Additive, unlike the keys above: an agent's list adds to the top-level
   * one, because "every agent opens PRs, and Nova runs the tests" is
   * the shape this is written in.
   */
  commands?: string[];
  /**
   * Under `autonomy: workspace`, the branch-name prefixes this agent may
   * push without asking. Default `<agentId>/`. `[]` means every push asks.
   */
  branchPrefixes?: string[];
  /**
   * Domains the agent may read from without asking, over https:
   * `openai.com` covers it and its subdomains. `web.fetch` of a page there
   * runs unattended, and under `autonomy: workspace` so does a plain
   * `curl` download of one into the workspace. Additive like
   * `commands`: an agent's list adds to the top-level one. Withdrawn, like
   * every grant, when `externalContent` is `gate` and the conversation has
   * read external content. List docs and vendor sites, never ones where
   * anyone can publish a page (`github.io`, `githubusercontent.com`).
   */
  trustedDomains?: string[];
  /**
   * The operator's standing channel authorization: conversations where
   * `message.read` and `message.send` run without asking, in every
   * session (interactive, scheduled, delegated) and across restarts and
   * upgrades. Entries are `channel:<workspace>/<id>`
   * (`slack:T0123ABCD/C0123ABCD`), bound to that workspace because an id is
   * unique only within one; `channel:<workspace>/*`; or `channel:*`
   * (`slack:*`) for every channel the agent's app is in. A bare
   * `channel:<id>` loads but covers nothing. Channels only: a
   * DM or group DM still asks, decided by the agent's app rather than the
   * id. Slack membership and scopes still apply when the tool runs.
   * Additive like `commands`. Withdrawn, like every grant, when
   * `externalContent` is `gate` and the conversation has read external
   * content. Revoke by removing the entry and restarting the daemon.
   */
  channels?: string[];
}

/**
 * The longest an approval may wait: Node's maximum `setTimeout` delay.
 * Above it a timer does not wait longer, it fires almost immediately.
 */
export const MAX_APPROVAL_TIMEOUT_MS = 2_147_483_647;

/** The `approvals` block of ~/.stratus/config.json. */
export interface ApprovalsConfig extends AgentApprovalConfig {
  /**
   * How the daemon reaches a person for a call that needs approval (a
   * dangerous one under posture `open`, any uncovered gated one under
   * `guarded`). `headless` refuses it; `remote` parks the turn and asks
   * through a channel. Default `headless`
   * — an unconfigured daemon must not start waiting on humans who were
   * never told they were on the hook.
   */
  mode?: 'headless' | 'remote';
  /** How long a parked call waits before denying itself, in milliseconds. */
  timeoutMs?: number;
  /** Per-agent overrides, keyed by agent id. */
  agents?: Record<string, AgentApprovalConfig>;
}

/**
 * Who counts as an agent's operator on a channel — the authorized
 * principals whose messages arrive as `user` rather than `unknown`.
 *
 * Needed because a channel's own checks establish nothing about who is
 * typing: the Slack adapter admits a message that has a user, is not a bot,
 * has no subtype, and is a DM or a mention — and any member of the
 * workspace can open a DM or type an `@mention`. Without a name here, a
 * stranger's instruction-shaped message would arrive as the trust root, one
 * `memory.remember` away from being the agent's own conclusion. So `user`
 * is earned by being listed, never inferred from the shape of a channel.
 *
 * Read only from a **trusted** config, like `approvals`: who an agent's
 * operator is cannot be a decision a cloned repository makes.
 */
export interface AgentPrincipalsConfig {
  /**
   * Slack user ids whose messages are the operator's. Nobody listed means
   * every sender is `unknown` — an explicit empty array excludes an agent
   * from a global list, and is kept distinct from the key being absent,
   * which inherits.
   */
  slackUsers?: string[];
  /**
   * Who gets a turn at all. `principals` — the default — refuses everyone
   * not in `slackUsers` before a turn starts, and does not let the agent
   * overhear them either; `anyone` admits every sender the adapter's own
   * checks pass, labelling the unlisted ones `unknown`. The label is
   * provenance; this is authorization, and an agent that holds tools
   * wants the second — a stranger's message is not merely uncertain, it
   * is a prompt they chose.
   */
  admit?: PrincipalsAdmit;
}

export type PrincipalsAdmit = 'anyone' | 'principals';

/**
 * How an agent's replies appear in Slack. `final`, the default, shows
 * Slack's own loading status while the turn runs and posts the reply once,
 * finished — so the notification carries the answer, not a `…`. `stream`
 * posts a placeholder at once and edits it as the reply is written, which
 * is how every reply looked before `final` existed. `texts` is `final`
 * with each paragraph posted as a message of its own, the way a person
 * texts: code blocks, quotes, lists and a heading with its paragraph stay
 * whole, and a reply is at most five messages.
 */
export type SlackReplyMode = 'final' | 'stream' | 'texts';

/** One agent's Slack presentation settings. */
export interface AgentSlackConfig {
  replies?: SlackReplyMode;
  /**
   * Whether Slack shows preview cards for links and media in this agent's
   * posts. `true`, the default, is Slack's own behavior; `false` keeps
   * links clickable but posts them without previews.
   */
  linkPreviews?: boolean;
  /**
   * Whether a person's message that arrives while this agent is working in
   * that conversation gets an :eyes: reaction at once, so the sender can see
   * it landed. `true`, the default; `false` leaves the message as it is.
   * The reaction a quiet turn leaves instead of a reply is not affected.
   */
  busyReaction?: boolean;
  /**
   * Channel ids where this agent answers every new top-level message from
   * an admitted sender without being mentioned — a channel that is "the
   * place you talk to this agent". An untagged reply in a thread there
   * that is this agent's is answered too, unless `homeThreads` is
   * `false`. Per-agent only: the top-level `slack` block refuses it,
   * since one channel cannot be every agent's home.
   */
  homeChannels?: string[];
  /**
   * In this agent's home channels, whether an untagged reply from an
   * admitted sender in a thread the agent holds is answered as if it
   * named the agent, whatever the soul's `listens` says. `true`, the
   * default; `false` leaves those replies to `listens`, as anywhere else.
   * Per-agent only, like `homeChannels`.
   */
  homeThreads?: boolean;
  /**
   * Whether this agent answers when another team agent's Slack bot
   * mentions it. Off by default. At the top level it turns it
   * on for every agent on this daemon; per agent it overrides that either
   * way. A team agent is one of this daemon's own agents or one listed in
   * `slack.team`; no other bot is ever answered.
   */
  agentMentions?: boolean;
  /**
   * Per agent only: the team agents (by name) it answers. Unset, it
   * answers every team agent once `agentMentions` is on.
   */
  agentMentionsFrom?: string[];
}

/**
 * The `slack` block of ~/.stratus/config.json: how agents present
 * themselves in Slack, with per-agent overrides. Tokens are not here —
 * they are secrets, and live under `channels.slack` in credentials.json.
 *
 * Read only from a **trusted** config, like `principals`: how the daemon
 * posts into the operator's workspace is not a cloned repository's call.
 */
export interface SlackConfig extends Omit<AgentSlackConfig, 'homeChannels' | 'homeThreads' | 'agentMentionsFrom'> {
  /** Per-agent overrides, keyed by agent id. */
  agents?: Record<string, AgentSlackConfig>;
  /**
   * The team's agents served by other daemons, by name: name -> Slack bot
   * user id (`U…`). This daemon's own agents are on the team already.
   */
  team?: Record<string, string>;
}

/** The `principals` block of ~/.stratus/config.json. */
export interface PrincipalsConfig extends AgentPrincipalsConfig {
  /** Per-agent overrides, keyed by agent id. */
  agents?: Record<string, AgentPrincipalsConfig>;
}

/**
 * The `api` block of ~/.stratus/config.json — whether `stratus serve` also
 * serves the control API, and where.
 *
 * Read only from a **trusted** config, for the same reason the approvals
 * block is: an auto-discovered project-local `stratus.config.json` can be
 * checked into any repository, and a cloned repo must not be able to decide
 * which interface a daemon binds.
 */
export interface ApiConfig {
  /** Default true when @stratusagent/control-api is installed. */
  enabled?: boolean;
  /** Interface to bind. Default 127.0.0.1 — loopback is the posture. */
  host?: string;
  /** Port to bind. Default 4123. */
  port?: number;
  /**
   * Where people reach this daemon from elsewhere (a Tailscale name, a
   * tunnel URL): the base credential links are built on. Unset, links use
   * the bound address and work only on the machine itself.
   */
  publicUrl?: string;
}

/** How one event source proves who sent a delivery. */
export type EventSourceVerify = 'standard-webhooks' | 'github';

/** One source the events listener takes deliveries for, at `/events/<id>`. */
export interface EventSourceConfig {
  /** `standard-webhooks` (CloudEvents or plain payloads) or `github` (`X-Hub-Signature-256`). */
  verify: EventSourceVerify;
  /**
   * Credential names (`stratus credential set <name>`), tried in turn so a
   * secret can rotate without downtime. Names, never values: a value here
   * would sit in config.json in plain text.
   */
  secrets: string[];
}

/**
 * The events listener: a second port, apart from the control API, that
 * takes signed deliveries and wakes agents' event triggers. Nothing listens
 * until at least one source is configured.
 *
 * Read only from a **trusted** config, like `api`: which interface a daemon
 * opens to the internet, and who may wake its agents, are not a cloned
 * repository's to decide.
 */
export interface EventsConfig {
  /** Default 127.0.0.1:4124. `stratus serve --events-host` overrides the host. */
  listen?: { host?: string; port?: number };
  /** The largest body accepted, in bytes. Default 1 MiB. */
  maxBodyBytes?: number;
  /** Sources by id: the `<id>` in `/events/<id>`. Only the operator adds one. */
  sources?: Record<string, EventSourceConfig>;
}

/**
 * One plugin's settings: whether it runs, its own configuration, and the
 * per-agent overrides beneath it.
 *
 * Typed as an open object because the keys belong to the plugin, not to
 * this file — the daemon validates them against the manifest's own schema
 * at load time, which is the only place that knows what `roots` means.
 * What this package owns is the three keys the *host* reads.
 */
export interface PluginConfigBlock extends JsonObject {
  /** Default true: a listed plugin runs unless it says otherwise. */
  enabled?: boolean;
  /**
   * Per-agent settings, keyed by agent id, over the defaults above them.
   * The same shape `approvals` already carries — and it matters more here,
   * because for a plugin like `tool-fs` these values are an access boundary
   * between agents rather than a preference.
   */
  agents?: JsonObject;
  /**
   * The operator's per-tool risk word, tool name to `safe`/`gated`/
   * `dangerous`, replacing the manifest's declaration for that name.
   * Host-owned and applied by the registration view — the plugin's code
   * never sees it — because a risk that *lowers* must come from the
   * trusted config, not from the code being judged. Validated against the
   * manifest at load, in `@stratusagent/plugins`.
   */
  toolRisks?: JsonObject;
}

/**
 * The `plugins` block of ~/.stratus/config.json, keyed by **package name**.
 *
 * By package because a plugin's identity is its package, and because a
 * plugin may contribute more than tools — a block keyed by toolset has
 * nowhere to put one that adds a channel and a memory store.
 *
 * Read only from a **trusted** config, and this is the sharpest case of
 * that rule rather than another instance of it: a plugin runs in-process
 * with the daemon, so a list an auto-discovered project-local
 * `stratus.config.json` could write is a list of code a cloned repository
 * gets to execute.
 */
export type PluginsConfig = Record<string, PluginConfigBlock>;

export interface StratusConfigFile {
  provider?: StratusProviderName;
  model?: string;
  baseUrl?: string;
  apiKeyEnv?: string;
  systemPrompt?: string;
  /** Path to a soul file: a leading `~` is the home directory, anything else relative is resolved against the working directory. */
  soul?: string;
  /** Model to retry with when the default model errors mid-run. */
  fallbackModel?: string;
  /** Provider serving the fallback model. Defaults to the main provider. */
  fallbackProvider?: StratusProviderName;
  /** Base URL for an openai-compatible fallback (e.g. a local model). */
  fallbackBaseUrl?: string;
  /**
   * Mark the stable head of each Anthropic request cacheable. Default true.
   * Turn it off for a fleet whose agents take one turn per burst and never
   * read a cached prefix back — there, the write premium is a pure surcharge.
   */
  promptCache?: boolean;
  /** Cache entry lifetime: '5m' (default) or '1h'. */
  promptCacheTtl?: '5m' | '1h';
  /**
   * The per-turn output cap sent to Anthropic. Default 16000.
   *
   * The API requires one, and it is not a budget — nothing is spent for
   * being allowed. It exists here because the provider takes arbitrary
   * model names and a `baseUrl` that may point at a proxy, so the
   * daemon-wide default cannot be right for every model an operator might
   * name: one whose ceiling is below the default would have every request
   * refused before generating, with no way to say otherwise.
   *
   * Raising it past roughly 20000 only works where the request streams —
   * the SDK refuses a non-streaming call whose cap puts its estimated
   * duration past ten minutes. `stratus serve` streams; `stratus run` does
   * not always.
   */
  maxTokens?: number;
  /**
   * Whether an OpenAI-compatible model takes images. Default true; set
   * false for a text-only model (a local runtime, usually), which would
   * otherwise reject every turn of a session an image was sent to.
   */
  vision?: boolean;
  /**
   * The language every agent writes in, as a tag (`en-GB`). Default
   * `en-US` (`DEFAULT_LANGUAGE` in core). A soul's `language:` outranks it
   * for that agent. Allowed in a project-local config: it changes how the
   * agent writes, nothing it may do, and the loader accepts only a tag.
   */
  language?: string;
  /** Unattended-approval policy for `stratus serve`. */
  approvals?: ApprovalsConfig;
  /** Which channel senders are each agent's operator. Trusted configs only. */
  principals?: PrincipalsConfig;
  /** How agents present themselves in Slack. Trusted configs only. */
  slack?: SlackConfig;
  /** Control API binding for `stratus serve`. */
  api?: ApiConfig;
  /** The events listener for `stratus serve`. Trusted configs only. */
  events?: EventsConfig;
  /** Plugins to load, keyed by package name. Trusted configs only. */
  plugins?: PluginsConfig;
  /**
   * Which executor runs tool calls: `local` (the default), or the name a
   * plugin registered. Trusted configs only — an executor is where an
   * agent's commands run, and a cloned repository must not be able to
   * swap a sandbox for the host.
   */
  executor?: string;
  /**
   * Which store backs agent memory: `file` (the default), or the name a
   * plugin registered. Trusted configs only, for the same reason.
   */
  memoryStore?: string;
  /**
   * How many tool turns one dispatched turn may take before it wraps up
   * with a summary. Default 40 (`DEFAULT_MAX_TURNS` in core).
   *
   * The daemon had no way to say this: `--max-turns` reaches `stratus
   * run` only, so every Slack message, scheduled firing, and control-API
   * turn was held to the built-in 8 with no override anywhere. A task
   * needing nine tool calls failed on the ninth — after doing the work of
   * the first eight, and with no partial answer, because the ceiling is
   * checked before the provider call rather than after it.
   *
   * **Trusted configs only.** This is a runaway *and cost* guard, so both
   * directions are a decision a cloned repository must not get to make:
   * raising it spends the operator's tokens, and lowering it to 1 leaves
   * an agent on a kernel-driven provider unable to use a tool at all —
   * the first provider call is allowed, the one that would read the
   * tool's result is not. The harness runtimes (`codex`, `claude-code`)
   * take the same number as their own inner budget, so there a low
   * ceiling truncates the work rather than failing the turn. An
   * untrusted config naming it falls through to the global file, as
   * `executor` and `principals` do.
   */
  maxTurns?: number;
  /**
   * Per-agent budgets replacing `maxTurns` for one agent's messages, keyed by
   * agent id: `{ "atlas": 300 }`. Trusted config only, like `maxTurns`.
   */
  agentMaxTurns?: Record<string, number>;
  /**
   * The longest one turn may run, in minutes, before it is stopped and
   * fails saying so: wall clock, not counting time spent waiting on a
   * person's approval. A background task is one worker turn, so it is the
   * task's limit too. 0 means no limit. Default 120. Trusted config only,
   * like `maxTurns`: raising it lets a turn spend longer, and lowering it
   * cuts off the operator's own agents.
   */
  turnMinutes?: number;
  /**
   * Per-agent replacements for `turnMinutes`, keyed by agent id:
   * `{ "atlas": 240 }`, 0 for no limit on that agent. Trusted config only.
   */
  agentTurnMinutes?: Record<string, number>;
  /**
   * Agents that keep working past their budget instead of wrapping up,
   * keyed by agent id: `true` with no cap, a number for that many extra
   * allowances per message. Off for any agent not listed. Trusted config
   * only, like `maxTurns`: it spends the operator's tokens.
   */
  autoContinue?: Record<string, true | number>;
  /**
   * How many of one agent's schedules may run a firing at once, keyed by
   * agent id: `{ "atlas": 2 }`. 1 for any agent not listed. One schedule
   * still never overlaps itself, and event triggers keep their own cap.
   * Trusted config only, like `maxTurns`: it spends the operator's tokens.
   */
  concurrentScheduledTurns?: Record<string, number>;
  /**
   * Background tasks (`agent.delegate` with `background: true`). `enabled`
   * turns starting them on or off; `maxRunningPerAgent` raises or lowers
   * how many one agent may have running at once, keyed by agent id:
   * `{ "atlas": 5 }`, 3 for any agent not listed. Trusted config only, like
   * `maxTurns`: a task is unattended work that spends the operator's tokens.
   */
  tasks?: TasksConfig;
}

/** The `tasks` block of a config file. */
export interface TasksConfig {
  enabled?: boolean;
  maxRunningPerAgent?: Record<string, number>;
}

/** A resolved, ready-to-run fallback model (always a real provider). */
export interface FallbackRuntime {
  provider: 'anthropic' | 'openai' | 'codex' | 'chatgpt' | RegisteredProviderName;
  model: string;
  baseUrl?: string;
  apiKey?: string;
  authToken?: string;
  /** See the anthropic runtime variant: whose own sign-in `authToken` is. */
  agentSignIn?: string;
  /**
   * The Agent SDK transport for a *subscription* fallback, which a primary
   * cannot always supply. A fallback inherits `fetch` from its primary
   * because both provider variants carry one — but `queryFn` exists only
   * on the Anthropic variant, so an OpenAI primary with a subscription
   * fallback has nothing to inherit and no other way to say it. Without
   * this, that configuration reaches the real Agent SDK the moment the
   * primary fails.
   */
  queryFn?: ClaudeCodeTransport;
  /**
   * The codex harness transport for a codex fallback — `queryFn`'s
   * counterpart, for the same reason: no other primary carries one.
   */
  codexRunTurn?: CodexTransport;
  /**
   * A codex fallback with no key runs on the machine's own `codex login`
   * sign-in. Recorded explicitly (from the stored subscription marker)
   * because "no key" alone must not count as a working sign-in — a
   * fallback without one is skipped, not discovered broken mid-rescue.
   */
  codexSubscription?: true;
  /**
   * Where a chatgpt fallback's sign-in is kept. Set only when the file held
   * one at resolution: like a codex fallback without its marker, one with
   * none is skipped rather than discovered signed out mid-rescue.
   */
  signIn?: ChatGPTSignInLocation;
  /**
   * The primary's caching settings, carried so an Anthropic fallback honors
   * them too. Without this an operator who turned caching off would still
   * pay the write surcharge on every rescued turn — the one setting whose
   * whole purpose is not paying it.
   */
  promptCache?: boolean;
  promptCacheTtl?: '5m' | '1h';
  /**
   * The agent's effort (its soul's `effort:`), carried so an Anthropic
   * fallback works at the level the agent was configured for, lowered to
   * what the fallback model takes. Set only on an Anthropic fallback.
   */
  effort?: EffortLevel;
  /**
   * The daemon's `maxTokens`, carried for the same reason as the caching
   * settings and more sharply: the setting exists because a model or proxy
   * may have a ceiling below the default, and a fallback is just another
   * model that might. Left behind, an Anthropic fallback is built on the
   * default and fails every request the moment it takes over — the exact
   * compatibility problem the option was added to solve, deferred to the
   * worst moment to meet it.
   */
  maxTokens?: number;
  /**
   * The daemon's `vision` setting, carried to an OpenAI-compatible fallback
   * for the same reason as the caching settings above: a session that has
   * gone fallback-sticky replays its images to the fallback, and a
   * text-only one would reject every turn from then on.
   */
  vision?: boolean;
}

/**
 * What an auto-discovered project-local config asked for and was refused.
 * Recorded rather than warned about at resolution time, because nothing is
 * logging yet when a run resolves; the CLI prints it once the run starts.
 */
export interface IgnoredUntrustedConfig {
  path: string;
  keys: Array<'soul' | 'systemPrompt'>;
}

type RuntimeConfigVariant =
  | { provider: 'demo'; soul?: ParsedSoul; soulPath?: string }
  | {
      provider: 'openai';
      model: string;
      baseUrl: string;
      apiKey: string;
      systemPrompt?: string;
      fetch?: typeof fetch;
      /** See StratusConfigFile.vision. Absent means the adapter's default (true). */
      vision?: boolean;
      soul?: ParsedSoul;
      /** Absolute path the soul was loaded from, for callers that re-read it. */
      soulPath?: string;
      /**
       * The environment variable the API key came from, when it came from
       * the environment rather than the credential store. Callers report
       * it verbatim — guessing the name gets it wrong whenever a custom
       * variable or the legacy prefix supplied the key.
       */
      apiKeyEnvVar?: string;
      fallback?: FallbackRuntime;
    }
  | {
      provider: 'anthropic';
      model: string;
      baseUrl?: string;
      apiKey?: string;
      /** Claude subscription auth (Claude Code setup token). */
      authToken?: string;
      /**
       * Set when `authToken` is this agent's own sign-in
       * (`agentSignIns.<id>.anthropic`) rather than the shared one: the
       * agent id it belongs to. Reported by diagnostics and named in an
       * authentication failure, so a rejected token points at the entry to
       * replace instead of at `stratus setup`. Never a secret.
       */
      agentSignIn?: string;
      /** See StratusConfigFile.maxTokens. Absent means the adapter's default. */
      maxTokens?: number;
      systemPrompt?: string;
      fetch?: typeof fetch;
      /**
       * The subscription path's transport seam, and the counterpart to
       * `fetch` above: this variant serves both Anthropic modes, and an
       * API key reaches the wire through `fetch` while a subscription
       * token reaches it through the Agent SDK's `query`. Without both,
       * only half of what this config can select is reachable from a
       * test.
       */
      queryFn?: ClaudeCodeTransport;
      /** See StratusConfigFile.promptCache. Absent means the adapter's default (on). */
      promptCache?: boolean;
      /** See StratusConfigFile.promptCacheTtl. Absent means the adapter's default ('5m'). */
      promptCacheTtl?: '5m' | '1h';
      /**
       * The soul's `effort:`, as configured. Each provider lowers it to what
       * its model takes (`resolveEffort`); absent sends nothing. A
       * provider-construction input, so it is part of the gateway's
       * runner key and a changed effort builds a new provider.
       */
      effort?: EffortLevel;
      soul?: ParsedSoul;
      /** Absolute path the soul was loaded from, for callers that re-read it. */
      soulPath?: string;
      /** See the openai variant — the variable that supplied the key. */
      apiKeyEnvVar?: string;
      fallback?: FallbackRuntime;
    }
  | {
      provider: 'codex';
      model: string;
      /**
       * OpenAI API key for metered billing, handed to the codex harness.
       * Absent means the machine's own `codex login` (ChatGPT) sign-in
       * serves the run — the harness holds those tokens itself, under
       * ~/.codex, and Stratus never reads them.
       */
      apiKey?: string;
      systemPrompt?: string;
      /**
       * Not consumed by the harness itself (codex owns its transport);
       * carried so a cross-provider fallback still inherits the
       * environment's pinned fetch.
       */
      fetch?: typeof fetch;
      /**
       * The harness transport seam — this provider's counterpart to the
       * anthropic variant's `queryFn`. Without it a codex config is the
       * one runtime a test cannot drive.
       */
      codexRunTurn?: CodexTransport;
      soul?: ParsedSoul;
      /** Absolute path the soul was loaded from, for callers that re-read it. */
      soulPath?: string;
      /** See the openai variant — the variable that supplied the key. */
      apiKeyEnvVar?: string;
      fallback?: FallbackRuntime;
    }
  | {
      provider: 'chatgpt';
      model: string;
      /**
       * Where the install's ChatGPT sign-in is kept. Paths, not tokens: the
       * provider reads the tokens on each request and refreshes them in that
       * file, so a refresh never changes this config or the runner built
       * from it. No key and no endpoint ride here: a ChatGPT sign-in is sent
       * only to OpenAI.
       */
      signIn: ChatGPTSignInLocation;
      systemPrompt?: string;
      /** The transport seam, as on the openai variant: the Responses calls and the sign-in's own. */
      fetch?: typeof fetch;
      soul?: ParsedSoul;
      /** Absolute path the soul was loaded from, for callers that re-read it. */
      soulPath?: string;
      fallback?: FallbackRuntime;
    }
  | {
      /**
       * A provider a plugin registered. No key, endpoint, or transport
       * rides here: a contributed provider takes its settings from its own
       * config block and its credentials through the manifest-bound
       * resolver, so resolution has nothing to select for it but the model
       * — which it may leave unset, in which case the provider's own
       * default serves.
       */
      provider: RegisteredProviderName;
      model?: string;
      systemPrompt?: string;
      /** Carried so a built-in fallback behind a contributed primary inherits the pinned transport. */
      fetch?: typeof fetch;
      soul?: ParsedSoul;
      soulPath?: string;
      fallback?: FallbackRuntime;
    };

export type RuntimeConfig = RuntimeConfigVariant & {
  ignoredFromUntrustedConfig?: IgnoredUntrustedConfig;
  /**
   * Set when nothing chose a provider and the run took the only provider
   * with a stored sign-in. Hosts say so once, since no setting names it.
   */
  inferredProvider?: CredentialProviderName | 'chatgpt';
  /**
   * The language the run writes in: the soul's `language:`, then the config
   * file's `language`. Absent means neither set one, and the prompt uses
   * `DEFAULT_LANGUAGE`. Resolved here so no host decides between the two.
   */
  language?: string;
};

/**
 * A runtime served by a built-in provider that carries a sign-in of its
 * own — every variant but `demo`, a plugin's, and `chatgpt`, whose sign-in
 * is a file of its own rather than a key or token on the config. What the
 * surfaces that explain credentials (`doctor`, the control API's credential
 * source, the override warning) narrow on, so a contributed provider reads
 * as "its plugin's business" there rather than as a missing key.
 */
export type SignedInRuntimeConfig = Extract<RuntimeConfig, { provider: CredentialProviderName }>;

export const isSignedInRuntime = (config: RuntimeConfig): config is SignedInRuntimeConfig =>
  isBuiltinProviderName(config.provider) && config.provider !== 'demo' && config.provider !== 'chatgpt';

/**
 * The keys a runtime resolved, its fallback's included, wherever they came
 * from (the environment, most often, when they are in no file). Part of
 * what a host masks a failure's text against (`failureSecrets`): the API
 * adapters strip their own key from what they throw, but the codex adapter
 * hands its key to the transport and does not, and one provider's error can
 * quote another's key.
 */
export const runtimeKeyValues = (config: RuntimeConfig): string[] => {
  const held = config as { apiKey?: unknown; authToken?: unknown; fallback?: { apiKey?: unknown; authToken?: unknown } };
  return [held.apiKey, held.authToken, held.fallback?.apiKey, held.fallback?.authToken]
    .filter((value): value is string => typeof value === 'string' && value !== '');
};

/**
 * The provider/model/config selection for one run — the subset of a CLI
 * command (or a gateway dispatch) that config resolution cares about.
 */
export interface RuntimeSelection {
  provider?: StratusProviderName;
  model?: string;
  baseUrl?: string;
  configPath?: string;
  /** Path to a soul file defining the agent to run as. */
  soul?: string;
  /**
   * An already-parsed soul used verbatim instead of loading any file —
   * for callers serving from a cache while the backing file is
   * unreadable. Outranks soul paths and the config file's default soul,
   * so no other agent's soul can substitute its pins. Pass null to
   * resolve with no soul at all (a soul-less agent must not inherit the
   * config file's default soul either).
   */
  presetSoul?: ParsedSoul | null;
  /**
   * An already-loaded config snapshot used instead of reading any file —
   * for long-running callers serving the last known-good config while
   * the file on disk is temporarily broken. Carries the trust flag (and
   * path, for messages) the snapshot was loaded with; an empty config
   * ({ config: {}, trusted: true }) resolves as if no file existed.
   */
  presetConfig?: { config: StratusConfigFile; trusted: boolean; path?: string };
}
