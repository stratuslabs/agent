/**
 * Where plugins other people publish are listed. Printed by `stratus
 * plugins` and by setup's plugin menu, so the two cannot drift.
 */
export const PLUGIN_MARKETPLACE_URL = 'github.com/stratuslabs/plugins';

// ---- stratus plugins -------------------------------------------------------

/**
 * The first-party capability packages, for the one question a manifest
 * cannot answer: what exists that this machine has not installed.
 *
 * A discovery aid and nothing else. What a package *contributes* is always
 * read from its own manifest, so this list falling behind can cost a
 * suggestion and never a wrong answer about a plugin that is here.
 */
export const FIRST_PARTY_CAPABILITY_PACKAGES = [
  '@stratusagent/tool-fs',
  '@stratusagent/tool-shell',
  '@stratusagent/tool-web',
  '@stratusagent/tool-browser',
  '@stratusagent/plugin-mcp',
];

/**
 * The optional first-party packages a machine installs alongside the CLI:
 * the ones that are not plugins and so appear in no `plugins` block —
 * the Slack channel and the control API.
 *
 * Named here with the capability packages because `stratus update` needs
 * one answer to "what else of ours is on this machine". They ship from
 * this repository in lockstep with the CLI, which is what lets one version
 * be the target for all of them; a package missing from this list is not
 * upgraded, so adding one is part of shipping it.
 */
export const FIRST_PARTY_COMPANION_PACKAGES = [
  '@stratusagent/channel-slack',
  '@stratusagent/control-api',
  // The providers, which the CLI no longer carries: setup installs the one
  // chosen, and update keeps whichever this machine has level.
  '@stratusagent/provider-anthropic',
  '@stratusagent/provider-claude-code',
  '@stratusagent/provider-codex',
];

/**
 * The first-party packages that are not plugins and release on their own,
 * from `stratuslabs/plugins`: the web dashboard the control API serves.
 *
 * No `plugins` block names them and their releases carry no plugin
 * manifest, so `stratus update` sweeps them by being installed rather than
 * configured, and moves them to their latest release rather than the CLI's
 * version. The dashboard shipped from this repository as a companion up to
 * 0.14.x, which is why it must not be on that list as well.
 */
export const FIRST_PARTY_SEPARATE_PACKAGES = [
  '@stratusagent/dashboard',
];

/**
 * The tool names the gateway registers before it loads any plugin. A plugin
 * that registers one of these is refused whole, so a manifest declaring one
 * is worth naming — advisory only, since whether it *registers* the name is
 * a question no manifest answers. A name going stale here costs a warning,
 * never a wrong answer about a plugin that loads.
 */
export const KERNEL_TOOL_NAMES = [
  'demo.echo',
  'memory.remember',
  'memory.recall',
  'memory.forget',
  'skill.read',
  'schedule.every',
  'schedule.at',
  'schedule.on',
  'schedule.list',
  'schedule.cancel',
  'schedule.extend',
  'message.send',
  'message.say',
  'message.read',
  'agent.delegate',
  'agent.tasks',
  'agent.cancelTask',
  'agent.messageTask',
];
