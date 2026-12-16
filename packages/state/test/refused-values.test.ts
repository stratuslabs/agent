import test from 'node:test';
import assert from 'node:assert/strict';

import { validateConfigFile } from '../src/index.ts';

/**
 * A config that is refused is refused whole, so the message is the one
 * thing a person has to find the problem with. When the problem is the
 * value's type, the quotes are the problem: `"true"` printed bare reads
 * "Use true or false" next to a true. Each refusal shows the value as it is
 * written in the file.
 */
const refusals: Array<{ setting: string; config: Record<string, unknown>; shown: string }> = [
  { setting: 'plugins[…].enabled', config: { plugins: { '@acme/stratus-plugin-x': { enabled: 'false' } } }, shown: '"false"' },
  { setting: 'api.enabled', config: { api: { enabled: 'true' } }, shown: '"true"' },
  { setting: 'api.host', config: { api: { host: 8080 } }, shown: '8080' },
  { setting: 'api.host (blank)', config: { api: { host: '  ' } }, shown: '"  "' },
  { setting: 'api.port', config: { api: { port: '8080' } }, shown: '"8080"' },
  { setting: 'events.listen.host', config: { events: { listen: { host: ' ' } } }, shown: '" "' },
  { setting: 'events.listen.port', config: { events: { listen: { port: '4124' } } }, shown: '"4124"' },
  { setting: 'events.maxBodyBytes', config: { events: { maxBodyBytes: '65536' } }, shown: '"65536"' },
  { setting: 'approvals.mode', config: { approvals: { mode: 'remote ' } }, shown: '"remote "' },
  { setting: 'approvals.timeoutMs', config: { approvals: { timeoutMs: '60000' } }, shown: '"60000"' },
  { setting: 'approvals.agents.<id>.externalContent', config: { approvals: { agents: { ava: { externalContent: 'gate ' } } } }, shown: '"gate "' },
  { setting: 'approvals.agents.<id>.posture', config: { approvals: { agents: { ava: { posture: 'Guarded' } } } }, shown: '"Guarded"' },
  { setting: 'approvals.agents.<id>.posture (object)', config: { approvals: { agents: { ava: { posture: { level: 'guarded' } } } } }, shown: '{"level":"guarded"}' },
  { setting: 'approvals.agents.<id>.autonomy', config: { approvals: { agents: { ava: { autonomy: 'workspace\t' } } } }, shown: '"workspace\\t"' },
];

for (const { setting, config, shown } of refusals) {
  test(`a refused ${setting} is shown as written in the file`, () => {
    assert.throws(
      () => validateConfigFile(config, 'config.json'),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.ok(
          error.message.includes(`config.json: ${shown}`),
          `expected the refused value as ${shown} in: ${error.message}`,
        );
        return true;
      },
    );
  });
}

test('a refusal of a well-typed value still shows it as written', () => {
  // A number out of range was always shown as itself; quoting only strings
  // must not change that.
  assert.throws(
    () => validateConfigFile({ api: { port: 70000 } }, 'config.json'),
    /Invalid api\.port in config config\.json: 70000\. Use a whole number between 0 and 65535\./,
  );
  assert.throws(
    () => validateConfigFile({ approvals: { mode: 'off' } }, 'config.json'),
    /Unsupported approvals\.mode in config config\.json: "off"\. Use headless or remote\./,
  );
});
