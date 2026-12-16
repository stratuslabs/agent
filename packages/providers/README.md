# @stratusagent/providers

Reusable provider-side utilities for Stratus Agent.

This package stays outside `@stratusagent/core` and focuses on small helpers for building, testing, and composing provider implementations without pulling vendor SDKs into the kernel.

## Included

- response builders and normalization helpers
- a lightweight provider registry
- deterministic static providers for local development
- deterministic scripted providers for tests and scenario playback
- an OpenAI-compatible chat-completions adapter for real provider wiring. Like the official SDKs, it sends a request again, at most twice, after a 408, 409, 429 or 5xx or a dropped connection, waiting out a `retry-after` of up to 60 seconds (a longer one fails the call at once)
- an OpenAI Responses adapter (`createOpenAIResponsesProvider`): streamed, stateless (`store: false`, the whole transcript each request), with tool calls, images and usage. `provider: chatgpt` runs on it, through `@stratusagent/provider-chatgpt`

## Example

```ts
import {
  createOpenAICompatibleProvider,
  createProviderRegistry,
  defineScriptedProvider,
  defineStaticProvider,
} from '@stratusagent/providers';

const fallback = defineStaticProvider({
  name: 'fallback',
  response: 'Hello from a fixture provider.',
});

const scripted = defineScriptedProvider({
  name: 'scripted',
  steps: [
    'Need tool output',
    [
      {
        type: 'tool-call',
        call: { id: 'call-1', toolName: 'echo', input: { value: 'hi' } },
      },
      'Done',
    ],
  ],
});

const realProvider = createOpenAICompatibleProvider({
  model: 'gpt-4.1-mini',
  apiKey: process.env.OPENAI_API_KEY ?? '',
});

const registry = createProviderRegistry([fallback, scripted, realProvider]);
const provider = registry.require('scripted');
```
