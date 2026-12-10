# @stratusagent/core

The Stratus Agent kernel: contracts for sessions, providers, tools, agents, memory, credentials, and events, plus a minimal multi-turn orchestration runtime (`AgentRunner`) with in-memory defaults.

Providers, executors, transports, and UIs live in separate packages — core stays small, dependency-light, and platform-agnostic. What those packages build against is here: the channel contract a transport implements (`ChannelAdapter`, `channelSessionKey`, the sender policy) and the executor helpers (`successResult`, `failureResult`, `createDirectExecutor`), formerly the separate packages `@stratusagent/channels` and `@stratusagent/executors`.

## Secrets in failure text

A provider, harness or plugin error can quote a secret. `AgentRunner` masks a failed turn's error, the error text it records on the session and its `session.failed` event against the values its `failureSecrets(session)` option returns, each replaced by `[redacted]`. Core can't know an embedder's secrets, so a host that leaves the option out gets no masking beyond what providers do themselves (the Anthropic and OpenAI adapters strip their own key; the codex adapter does not). Return every secret the host holds, not only the failing agent's: what an error quotes isn't limited to what that agent can reach. The Stratus CLI and daemon return the runtime's resolved keys, every value in the credentials file and what the agent's listed credentials resolve to (`runtimeKeyValues`, `storedSecretValues` and `credentialValuesFor` in `@stratusagent/state`). It's called per failure, so a rotated key is covered. If it rejects, the failure goes out unmasked rather than not at all.

See the [repository README](https://github.com/stratuslabs/agent) for the full picture.
