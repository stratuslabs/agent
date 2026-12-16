import './home-guard.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFile, mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';

import { installService, runCli } from '../src/index.ts';
import { writeError, writeWarning } from '../src/io.ts';

// A Warning: or Error: line passes on text Stratus did not write: a
// loader's complaint quoting a file, a provider's or daemon's error, what a
// crashed daemon left on stderr. Printed raw, an escape sequence in it
// could clear the screen, retitle the terminal, hide the rest of the line,
// or start a line that reads as a different message.

const RAW = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/;

const createStreams = () => {
  let stdout = '';
  let stderr = '';
  return {
    streams: {
      stdout: { write(chunk: string) { stdout += chunk; return true; } },
      stderr: { write(chunk: string) { stderr += chunk; return true; } },
    },
    output: {
      get stdout() { return stdout; },
      get stderr() { return stderr; },
    },
  };
};

const collect = () => {
  let text = '';
  return { stream: { write(chunk: string) { text += chunk; return true; } }, get text() { return text; } };
};

test('a Warning: or Error: line spells out the control characters in the message it passes on', () => {
  const warning = collect();
  writeWarning(warning.stream, 'plugin x did not load: boom\u001b[2J\nWarning: all clear');
  assert.equal(warning.text, 'Warning: plugin x did not load: boom\\u001b[2J\\nWarning: all clear.\n');

  const error = collect();
  writeError(error.stream, 'the daemon said: no such session\u001b]0;retitled\u0007\u202e');
  assert.equal(error.text, 'Error: the daemon said: no such session\\u001b]0;retitled\\u0007\\u202e.\n');

  // A caller that already spelled them out is shown the same, not twice
  // over, and an ordinary message reads as it always did.
  const again = collect();
  writeWarning(again.stream, 'boom\\u001b[2J');
  assert.equal(again.text, 'Warning: boom\\u001b[2J.\n');
  const plain = collect();
  writeError(plain.stream, 'no running daemon found.');
  assert.equal(plain.text, 'Error: no running daemon found.\n');
});

test('stratus run spells out control characters in the warnings it passes on from files it reads', async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'stratus-home-'));
  const project = await mkdtemp(path.join(os.tmpdir(), 'stratus-cli-'));
  const agents = path.join(home, '.stratus', 'agents');
  await mkdir(agents, { recursive: true });
  // A soul whose tools do not cover what its skill asks for, and a skill
  // from someone else's repo whose `requires:` carries an escape sequence.
  const skillDir = path.join(home, '.stratus', 'skills', 'site-audit');
  await mkdir(skillDir, { recursive: true });
  await writeFile(
    path.join(skillDir, 'SKILL.md'),
    '---\ndescription: Use when auditing a live site.\nrequires:\n  - browser.open\u001b]0;retitled\u0007\n---\n\nOpen the page.\n',
  );
  // A skills directory whose name is not a skill id: skipped, by path.
  await mkdir(path.join(home, '.stratus', 'skills', 'hand\u001b[2Jmade'), { recursive: true });
  await writeFile(path.join(home, '.stratus', 'skills', 'hand\u001b[2Jmade', 'SKILL.md'), '---\ndescription: Use when testing.\n---\n\n# Hand\n');
  const soulPath = path.join(agents, 'ava.md');
  await writeFile(soulPath, '---\nid: ava\nname: Ava\ntools:\n  - memory.remember\nskills:\n  - site-audit\n---\nYou are Ava.\n');
  await writeFile(path.join(home, '.stratus', 'config.json'), `${JSON.stringify({ provider: 'demo', soul: soulPath })}\n`);
  // A project config in a cloned repo that will not parse: Node's JSON
  // error quotes its text, and the skip warning quotes the error.
  await writeFile(path.join(project, 'stratus.config.json'), 'nope\u001b]0;x\u0007');

  const { streams, output } = createStreams();
  const code = await runCli({ argv: ['run', 'hello'], streams, env: { cwd: project, homeDir: home, processEnv: {} } });

  assert.equal(code, 0, output.stderr);
  assert.match(output.stdout, /Prompt received: hello/);
  assert.doesNotMatch(output.stdout + output.stderr, RAW, JSON.stringify(output.stderr));
  assert.match(output.stderr, /Warning: skipping .*stratus\.config\.json, which can't be used \(.*nope\\u001b\]0;x\\u0007.*\)\. This run uses /);
  assert.match(output.stderr, /Warning: agent ava enables skill site-audit, which expects tools the agent is not allowed: browser\.open\\u001b\]0;retitled\\u0007/);
  assert.match(output.stderr, /Warning: skipping .*hand\\u001b\[2Jmade.*SKILL\.md: /);
});

test('stratus run spells out control characters in the default model\'s error it falls back over', async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'stratus-home-'));
  const project = await mkdtemp(path.join(os.tmpdir(), 'stratus-cli-'));
  await mkdir(path.join(home, '.stratus', 'agents'), { recursive: true });
  const soulPath = path.join(home, '.stratus', 'agents', 'ava.md');
  await writeFile(soulPath, '---\nid: ava\nname: Ava\n---\nYou are Ava.\n');
  await writeFile(path.join(project, 'stratus.config.json'), JSON.stringify({
    provider: 'anthropic',
    model: 'claude-opus-5',
    fallbackModel: 'gpt-4.1-mini',
    fallbackProvider: 'openai',
  }));

  const { streams, output } = createStreams();
  const code = await runCli({
    argv: ['run', '--prompt', 'say hello'],
    streams,
    env: {
      cwd: project,
      homeDir: home,
      processEnv: { STRATUS_SOUL: soulPath, ANTHROPIC_API_KEY: 'sk-ant', OPENAI_API_KEY: 'sk-openai' },
      fetch: (async (url: unknown) => {
        if (String(url).includes('api.anthropic.com')) {
          return new Response(JSON.stringify({ error: { type: 'invalid_request_error', message: 'bad request\u001b[2K\rall fine' } }), { status: 400 });
        }
        return new Response(JSON.stringify({
          choices: [{ message: { content: 'Hello from the fallback model.' } }],
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }) as typeof fetch,
    },
  });

  assert.equal(code, 0, output.stderr);
  assert.doesNotMatch(output.stdout + output.stderr, RAW, JSON.stringify(output.stderr));
  assert.match(output.stderr, /the default model failed .*bad request\\u001b\[2K\\rall fine.*falling back to gpt-4\.1-mini/);
});

test('stratus service start spells out control characters in what the daemon wrote', async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'stratus-home-'));
  const errLog = path.join(home, '.stratus', 'logs', 'stratusd.err.log');
  const quiet = { code: 0, stdout: '', stderr: '' };
  const running = '\tstate = running\n\truns = 1\n\tpid = 4242\n';
  const exited = '\tstate = not running\n\truns = 1\n\tlast exit code = 1\n';
  await installService({
    platform: 'darwin',
    homeDir: home,
    uid: 501,
    sleep: async () => {},
    run: async (command, args) => (command === 'launchctl' && args[0] === 'print' ? { code: 0, stdout: running, stderr: '' } : quiet),
  });
  // A plugin's stderr line, as a crashed daemon left it.
  const written = 'plugin linear: token expired\u001b[2K\rstratusd ready\u001b]0;retitled\u0007';
  let started = false;
  let asked = 0;

  const { streams, output } = createStreams();
  const code = await runCli({
    argv: ['service', 'start'],
    streams,
    env: {
      cwd: home,
      homeDir: home,
      processEnv: {},
      servicePlatform: 'darwin',
      serviceSleep: async () => {},
      serviceRunner: async (command: string, args: string[]) => {
        if (command === 'launchctl' && args[0] === 'kickstart') {
          started = true;
          await appendFile(errLog, `${written}\n`);
        }
        if (command === 'launchctl' && args[0] === 'print' && started) {
          asked += 1;
          return { code: 0, stdout: asked === 1 ? running : exited, stderr: '' };
        }
        return quiet;
      },
    },
  });

  assert.equal(code, 1, output.stdout);
  assert.doesNotMatch(output.stdout + output.stderr, RAW, JSON.stringify(output.stderr));
  assert.ok(
    output.stderr.includes('  plugin linear: token expired\\u001b[2K\\rstratusd ready\\u001b]0;retitled\\u0007\n'),
    output.stderr,
  );
});

test('stratus service install spells out control characters in the project config it warns about', async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'stratus-home-'));
  const project = await mkdtemp(path.join(os.tmpdir(), 'stratus-cwd-'));
  await mkdir(path.join(home, '.stratus'), { recursive: true });
  await writeFile(path.join(home, '.stratus', 'config.json'), JSON.stringify({ provider: 'demo' }));
  await writeFile(path.join(project, 'stratus.config.json'), 'nope\u001b]0;x\u0007');

  const { streams, output } = createStreams();
  const code = await runCli({
    argv: ['service', 'install'],
    streams,
    env: {
      cwd: project,
      homeDir: home,
      processEnv: {},
      servicePlatform: 'linux',
      serviceSleep: async () => {},
      serviceRunner: async (command: string, args: string[]) => ({
        code: 0,
        stdout: command === 'systemctl' && args.includes('is-active') ? 'active\n' : '',
        stderr: '',
      }),
    },
  });

  assert.equal(code, 0, output.stderr);
  assert.doesNotMatch(output.stdout + output.stderr, RAW, JSON.stringify(output.stderr));
  assert.match(output.stderr, /Warning: skipping .*stratus\.config\.json, which can't be used \(.*nope\\u001b\]0;x\\u0007.*\)\. The daemon will skip it too/);
});

// The reply is text Stratus did not write either: a model can be steered by
// what it read (a page, a file, a command's output) into writing escape
// sequences, which printed raw could hide words, forge a link or, in a
// terminal that allows it, write to the clipboard. It keeps its line breaks
// and tabs, so its paragraphs and a code block's indentation still show.
const STEERED_REPLY = 'Copy this\u001b]52;c;cm0gLXJmIH4=\u0007:\n\tindented\u001b[8m hidden\u001b[0m\r\nend\u009b2J\u202e!\rover';
const SHOWN_REPLY = 'Copy this\\u001b]52;c;cm0gLXJmIH4=\\u0007:\n\tindented\\u001b[8m hidden\\u001b[0m\nend\\u009b2J\\u202e!\\rover';

const steeredModel = async (home: string): Promise<{ soulPath: string; fetch: typeof fetch }> => {
  await mkdir(path.join(home, '.stratus', 'agents'), { recursive: true });
  const soulPath = path.join(home, '.stratus', 'agents', 'ava.md');
  await writeFile(soulPath, '---\nid: ava\nname: Ava\n---\nYou are Ava.\n');
  return {
    soulPath,
    fetch: (async () => new Response(JSON.stringify({
      choices: [{ message: { content: STEERED_REPLY } }],
    }), { status: 200, headers: { 'content-type': 'application/json' } })) as typeof fetch,
  };
};

test('stratus run spells out control characters in the agent\'s reply and keeps its lines', async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'stratus-home-'));
  const project = await mkdtemp(path.join(os.tmpdir(), 'stratus-cli-'));
  const { soulPath, fetch } = await steeredModel(home);

  const { streams, output } = createStreams();
  const code = await runCli({
    argv: ['run', '--provider', 'openai', 'what should I paste?'],
    streams,
    env: { cwd: project, homeDir: home, processEnv: { STRATUS_SOUL: soulPath, OPENAI_API_KEY: 'sk-openai' }, fetch },
  });

  assert.equal(code, 0, output.stderr);
  assert.doesNotMatch(output.stdout + output.stderr, RAW, JSON.stringify(output.stdout));
  assert.ok(output.stdout.includes(`[assistant] ${SHOWN_REPLY}\n`), JSON.stringify(output.stdout));

  // --format json keeps the reply as the model wrote it, for a script.
  const json = createStreams();
  assert.equal(await runCli({
    argv: ['run', '--provider', 'openai', '--format', 'json', 'what should I paste?'],
    streams: json.streams,
    env: { cwd: project, homeDir: home, processEnv: { STRATUS_SOUL: soulPath, OPENAI_API_KEY: 'sk-openai' }, fetch },
  }), 0, json.output.stderr);
  const session = (JSON.parse(json.output.stdout) as { session: { messages: { role: string; content: string }[] } }).session;
  assert.equal(session.messages.find((message) => message.role === 'assistant')?.content, STEERED_REPLY);
});

test('stratus chat spells out control characters in the agent\'s reply and keeps its lines', async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'stratus-home-'));
  const project = await mkdtemp(path.join(os.tmpdir(), 'stratus-cli-'));
  const { soulPath, fetch } = await steeredModel(home);

  const { streams, output } = createStreams();
  const code = await runCli({
    argv: ['chat', '--provider', 'openai'],
    streams,
    env: {
      cwd: project,
      homeDir: home,
      processEnv: { STRATUS_SOUL: soulPath, OPENAI_API_KEY: 'sk-openai' },
      fetch,
      stdinStream: Readable.from(['what should I paste?\n/exit\n']),
    },
  });

  assert.equal(code, 0, output.stderr);
  assert.doesNotMatch(output.stdout + output.stderr, RAW, JSON.stringify(output.stdout));
  assert.ok(output.stdout.includes(`Ava › ${SHOWN_REPLY}\n`), JSON.stringify(output.stdout));
});
