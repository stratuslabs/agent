// Test-only plugin for scripts/release-smoke. Never published: it lives
// outside packages/ so pack.mjs does not see it, and the smoke run installs
// it beside the packed release from this directory.
//
// The `smoke` provider is a script, not a model: a user message holding a
// JSON object `{ "tool": "<name>", "input": { ... } }` becomes exactly that
// tool call, and the tool's result comes back as one line,
// `SMOKE_RESULT <json>`, which the runner parses. Anything else (a
// scheduled firing's prompt, say) is answered `SMOKE_TEXT <prompt>`. A
// message that starts `SMOKE_WAIT <ms>` is answered that much later (at
// most 10 seconds), so a check can see the turn still running. A message
// that holds `SMOKE_WHO` and names no tool is answered with what this call
// was given: `SMOKE_WHO model=<model> front=<yes|no> tools=<names>`, the
// model the provider was built for, whether the turn ran as the agent's
// front, and the tools it was offered, sorted.
//
// `smoke.credential` reports whether the named credential `smoke.token`
// reached it through the agent's allowlist, as a SHA-256 of the value so
// the value itself never lands in a transcript or a log.
//
// `smoke.child` runs a child process for `ms` milliseconds (at most 20
// seconds) and reports how it ended: `finished` when it ran to the end,
// `SIGTERM` when it was asked to stop first. A provider's harness, an MCP
// server and a browser are the daemon's children the same way, so a
// service manager that signals every child as a stop begins shows up here.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';

const CREDENTIAL = 'smoke.token';
const WAIT = /^SMOKE_WAIT (\d+)\b/;
const WHO = 'SMOKE_WHO';
const CHILD_MAX_MS = 20_000;
const CHILD_NAME = 'stratus-smoke-child';
// The child says how it ended on stdout: the stop signal, or the end of its time.
const CHILD = "process.on('SIGTERM', () => { process.stdout.write('SIGTERM'); process.exit(143); });"
  + " setTimeout(() => process.stdout.write('finished'), Number(process.argv[1]));";

const lastUserText = (session) => {
  const message = [...session.messages].reverse().find((entry) => entry.role === 'user');
  return typeof message?.content === 'string' ? message.content : '';
};

// Lenient on purpose: a host may frame the message (a sender line, a
// channel note) around the JSON the runner sent.
const scriptedCall = (text) => {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) {
    return undefined;
  }
  try {
    const parsed = JSON.parse(text.slice(start, end + 1));
    return typeof parsed?.tool === 'string' ? parsed : undefined;
  } catch {
    return undefined;
  }
};

// A failed command's output carries the whole sandbox profile in `args`,
// which would push the stdout and stderr the runner reads past any cap.
const summarize = (output) => {
  if (output === null || typeof output !== 'object' || Array.isArray(output)) {
    return output ?? null;
  }
  const { args: _args, ...rest } = output;
  return rest;
};

export const createPlugin = () => ({
  name: 'release-smoke',
  setup(context) {
    if (!context.providers) {
      throw new Error('This host hands plugins no provider handle, so the release smoke provider cannot register.');
    }
    context.providers.register({
      name: 'smoke',
      streams: false,
      create(selection) {
        const model = selection?.model ?? 'none';
        return {
          name: 'smoke',
          async generate({ session, signal, tools, runtime }) {
            const last = session.messages.at(-1);
            if (last?.role === 'tool') {
              const result = last.toolResult;
              // Flattened and capped, so the line stays one parseable JSON
              // object however much a command printed.
              const line = JSON.stringify({
                tool: result?.toolName,
                ok: result?.ok === true,
                text: JSON.stringify({ error: result?.error, output: summarize(result?.output) }).slice(0, 8000),
              });
              return { parts: [{ type: 'text', text: `SMOKE_RESULT ${line}` }] };
            }
            const text = lastUserText(session);
            const wait = WAIT.exec(text);
            if (wait) {
              // The turn's abort ends the wait, as a provider must.
              await sleep(Math.min(Number(wait[1]), 10_000), undefined, { signal });
            }
            const call = scriptedCall(text);
            if (!call && text.includes(WHO)) {
              const names = (tools ?? []).map((tool) => tool.name).sort().join(',');
              return { parts: [{ type: 'text', text: `${WHO} model=${model} front=${runtime?.front === true ? 'yes' : 'no'} tools=${names}` }] };
            }
            if (!call) {
              return { parts: [{ type: 'text', text: `SMOKE_TEXT ${text.slice(0, 200)}` }] };
            }
            return {
              parts: [{ type: 'tool-call', call: { id: `${session.id}:smoke:${session.messages.length}`, toolName: call.tool, input: call.input ?? {} } }],
            };
          },
        };
      },
    });
    context.tools.register({
      name: 'smoke.credential',
      description: 'Release smoke check: whether the smoke.token credential reaches this tool, as a SHA-256 of its value.',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      risk: 'safe',
      async execute(_input, session) {
        if (!context.credentials) {
          throw new Error('This host hands plugins no credential resolver.');
        }
        const value = await context.credentials.resolve(session.agent, CREDENTIAL);
        return value === undefined
          ? { present: false }
          : { present: true, sha256: createHash('sha256').update(value).digest('hex') };
      },
    });
    context.tools.register({
      name: 'smoke.child',
      description: 'Release smoke check: run a child process for ms milliseconds and report how it ended.',
      parameters: {
        type: 'object',
        properties: { ms: { type: 'number', description: `How long the child runs, at most ${CHILD_MAX_MS}.` } },
        additionalProperties: false,
      },
      risk: 'safe',
      async execute(input, _session, toolContext) {
        const ms = Math.min(Math.max(Number(input?.ms) || 0, 0), CHILD_MAX_MS);
        // The last argument is only a name a test can find the child by (pgrep -f).
        const child = spawn(process.execPath, ['-e', CHILD, String(ms), CHILD_NAME], { stdio: ['ignore', 'pipe', 'ignore'] });
        // The turn's stop ends the child, as a tool must.
        const stop = () => child.kill('SIGKILL');
        toolContext?.signal?.addEventListener('abort', stop, { once: true });
        let output = '';
        child.stdout.on('data', (chunk) => {
          output += String(chunk);
        });
        try {
          const [code, signal] = await new Promise((resolve, reject) => {
            child.once('error', reject);
            child.once('close', (exitCode, exitSignal) => resolve([exitCode, exitSignal]));
          });
          return { ms, code, signal, output };
        } finally {
          toolContext?.signal?.removeEventListener('abort', stop);
        }
      },
    });
  },
});
