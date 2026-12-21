# @stratusagent/provider-anthropic

The Claude provider for [Stratus Agent](https://github.com/stratuslabs/agent), built on the official `@anthropic-ai/sdk`.

- **Multi-turn tool calling** — advertises kernel tools with wire-safe names, parses `tool_use` blocks, and replays results as `tool_result` blocks.
- **Persona and memory** — the agent's identity and long-term memory are rendered as the system prompt, so an agent is the same person on every provider.
- **Adaptive thinking, handled correctly** — `claude-opus-5-5` (the default) thinks adaptively; the thinking blocks that precede tool calls are persisted in session metadata and replayed verbatim, surviving tool waits, provider restarts, and resuming a session in another process. Use `redactAnthropicRawTurns(session)` before showing a session to people — replay state is never meant to be displayed.
- **Preserved thinking** — Claude Fable 5.2 and 5.1, Mythos 5.2 and 5.1, Opus 5.6 and 5.5, Sonnet 5.6 and 5.5, and Haiku 5.5 bind each thinking block to the conversation before it, and an edited history can be a 400 (on Fable 5.2, Mythos 5.2, Mythos 5.1, Opus 5.6 and Sonnet 5.6 it always is). On those models the provider keeps memory in the system block (which changes only when a memory does) instead of the tail, and asks the API to drop a mismatched block rather than refuse the request (`thinking-binding-controls-2026-08-01`, `drop_block`). All but Haiku 5.5 always think, so `thinking: 'disabled'` is refused for them when the provider is created; Haiku 5.5 takes it at `high` effort or below, and is then sent no block binding. A model not on that list yet that answers with the 400 saying a block "is bound to a different conversation" is moved onto the same handling: the request is sent once more with `drop_block`, and the provider keeps sending it, with memory in the system block, from then on. With `thinking: 'disabled'` that 400 is passed on, since the setting needs thinking on.
- **Auth** — an Anthropic API key (`apiKey`), or an OAuth bearer token (`authToken`). Note: Claude Pro/Max setup tokens are only honored by Anthropic inside the Claude Code harness, so they do not work against the raw Messages API this provider calls — for subscription-billed runs use `@stratusagent/provider-claude-code`, which the Stratus CLI selects automatically for subscription sign-ins.

## Usage

```ts
import { createAnthropicProvider } from '@stratusagent/provider-anthropic';

const provider = createAnthropicProvider({
  apiKey: process.env.ANTHROPIC_API_KEY,
  model: 'claude-opus-5-5',                  // default
});
```

Pass the provider to `AgentRunner` from `@stratusagent/core` and it handles the loop: tools are executed locally and results are fed back to Claude until the model answers in plain text.

Options: `model`, `maxTokens` (default 16000, or 64000 when streaming at `xhigh` or `max` effort), `systemPrompt`, `baseUrl`, `thinking: 'disabled'`, and an injectable `fetch` for tests.

A turn that hits `maxTokens` before the model finished is **refused, not
returned**: the reply would be a fragment, and a fragment delivered as an
answer reads exactly like a complete one. The error names the cap that was
in force. Raising `maxTokens` past roughly 20k only works on the streaming
path — the Anthropic SDK refuses a non-streaming request whose cap puts its
estimated duration past ten minutes. `stratus serve` streams; a host
calling `generate` with no `onDelta` does not.

Because this adapter accepts any model name and any `baseUrl`, no default
is right for every endpoint: one whose own ceiling is below 16000 would
have every request refused before generating. Operators set
[`maxTokens`](../../docs/reference/config.md#how-long-an-answer-may-be) in
the config file for that case.

Most users won't wire this directly — `@stratusagent/cli` sets it up from a menu: `npm i -g @stratusagent/cli && stratus setup`.
