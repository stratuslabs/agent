import test from 'node:test';
import assert from 'node:assert/strict';

import {
  ContextOverflowError,
  renderToolResultContent,
  sentAtMark,
  type ImageAttachment,
  type ProviderCallUsage,
  type ProviderDelta,
  type ProviderRequest,
  type ToolResult,
} from '@stratusagent/core';
import { ResponsesApiError, createOpenAIResponsesProvider } from '../src/index.ts';

// Every fixture message was sent in this one minute, so the time the
// newest message carries (`sentAtMark`) can be written into what a test
// expects.
const SENT = '2026-12-10T10:15:00.000Z';
const MARK = sentAtMark(SENT);

const now = SENT;

const requestWith = (messages: ProviderRequest['session']['messages']): ProviderRequest => ({
  session: {
    id: 'session-1',
    agent: { id: 'agent-1', name: 'Kernel' },
    status: 'running',
    messages,
    createdAt: now,
    updatedAt: now,
  },
});

const sayHello = (): ProviderRequest =>
  requestWith([{ id: 'session-1:user:1', role: 'user', content: 'Say hello', createdAt: now }]);

const encoder = new TextEncoder();

/**
 * A `text/event-stream` body as the API sends it, cut into `chunkSize`-byte
 * pieces so the reader meets events, lines and line endings split across
 * reads.
 */
const sseBody = (events: readonly object[], { chunkSize, lineEnd = '\n' }: { chunkSize?: number; lineEnd?: string } = {}): Uint8Array[] => {
  const text = events
    .map((event) => `event: ${(event as { type: string }).type}${lineEnd}data: ${JSON.stringify(event)}${lineEnd}${lineEnd}`)
    .join('');
  const bytes = encoder.encode(text);
  const size = chunkSize ?? bytes.length;
  const chunks: Uint8Array[] = [];
  for (let start = 0; start < bytes.length; start += size) {
    chunks.push(bytes.slice(start, start + size));
  }
  return chunks;
};

const sseResponse = (events: readonly object[], options?: { chunkSize?: number; lineEnd?: string }): Response => {
  const chunks = sseBody(events, options);
  return new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(chunk);
      }
      controller.close();
    },
  }), { status: 200, headers: { 'content-type': 'text/event-stream' } });
};

const jsonResponse = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

interface Captured {
  url: string;
  init: RequestInit;
  body: Record<string, unknown>;
}

const fakeFetch = (respond: (call: number, init: RequestInit) => Response | Promise<Response>) => {
  const calls: Captured[] = [];
  const fetch = (async (url: string | URL | Request, init: RequestInit = {}) => {
    calls.push({ url: String(url), init, body: JSON.parse(String(init.body)) as Record<string, unknown> });
    return respond(calls.length, init);
  }) as typeof globalThis.fetch;
  return { calls, fetch };
};

const outputMessage = (text: string, id = 'msg_1') => ({
  id,
  type: 'message',
  role: 'assistant',
  status: 'completed',
  content: [{ type: 'output_text', text, annotations: [] }],
});

const terminal = (type: string, fields: Record<string, unknown>) => ({
  type,
  sequence_number: 99,
  response: { id: 'resp_1', object: 'response', model: 'gpt-test-2026', output: [], ...fields },
});

const USAGE = {
  input_tokens: 100,
  input_tokens_details: { cached_tokens: 40, cache_write_tokens: 10 },
  output_tokens: 7,
  output_tokens_details: { reasoning_tokens: 2 },
  total_tokens: 107,
};

const EXPECTED_USAGE: ProviderCallUsage = {
  provider: 'openai',
  model: 'gpt-test-2026',
  inputTokens: 50,
  outputTokens: 7,
  cacheReadTokens: 40,
  cacheWriteTokens: 10,
};

const png = (data: string, name?: string): ImageAttachment => ({ mediaType: 'image/png', data, ...(name ? { name } : {}) });

test('the Responses transport streams text and sends the whole history statelessly', async () => {
  const { calls, fetch } = fakeFetch(() => sseResponse([
    { type: 'response.created', sequence_number: 0, response: { id: 'resp_1', status: 'in_progress', output: [] } },
    { type: 'response.output_item.added', output_index: 0, item: { id: 'rs_1', type: 'reasoning', summary: [] } },
    { type: 'response.reasoning_summary_text.delta', item_id: 'rs_1', output_index: 0, summary_index: 0, delta: 'Thinking' },
    { type: 'response.output_item.added', output_index: 1, item: { id: 'msg_1', type: 'message', role: 'assistant', content: [] } },
    { type: 'response.output_text.delta', item_id: 'msg_1', output_index: 1, content_index: 0, delta: 'Hé' },
    { type: 'response.output_text.delta', item_id: 'msg_1', output_index: 1, content_index: 0, delta: 'llo' },
    { type: 'response.output_item.done', output_index: 1, item: outputMessage('Héllo') },
    // The final event's `output` left empty: the items already arrived one
    // by one, and a backend that does not repeat them must still work.
    terminal('response.completed', { status: 'completed', usage: USAGE }),
    // One byte a read: every `\r\n` and the two bytes of `é` arrive split.
  ], { chunkSize: 1, lineEnd: '\r\n' }));

  const provider = createOpenAIResponsesProvider({ model: 'gpt-test', apiKey: 'sk-test', systemPrompt: 'You are terse.', fetch });
  const deltas: ProviderDelta[] = [];
  const usages: ProviderCallUsage[] = [];
  const result = await provider.generate({
    ...sayHello(),
    onDelta: (delta) => {
      deltas.push(delta);
    },
    onUsage: (usage) => {
      usages.push(usage);
    },
  });

  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.url, 'https://api.openai.com/v1/responses');
  const headers = calls[0]?.init.headers as Record<string, string>;
  assert.equal(headers.authorization, 'Bearer sk-test');
  assert.equal(headers.accept, 'text/event-stream');
  const body = calls[0]?.body ?? {};
  assert.equal(body.model, 'gpt-test');
  assert.equal(body.stream, true);
  assert.equal(body.store, false);
  assert.match(String(body.instructions), /You are terse\./);
  assert.deepEqual(body.input, [{ role: 'user', content: `${MARK}\nSay hello` }]);
  assert.equal('tools' in body, false);
  assert.equal('tool_choice' in body, false);

  assert.deepEqual(deltas, [
    { type: 'thinking' },
    { type: 'thinking' },
    { type: 'text', text: 'Hé' },
    { type: 'text', text: 'llo' },
  ]);
  assert.deepEqual(result.parts, [{ type: 'text', text: 'Héllo' }]);
  assert.deepEqual(usages, [EXPECTED_USAGE]);
  assert.deepEqual(result.usage, EXPECTED_USAGE);
});

test('an event over several data lines is read as one, wherever the reads cut it', async () => {
  const output = JSON.stringify([outputMessage('Hi')]);
  const raw = ': keep-alive\r\n\r\n'
    + 'event: response.completed\r\n'
    + 'data: {"type":"response.completed",\r\n'
    + `data: "response":{"status":"completed","output":${output}}}\r\n\r\n`;
  const bytes = encoder.encode(raw);
  const { fetch } = fakeFetch(() => new Response(new ReadableStream<Uint8Array>({
    start(stream) {
      for (const byte of bytes) {
        stream.enqueue(Uint8Array.of(byte));
      }
      stream.close();
    },
  }), { status: 200 }));
  const provider = createOpenAIResponsesProvider({ model: 'gpt-test', apiKey: 'sk-test', fetch });

  const result = await provider.generate(sayHello());

  assert.deepEqual(result.parts, [{ type: 'text', text: 'Hi' }]);
});

test('tool calls go out by wire name, stream as fragments, and come back by registry name', async () => {
  const call = { id: 'fc_1', type: 'function_call', call_id: 'call_1', name: 'demo_echo', arguments: '{"text":"hi"}', status: 'completed' };
  const { calls, fetch } = fakeFetch(() => sseResponse([
    { type: 'response.output_item.added', output_index: 0, item: { ...call, arguments: '', status: 'in_progress' } },
    { type: 'response.function_call_arguments.delta', item_id: 'fc_1', output_index: 0, delta: '{"text":' },
    { type: 'response.function_call_arguments.delta', item_id: 'fc_1', output_index: 0, delta: '"hi"}' },
    { type: 'response.function_call_arguments.done', item_id: 'fc_1', output_index: 0, arguments: '{"text":"hi"}' },
    { type: 'response.output_item.done', output_index: 0, item: call },
    terminal('response.completed', { status: 'completed', output: [call] }),
  ]));
  const provider = createOpenAIResponsesProvider({ model: 'gpt-test', apiKey: 'sk-test', fetch });
  const tools = [{ name: 'demo.echo', description: 'Echo text', parameters: { type: 'object', properties: { text: { type: 'string' } } } }];
  const deltas: ProviderDelta[] = [];

  const result = await provider.generate({ ...sayHello(), tools, onDelta: (delta) => { deltas.push(delta); } });

  assert.deepEqual(calls[0]?.body.tools, [
    { type: 'function', name: 'demo_echo', description: 'Echo text', parameters: tools[0]?.parameters },
  ]);
  assert.deepEqual(deltas, [
    { type: 'tool-call', toolName: 'demo.echo' },
    { type: 'tool-call', toolName: 'demo.echo', inputFragment: '{"text":' },
    { type: 'tool-call', toolName: 'demo.echo', inputFragment: '"hi"}' },
  ]);
  // Taken once, though the item arrived both on its own and in the final event.
  assert.deepEqual(result.parts, [
    { type: 'tool-call', call: { id: 'call_1', toolName: 'demo.echo', input: { text: 'hi' } } },
  ]);

  // The wrap-up turn keeps the tools declared and asks for words.
  await provider.generate({ ...sayHello(), tools, toolChoice: 'none' });
  assert.equal(calls[1]?.body.tool_choice, 'none');
  assert.equal((calls[1]?.body.tools as unknown[]).length, 1);
});

test('the same tools go out as the same bytes, whatever order the registry lists them in', async () => {
  // See the chat-completions test of the same name: a reshuffled tool list
  // makes the prompt cache miss from the first tool on.
  const call = { id: 'fc_1', type: 'function_call', call_id: 'call_1', name: 'demo_echo_2', arguments: '{}', status: 'completed' };
  const { calls, fetch } = fakeFetch(() => sseResponse([terminal('response.completed', { status: 'completed', output: [call] })]));
  const tool = (name: string) => ({ name, description: `The ${name} tool.` });
  const orders = [['shell.run', 'demo/echo', 'fs.read', 'demo.echo'], ['demo.echo', 'fs.read', 'shell.run', 'demo/echo']];

  for (const toolNamespace of [undefined, { name: 'stratus', description: 'Stratus tools.' }]) {
    const provider = createOpenAIResponsesProvider({ model: 'gpt-test', apiKey: 'sk-test', fetch, ...(toolNamespace ? { toolNamespace } : {}) });
    const sent: string[] = [];
    for (const order of orders) {
      const result = await provider.generate({ ...sayHello(), tools: order.map(tool) });
      sent.push(JSON.stringify(calls.at(-1)?.body.tools));
      assert.deepEqual(result.parts, [{ type: 'tool-call', call: { id: 'call_1', toolName: 'demo/echo', input: {} } }]);
    }
    assert.equal(sent[0], sent[1]);
    const functions = (toolNamespace ? (calls.at(-1)?.body.tools as Array<{ tools: unknown[] }>)[0]?.tools : calls.at(-1)?.body.tools) as Array<{ name: string; description: string }>;
    assert.deepEqual(functions.map((entry) => [entry.name, entry.description]), [
      ['demo_echo', 'The demo.echo tool.'],
      ['demo_echo_2', 'The demo/echo tool.'],
      ['fs_read', 'The fs.read tool.'],
      ['shell_run', 'The shell.run tool.'],
    ]);
  }
});

test('output keeps the model\'s order: words before a call stay before it, separate messages stay apart', async () => {
  const call = { id: 'fc_1', type: 'function_call', call_id: 'call_1', name: 'demo_echo', arguments: '{}', status: 'completed' };
  const { fetch } = fakeFetch(() => sseResponse([terminal('response.completed', {
    status: 'completed',
    output: [outputMessage('Let me check.', 'msg_1'), outputMessage('One moment.', 'msg_2'), call, outputMessage('Asked.', 'msg_3')],
  })]));
  const provider = createOpenAIResponsesProvider({ model: 'gpt-test', apiKey: 'sk-test', fetch });

  const result = await provider.generate({ ...sayHello(), tools: [{ name: 'demo.echo' }] });

  assert.deepEqual(result.parts, [
    { type: 'text', text: 'Let me check.\n\nOne moment.' },
    { type: 'tool-call', call: { id: 'call_1', toolName: 'demo.echo', input: {} } },
    { type: 'text', text: 'Asked.' },
  ]);
});

test('arguments that are not a JSON object fail the turn with the tool named', async () => {
  const call = { id: 'fc_1', type: 'function_call', call_id: 'call_1', name: 'demo_echo', arguments: '{"text":', status: 'completed' };
  const { fetch } = fakeFetch(() => sseResponse([terminal('response.completed', { status: 'completed', output: [call] })]));
  const provider = createOpenAIResponsesProvider({ model: 'gpt-test', apiKey: 'sk-test', fetch });
  await assert.rejects(
    provider.generate({ ...sayHello(), tools: [{ name: 'demo.echo' }] }),
    /invalid arguments for tool demo\.echo/,
  );
});

test('the transcript reaches the wire as Responses items, tool images inside their own output', async () => {
  const result: ToolResult = { callId: 'call_1', toolName: 'demo.echo', ok: true, output: { echoed: 'hi' }, trust: 'agent' };
  const request = requestWith([
    { id: 'm1', role: 'user', content: 'Look at this', images: [png('aGk=', 'one.png')], createdAt: now },
    { id: 'm2', role: 'assistant', content: 'Checking.', createdAt: now },
    { id: 'm3', role: 'assistant', content: '', toolCalls: [{ id: 'call_1', toolName: 'demo.echo', input: { text: 'hi' } }], createdAt: now },
    { id: 'm4', role: 'tool', name: 'demo.echo', content: '', toolResult: result, images: [png('Ymk=')], createdAt: now },
    { id: 'm5', role: 'assistant', content: '', createdAt: now },
    { id: 'm6', role: 'user', content: 'Thanks', createdAt: now },
  ]);
  const { calls, fetch } = fakeFetch(() => sseResponse([
    terminal('response.completed', { status: 'completed', output: [outputMessage('Welcome')] }),
  ]));
  const provider = createOpenAIResponsesProvider({ model: 'gpt-test', apiKey: 'sk-test', fetch });

  const response = await provider.generate({ ...request, tools: [{ name: 'demo.echo' }] });

  assert.deepEqual(response.parts, [{ type: 'text', text: 'Welcome' }]);
  assert.deepEqual(calls[0]?.body.input, [
    {
      role: 'user',
      content: [
        { type: 'input_text', text: `${MARK}\nLook at this` },
        { type: 'input_image', image_url: 'data:image/png;base64,aGk=', detail: 'auto' },
      ],
    },
    { role: 'assistant', content: 'Checking.' },
    { type: 'function_call', call_id: 'call_1', name: 'demo_echo', arguments: '{"text":"hi"}' },
    {
      type: 'function_call_output',
      call_id: 'call_1',
      output: [
        { type: 'input_text', text: renderToolResultContent(result) },
        { type: 'input_image', image_url: 'data:image/png;base64,Ymk=', detail: 'auto' },
      ],
    },
    { role: 'user', content: `${MARK}\nThanks` },
  ]);
});

test('images past the replay budget go as notes, and a 400 blaming an image retries once with none', async () => {
  const older = png('b2xk', 'older.png');
  const newer = png('bmV3', 'newer.png');
  const request = requestWith([
    { id: 'm1', role: 'user', content: 'First', images: [older], createdAt: now },
    { id: 'm2', role: 'assistant', content: 'Seen.', createdAt: now },
    { id: 'm3', role: 'user', content: 'Second', images: [newer], createdAt: now },
  ]);
  const { calls, fetch } = fakeFetch((call) => (call === 1
    ? jsonResponse(400, { error: { message: 'Invalid image data.', type: 'invalid_request_error', code: 'invalid_image' } })
    : sseResponse([terminal('response.completed', { status: 'completed', output: [outputMessage('Fine')] })])));
  const provider = createOpenAIResponsesProvider({ model: 'gpt-test', apiKey: 'sk-test', fetch, imageReplayBudget: { count: 1 } });

  const response = await provider.generate(request);

  assert.deepEqual(response.parts, [{ type: 'text', text: 'Fine' }]);
  assert.equal(calls.length, 2);
  const first = JSON.stringify(calls[0]?.body.input);
  assert.match(first, /bmV3/);
  assert.doesNotMatch(first, /b2xk/);
  assert.match(first, /older\.png/);
  // The refused image is let go of on the session, and the retry sends no
  // image at all: not the refused one, and not the older one its omission
  // made room for.
  assert.equal(newer.omitted, true);
  assert.equal(newer.data, '');
  assert.notEqual(older.omitted, true);
  const second = JSON.stringify(calls[1]?.body.input);
  assert.doesNotMatch(second, /input_image/);
  assert.match(second, /newer\.png/);
});

test('a caller abort mid-stream cancels the request and is not reported as a timeout', async () => {
  const controller = new AbortController();
  let requestSignal: AbortSignal | undefined;
  const { fetch } = fakeFetch((_call, init) => {
    requestSignal = init.signal ?? undefined;
    const [first] = sseBody([{ type: 'response.output_text.delta', item_id: 'msg_1', output_index: 0, content_index: 0, delta: 'Hel' }]);
    return new Response(new ReadableStream<Uint8Array>({
      start(stream) {
        stream.enqueue(first!);
        // As fetch does: the body fails when the request's signal fires.
        init.signal?.addEventListener('abort', () => stream.error(init.signal?.reason), { once: true });
      },
    }), { status: 200 });
  });
  const provider = createOpenAIResponsesProvider({ model: 'gpt-test', apiKey: 'sk-test', fetch });

  await assert.rejects(
    provider.generate({
      ...sayHello(),
      signal: controller.signal,
      onDelta: () => {
        controller.abort();
      },
    }),
    (error: unknown) => error instanceof Error && !/timed out/.test(error.message),
  );
  assert.equal(requestSignal?.aborted, true);
});

test('a stream that goes quiet is bounded by the request timeout', async () => {
  const { fetch } = fakeFetch((_call, init) => new Response(new ReadableStream<Uint8Array>({
    start(stream) {
      // AbortSignal.timeout's own timer is unref'd; this one keeps the
      // event loop alive while the quiet stream waits to be aborted, as a
      // real socket would.
      const keepAlive = setTimeout(() => {}, 60_000);
      init.signal?.addEventListener('abort', () => {
        clearTimeout(keepAlive);
        stream.error(init.signal?.reason);
      }, { once: true });
    },
  }), { status: 200 }));
  const provider = createOpenAIResponsesProvider({ model: 'gpt-test', apiKey: 'sk-test', fetch, requestTimeoutMs: 50 });

  await assert.rejects(provider.generate(sayHello()), /timed out after 50ms/);
});

test('an HTTP error is thrown in the endpoint\'s words with the key redacted', async () => {
  const { fetch } = fakeFetch(() => jsonResponse(401, { error: { message: 'Incorrect API key provided: sk-test-secret.', code: 'invalid_api_key' } }));
  const provider = createOpenAIResponsesProvider({ model: 'gpt-test', apiKey: 'sk-test-secret', fetch });
  await assert.rejects(provider.generate(sayHello()), (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.match(error.message, /Incorrect API key provided/);
    assert.doesNotMatch(error.message, /sk-test-secret/);
    return true;
  });

  const { fetch: gateway } = fakeFetch(() => new Response('Bad gateway', { status: 502 }));
  await assert.rejects(
    createOpenAIResponsesProvider({ model: 'gpt-test', apiKey: 'sk-test', fetch: gateway }).generate(sayHello()),
    /Bad gateway/,
  );

  // JSON that is not an error envelope is shown as it came, not tripped over.
  const { fetch: nullBody } = fakeFetch(() => new Response('null', { status: 500 }));
  await assert.rejects(
    createOpenAIResponsesProvider({ model: 'gpt-test', apiKey: 'sk-test', fetch: nullBody }).generate(sayHello()),
    (error: unknown) => error instanceof Error && !(error instanceof TypeError) && error.message === 'null',
  );
});

test('a refusal or failure carries the endpoint\'s status, code, param and request ID as fields', async () => {
  // Before a stream opens: the status, the error object's code and param,
  // and the request ID header, beside the same words as before.
  const { fetch } = fakeFetch(() => new Response(
    JSON.stringify({ error: { message: 'Usage limit reached.', code: 'subscription_sharing_usage_limit_exceeded', param: null } }),
    { status: 429, headers: { 'content-type': 'application/json', 'x-request-id': 'req_abc123' } },
  ));
  await assert.rejects(
    createOpenAIResponsesProvider({ model: 'gpt-test', apiKey: 'sk-test', fetch }).generate(sayHello()),
    (error: unknown) => {
      assert.ok(error instanceof ResponsesApiError);
      assert.equal(error.message, 'Usage limit reached.');
      assert.equal(error.status, 429);
      assert.equal(error.code, 'subscription_sharing_usage_limit_exceeded');
      assert.equal(error.param, undefined);
      assert.equal(error.requestId, 'req_abc123');
      assert.equal(error.detail, undefined);
      return true;
    },
  );

  // A body without the error object (a direct-admission `{detail}`) still
  // carries its status, and its text as the message.
  const { fetch: admission } = fakeFetch(() => jsonResponse(403, { detail: 'Region not supported.' }));
  await assert.rejects(
    createOpenAIResponsesProvider({ model: 'gpt-test', apiKey: 'sk-test', fetch: admission }).generate(sayHello()),
    (error: unknown) => {
      assert.ok(error instanceof ResponsesApiError);
      assert.equal(error.status, 403);
      assert.equal(error.code, undefined);
      assert.equal(error.detail, 'Region not supported.');
      assert.equal(error.message, '{"detail":"Region not supported."}');
      return true;
    },
  );

  // Beside an error object, a `detail` is not that shape: the error object speaks.
  const { fetch: both } = fakeFetch(() => jsonResponse(403, { error: { message: 'Forbidden.' }, detail: 'Also this.' }));
  await assert.rejects(
    createOpenAIResponsesProvider({ model: 'gpt-test', apiKey: 'sk-test', fetch: both }).generate(sayHello()),
    (error: unknown) => error instanceof ResponsesApiError && error.detail === undefined && error.message === 'Forbidden.',
  );

  // Inside the stream: no status (the response was a 200), the code and
  // param from the event, and the request ID of the response it came on.
  for (const { event, code, param } of [
    {
      event: terminal('response.failed', { status: 'failed', error: { code: 'subscription_sharing_usage_limit_exceeded', message: 'Usage limit reached.' } }),
      code: 'subscription_sharing_usage_limit_exceeded',
      param: undefined,
    },
    {
      event: { type: 'error', sequence_number: 1, code: 'subscription_sharing_unsupported_capability', message: 'Not supported.', param: 'tools[0]' },
      code: 'subscription_sharing_unsupported_capability',
      param: 'tools[0]',
    },
  ]) {
    const { fetch: fetchStreamed } = fakeFetch(() => {
      const response = sseResponse([event]);
      response.headers.set('x-request-id', 'req_stream1');
      return response;
    });
    await assert.rejects(
      createOpenAIResponsesProvider({ model: 'gpt-test', apiKey: 'sk-test', fetch: fetchStreamed }).generate(sayHello()),
      (error: unknown) => {
        assert.ok(error instanceof ResponsesApiError);
        assert.equal(error.status, undefined);
        assert.equal(error.code, code);
        assert.equal(error.param, param);
        assert.equal(error.requestId, 'req_stream1');
        assert.match(error.message, /Provider (stream|response) failed \(subscription_sharing_/);
        return true;
      },
    );
  }
});

test('a transcript past the context window is reported as recoverable', async () => {
  const { fetch } = fakeFetch(() => jsonResponse(400, {
    error: { message: 'Your input exceeds the context window of this model.', type: 'invalid_request_error', code: 'context_length_exceeded' },
  }));
  const provider = createOpenAIResponsesProvider({ model: 'gpt-test', apiKey: 'sk-test', fetch });
  await assert.rejects(provider.generate(sayHello()), ContextOverflowError);

  // The same refusal arriving inside the stream, as a failed response or an
  // error event, by its code only: prose in a stream is not a 400.
  for (const event of [
    terminal('response.failed', { status: 'failed', error: { code: 'context_length_exceeded', message: 'Your input exceeds the context window of this model.' } }),
    { type: 'error', sequence_number: 1, code: 'context_length_exceeded', message: 'Your input exceeds the context window of this model.', param: null },
  ]) {
    const { fetch: streamed } = fakeFetch(() => sseResponse([event]));
    await assert.rejects(
      createOpenAIResponsesProvider({ model: 'gpt-test', apiKey: 'sk-test', fetch: streamed }).generate(sayHello()),
      ContextOverflowError,
    );
  }
});

test('a failed or incomplete response fails the turn and still reports what it cost', async () => {
  const cases: Array<{ events: object[]; error: RegExp; usage: boolean }> = [
    {
      events: [terminal('response.failed', { status: 'failed', error: { code: 'server_error', message: 'The server had an error.' }, usage: USAGE })],
      error: /server_error.*The server had an error\./,
      usage: true,
    },
    {
      events: [
        { type: 'response.output_text.delta', item_id: 'msg_1', output_index: 0, content_index: 0, delta: 'Half a' },
        terminal('response.incomplete', { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, output: [outputMessage('Half a')], usage: USAGE }),
      ],
      error: /output cap/,
      usage: true,
    },
    {
      events: [terminal('response.incomplete', { status: 'incomplete', incomplete_details: { reason: 'content_filter' }, usage: USAGE })],
      error: /content_filter/,
      usage: true,
    },
    {
      events: [{ type: 'error', sequence_number: 1, code: 'rate_limit_exceeded', message: 'Rate limit reached.', param: null }],
      error: /rate_limit_exceeded.*Rate limit reached\./,
      usage: false,
    },
    {
      events: [{ type: 'response.output_text.delta', item_id: 'msg_1', output_index: 0, content_index: 0, delta: 'Hel' }],
      error: /stream ended before the response finished/,
      usage: false,
    },
  ];
  for (const { events, error, usage } of cases) {
    const usages: ProviderCallUsage[] = [];
    const { fetch } = fakeFetch(() => sseResponse(events));
    const provider = createOpenAIResponsesProvider({ model: 'gpt-test', apiKey: 'sk-test', fetch });
    await assert.rejects(provider.generate({ ...sayHello(), onUsage: (counted) => { usages.push(counted); } }), error);
    assert.deepEqual(usages, usage ? [EXPECTED_USAGE] : [], String(error));
  }
});

test('a refusal is reported as one, and an empty answer as a failure', async () => {
  const refusal = { id: 'msg_1', type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'refusal', refusal: 'I can\'t help with that.' }] };
  const { fetch } = fakeFetch(() => sseResponse([terminal('response.completed', { status: 'completed', output: [refusal] })]));
  await assert.rejects(
    createOpenAIResponsesProvider({ model: 'gpt-test', apiKey: 'sk-test', fetch }).generate(sayHello()),
    /refused the request: I can't help with that\./,
  );

  const { fetch: empty } = fakeFetch(() => sseResponse([terminal('response.completed', { status: 'completed', output: [] })]));
  await assert.rejects(
    createOpenAIResponsesProvider({ model: 'gpt-test', apiKey: 'sk-test', fetch: empty }).generate(sayHello()),
    /empty response/,
  );
});

test('a token getter is asked for every request sent, and what it gives is sent and redacted', async () => {
  const tokens = ['tok-first', 'tok-second', 'tok-third-secret'];
  let asked = 0;
  const apiKey = async () => tokens[asked++] ?? 'tok-spare';
  const { calls, fetch } = fakeFetch((call) => (call < 3
    ? sseResponse([terminal('response.completed', { status: 'completed', output: [outputMessage('Hello')] })])
    : jsonResponse(401, { error: { message: 'Token tok-third-secret was rejected.', code: 'invalid_api_key' } })));
  const provider = createOpenAIResponsesProvider({ model: 'gpt-test', apiKey, fetch });

  await provider.generate(sayHello());
  await provider.generate(sayHello());
  const headerOf = (index: number) => (calls[index]?.init.headers as Record<string, string>).authorization;
  // A sign-in's token turns over hourly, so each request reads the current one.
  assert.equal(headerOf(0), 'Bearer tok-first');
  assert.equal(headerOf(1), 'Bearer tok-second');

  await assert.rejects(provider.generate(sayHello()), (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.match(error.message, /was rejected/);
    assert.doesNotMatch(error.message, /tok-third-secret/);
    return true;
  });

  // A getter that cannot give a token (a sign-in that has to be redone)
  // fails the turn in its own words, before anything is sent.
  const { calls: none, fetch: unused } = fakeFetch(() => sseResponse([]));
  await assert.rejects(
    createOpenAIResponsesProvider({
      model: 'gpt-test',
      apiKey: () => { throw new Error('Sign in with ChatGPT again: the session ended.'); },
      fetch: unused,
    }).generate(sayHello()),
    /Sign in with ChatGPT again/,
  );
  assert.equal(none.length, 0);
});

test('a 400 blaming an image asks the getter again for the retry', async () => {
  let asked = 0;
  const { calls, fetch } = fakeFetch((call) => (call === 1
    ? jsonResponse(400, { error: { message: 'Invalid image data.', code: 'invalid_image' } })
    : sseResponse([terminal('response.completed', { status: 'completed', output: [outputMessage('Fine')] })])));
  const provider = createOpenAIResponsesProvider({ model: 'gpt-test', apiKey: () => `tok-${++asked}`, fetch });

  await provider.generate(requestWith([
    { id: 'm1', role: 'user', content: 'Look', images: [png('aGk=')], createdAt: now },
  ]));

  assert.equal(calls.length, 2);
  assert.equal((calls[1]?.init.headers as Record<string, string>).authorization, 'Bearer tok-2');
});

test('tools can go out in one namespace, and calls come back by registry name with or without it', async () => {
  const namespaced = { id: 'fc_1', type: 'function_call', call_id: 'call_1', namespace: 'stratus', name: 'demo_echo', arguments: '{"text":"hi"}', status: 'completed' };
  const bare = { id: 'fc_2', type: 'function_call', call_id: 'call_2', name: 'demo_echo', arguments: '{"text":"yo"}', status: 'completed' };
  const { calls, fetch } = fakeFetch(() => sseResponse([
    { type: 'response.output_item.added', output_index: 0, item: { ...namespaced, arguments: '', status: 'in_progress' } },
    { type: 'response.output_item.done', output_index: 0, item: namespaced },
    { type: 'response.output_item.done', output_index: 1, item: bare },
    terminal('response.completed', { status: 'completed', output: [namespaced, bare] }),
  ]));
  const provider = createOpenAIResponsesProvider({
    model: 'gpt-test',
    apiKey: 'sk-test',
    fetch,
    toolNamespace: { name: 'stratus', description: 'Tools this agent can use.' },
  });
  const tools = [{ name: 'demo.echo', description: 'Echo text', parameters: { type: 'object', properties: { text: { type: 'string' } } } }];
  const result: ToolResult = { callId: 'call_0', toolName: 'demo.echo', ok: true, output: { echoed: 'a' }, trust: 'agent' };
  const deltas: ProviderDelta[] = [];

  const response = await provider.generate({
    ...requestWith([
      { id: 'm1', role: 'user', content: 'Echo', createdAt: now },
      { id: 'm2', role: 'assistant', content: '', toolCalls: [{ id: 'call_0', toolName: 'demo.echo', input: { text: 'a' } }], createdAt: now },
      { id: 'm3', role: 'tool', name: 'demo.echo', content: '', toolResult: result, createdAt: now },
    ]),
    tools,
    onDelta: (delta) => { deltas.push(delta); },
  });

  assert.deepEqual(calls[0]?.body.tools, [{
    type: 'namespace',
    name: 'stratus',
    description: 'Tools this agent can use.',
    tools: [{ type: 'function', name: 'demo_echo', description: 'Echo text', parameters: tools[0]?.parameters }],
  }]);
  // A call the model made earlier goes back under the namespace it was made in.
  assert.deepEqual((calls[0]?.body.input as unknown[])[1], {
    type: 'function_call', call_id: 'call_0', namespace: 'stratus', name: 'demo_echo', arguments: '{"text":"a"}',
  });
  assert.deepEqual(deltas, [{ type: 'tool-call', toolName: 'demo.echo' }]);
  assert.deepEqual(response.parts, [
    { type: 'tool-call', call: { id: 'call_1', toolName: 'demo.echo', input: { text: 'hi' } } },
    { type: 'tool-call', call: { id: 'call_2', toolName: 'demo.echo', input: { text: 'yo' } } },
  ]);

  // The wrap-up turn keeps the namespace declared; a turn with no tools sends
  // none, since a namespace may not be empty.
  await provider.generate({ ...sayHello(), tools, toolChoice: 'none' });
  assert.equal(calls[1]?.body.tool_choice, 'none');
  assert.equal((calls[1]?.body.tools as Array<{ type: string }>)[0]?.type, 'namespace');
  await provider.generate(sayHello());
  assert.equal('tools' in (calls[2]?.body ?? {}), false);
});

test('a namespace name the endpoint would refuse is refused when the provider is made', () => {
  for (const name of ['', 'my tools', 'stratus.tools']) {
    assert.throws(
      () => createOpenAIResponsesProvider({ model: 'gpt-test', apiKey: 'sk-test', toolNamespace: { name, description: 'Tools.' } }),
      /namespace/,
    );
  }
});

test('half a character anywhere in a Responses request goes out as U+FFFD, and what it was built from is left alone', async () => {
  // The same guard as the chat-completions adapter's: a lone UTF-16
  // surrogate (half an emoji, from an MCP server's own `\ud83d` escape or a
  // cut made in JavaScript) is not well-formed text, and a strict JSON
  // parser refuses the whole body. The session is stored, so every later
  // request would carry it again.
  const bodies: string[] = [];
  const { fetch } = fakeFetch((_call, init) => {
    bodies.push(String(init.body));
    return sseResponse([
      { type: 'response.output_item.done', output_index: 0, item: outputMessage('Found it.') },
      terminal('response.completed', { status: 'completed', usage: USAGE }),
    ]);
  });
  const half = '\ud83d';
  const provider = createOpenAIResponsesProvider({ model: 'gpt-test', apiKey: 'sk-test', fetch });
  const request = requestWith([{ id: 'session-1:user:1', role: 'user', content: `Where is my file ${half}?`, createdAt: now }]);
  request.session.agent.instructions = `Be warm ${half}`;
  request.tools = [{
    name: 'files.find',
    description: `Finds files ${half}`,
    parameters: { type: 'object', properties: { [`name${half}`]: { type: 'string', description: `The name ${half}` } } },
  }];

  const result = await provider.generate(request);
  assert.deepEqual(result.parts, [{ type: 'text', text: 'Found it.' }]);
  assert.equal(bodies.length, 1);

  let wellFormed = true;
  const sent = JSON.parse(bodies[0]!, (key, value: unknown) => {
    if (!key.isWellFormed() || (typeof value === 'string' && !value.isWellFormed())) {
      wellFormed = false;
    }
    return value;
  }) as { instructions: string; input: unknown; tools: Array<{ description: string; parameters: { properties: unknown } }> };
  assert.equal(wellFormed, true);
  assert.ok(JSON.stringify(sent.input).includes('Where is my file �?'));
  assert.ok(sent.instructions.includes('Be warm �'));
  assert.equal(sent.tools[0]!.description, 'Finds files �');
  assert.deepEqual(sent.tools[0]!.parameters.properties, { 'name�': { type: 'string', description: 'The name �' } });

  assert.equal(request.session.messages[0]!.content, `Where is my file ${half}?`);
  assert.equal(request.session.agent.instructions, `Be warm ${half}`);
  assert.deepEqual(request.tools[0]!.parameters, { type: 'object', properties: { [`name${half}`]: { type: 'string', description: `The name ${half}` } } });
});
