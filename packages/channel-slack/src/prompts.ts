/*
 * The approval and credential prompts the adapter posts: Block Kit for an
 * approval request and how it reads once settled, and for a credential
 * request. Nothing here is public: `index.ts` imports what the adapter
 * needs, and the package's one public entry is unchanged.
 */
import { escapeControlCharacters, wholeCharactersUpTo } from '@stratusagent/core';
import type { AlwaysMeans, ApprovalAnswer, CredentialScope, JsonObject } from '@stratusagent/core';

import type { SlackBlock } from './index.ts';

export const APPROVAL_ACTIONS: Record<string, ApprovalAnswer> = {
  stratus_approve_once: 'once',
  stratus_approve_always: 'always',
  stratus_deny: 'deny',
};

/**
 * How an approval request reads once it is settled. `always` says out loud
 * how long it lasts: the button is the shortest path to widening what an
 * agent does unattended, and an approver should see the scope they granted
 * in the record of granting it.
 *
 * What it lasts rode in on the request as `always` (see `AlwaysMeans`),
 * so the line names the grant that was made rather than hedging between
 * lifetimes — which this message once had to, when nothing on the bus said
 * whether an "always" was the session's or the file's. One thing the
 * request still cannot promise is the disk write: the daemon does not
 * write over a whitelist it could not read, and by then this message has
 * been sent. The daemon's log has that line; `stratus grants <agent>` has
 * the list.
 */
export const OUTCOME_TEXT: Record<string, string> = {
  'decided:once': 'Allowed once',
  'decided:deny': 'Denied',
  'timeout:deny': 'Expired without an answer — denied',
  // The turn was stopped, or the daemon shut down with the request still
  // outstanding for a turn its next start won't ask again.
  'cancelled:deny': 'Cancelled before anyone answered — denied',
  // A stop or restart cut the wait short; the next start asks again.
  'interrupted:deny': 'Stratus stopped before anyone answered — it will ask again when it\'s back',
  'undeliverable:deny': 'Could not be put to an approver — denied',
};

/**
 * What **Always allow** did, by the grant the request said it would make.
 * A tool grant names the agent because that is its scope — not this
 * thread, not the session — and says how to take it back, since a grant
 * an approver cannot find later is a ratchet.
 */
export const alwaysOutcome = (always: AlwaysMeans | undefined, agentName: string, agentId: string): string => {
  switch (always) {
    case 'scope':
      return 'Allowed, and this command\'s scope now runs without asking — until revoked';
    case 'origin':
      return 'Allowed, and this site is now acted on without asking — until revoked';
    case 'tool':
      return `Allowed, and granted to ${escapeSlackText(agentName)} until revoked (stratus grants ${escapeSlackText(agentId)})`;
    case 'destination':
      return `Allowed, and granted to ${escapeSlackText(agentName)} for this conversation until revoked (stratus grants ${escapeSlackText(agentId)})`;
    case 'session':
      return 'Allowed for the rest of this session';
    default:
      // An `always` submitted through `POST /approvals` against a request
      // this daemon did not label — an older daemon's event, say. The
      // request did not say, so neither does this.
      return 'Allowed and remembered — for this session at least';
  }
};

/**
 * What **Always allow** would do, said beside the button. The lifetime is
 * the half of the question the button widens, and it differs by tool: a
 * standing grant to the agent is a larger thing to hand out than a session,
 * and an approver should know which they are clicking.
 */
const alwaysOffer = (always: AlwaysMeans | undefined, agentName: string): string | undefined => {
  switch (always) {
    case 'tool':
      return `*Always allow* grants this tool to ${escapeSlackText(agentName)} until an operator revokes it.`;
    case 'destination':
      return `*Always allow* lets ${escapeSlackText(agentName)} use this tool on this conversation without asking, until revoked.`;
    case 'session':
      return '*Always allow* stops this tool asking again for the rest of this session.';
    case 'scope':
      return '*Always allow* remembers this command\'s scope for this agent, until revoked.';
    case 'origin':
      return '*Always allow* remembers this site for this agent, until revoked.';
    default:
      return undefined;
  }
};

/** How much of the call a person is shown, before escaping for Slack. */
const APPROVAL_INPUT_LIMIT = 1400;
/**
 * The most the shown call may run to once escaped for Slack, inside the
 * code fence: comfortably inside Slack's 3000-character section limit,
 * which Slack applies to the text as posted.
 */
const APPROVAL_POSTED_LIMIT = 2900;
/** One line in a notification; the blocks carry the readable version. */
const APPROVAL_SUMMARY_LIMIT = 160;

/**
 * Slack's three markup characters. Tool input is written by a model, so it
 * reaches this message as untrusted text: unescaped, `<@U123>` becomes a
 * real mention and `<!channel>` a real broadcast, letting an agent ping a
 * workspace through the very prompt asking whether to trust it. Escaping is
 * applied even inside a code block, where clients disagree about whether
 * that markup still resolves.
 */
export const escapeSlackText = (text: string): string =>
  text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

/** How long one character becomes in escapeSlackText. */
const escapedWidth = (character: string): number =>
  character === '&' ? 5 : character === '<' || character === '>' ? 4 : 1;

/**
 * The longest start of `text` that is at most APPROVAL_INPUT_LIMIT
 * characters and at most APPROVAL_POSTED_LIMIT once escaped. Escaping makes
 * `&` five characters and `<` or `>` four, so a call of && chains or HTML
 * well under the first limit can still pass the second, and a section Slack
 * refuses means no prompt at all. Cut before escaping, so an entity is never
 * split.
 */
const fitShownCall = (text: string): string => {
  let posted = 0;
  const end = Math.min(text.length, APPROVAL_INPUT_LIMIT);
  for (let index = 0; index < end; index += 1) {
    posted += escapedWidth(text[index]!);
    if (posted > APPROVAL_POSTED_LIMIT) {
      return wholeCharactersUpTo(text, index);
    }
  }
  return wholeCharactersUpTo(text, end);
};

/**
 * What the approver is actually being asked to allow.
 *
 * Without this the prompt names only the tool, and for anything whose
 * danger lives in its arguments — the shell tool this engine exists for —
 * `ls` and a destructive command produce an identical message. Approving
 * something you cannot see is not approval.
 *
 * Truncation is announced rather than silent for the same reason: a
 * decision made on a partial view should at least know it is partial.
 *
 * JSON spells out C0 controls but leaves the bidi controls, C1, DEL and
 * the Unicode line separators as they are, and Slack clients render them:
 * a right-to-left override in a command would make what follows it read
 * backwards in the very message asking whether to run it. So those are
 * spelled out too, the way JSON does, line by line so the pretty-print
 * breaks stay; what is shown still parses back to the call. Measured
 * after, and with Slack's own escaping counted, so the limits hold for
 * what is actually posted.
 */
export const renderInvocation = (input: JsonObject): { detail?: string; summary: string; truncated: boolean } => {
  if (Object.keys(input).length === 0) {
    return { summary: '', truncated: false };
  }
  const rendered = JSON.stringify(input, null, 2).split('\n').map(escapeControlCharacters).join('\n');
  const detail = fitShownCall(rendered);
  const truncated = detail.length < rendered.length;
  const oneLine = escapeControlCharacters(JSON.stringify(input));
  return {
    detail,
    summary: oneLine.length > APPROVAL_SUMMARY_LIMIT
      ? `${wholeCharactersUpTo(oneLine, APPROVAL_SUMMARY_LIMIT)}…`
      : oneLine,
    truncated,
  };
};

export const approvalBlocks = (
  agentName: string,
  toolName: string,
  risk: string,
  requestId: string,
  input: JsonObject,
  origin: string | undefined,
  oneShot: boolean,
  always: AlwaysMeans | undefined,
  /** Why the review posture is asking: shown as plain text, so it can't mention or format. */
  reviewNote?: string,
  /** The background task whose worker is asking, so the person knows which job it is. */
  taskId?: string,
): SlackBlock[] => {
  const invocation = renderInvocation(input);
  const offer = oneShot ? undefined : alwaysOffer(always, agentName);
  return [
    {
      type: 'section',
      text: {
        type: 'mrkdwn',
        // The site, when the call is judged by one. It is not in the
        // arguments and cannot be: a `browser.act` request shows a CSS
        // selector, which says nothing about where the click lands — and
        // **Always allow** widens exactly that site, so an approver who was
        // not shown it is being asked to grant something they cannot see.
        text: `*${escapeSlackText(agentName)}* wants to run \`${escapeSlackText(toolName)}\` (${risk})`
          + `${origin ? ` on \`${escapeSlackText(escapeControlCharacters(origin))}\`` : ''}`
          + `${taskId ? ` for background task \`${escapeSlackText(escapeControlCharacters(taskId))}\`` : ''}.`,
      },
    },
    ...(invocation.detail
      ? [{
          type: 'section',
          text: { type: 'mrkdwn', text: `\`\`\`\n${escapeSlackText(invocation.detail)}\n\`\`\`` },
        }]
      : []),
    ...(invocation.truncated
      ? [{
          type: 'context',
          elements: [{ type: 'mrkdwn', text: ':warning: Arguments shown are truncated — the full call is longer than this.' }],
        }]
      : []),
    ...(reviewNote !== undefined && reviewNote.trim().length > 0
      ? [{
          type: 'context',
          elements: [{ type: 'plain_text', text: `Review: ${escapeControlCharacters(wholeCharactersUpTo(reviewNote.trim(), 300))}`, emoji: false }],
        }]
      : []),
    // Why there is no second button, when there is no second button — and
    // what the second button does, when there is one.
    ...(oneShot
      ? [{
          type: 'context',
          elements: [{
            type: 'mrkdwn',
            text: ':lock: An approval covers this call only — nothing about it is remembered.',
          }],
        }]
      : offer !== undefined
        ? [{ type: 'context', elements: [{ type: 'mrkdwn', text: offer }] }]
        : []),
    {
      type: 'actions',
      // The request id rides on every button rather than in the message
      // reference: Slack gives the value back verbatim, so the gateway is
      // asked about the request that was actually rendered, never one
      // re-derived from a channel and timestamp.
      //
      // **Always allow** is absent when the engine would not remember the
      // answer — a `dangerous` tool, or a browser action with no page to
      // grant. Offering it there is worse than useless: it does exactly
      // what **Allow once** does, under a label promising a standing grant
      // nobody gets.
      elements: [
        { type: 'button', action_id: 'stratus_approve_once', text: { type: 'plain_text', text: 'Allow once' }, value: requestId, ...(oneShot ? { style: 'primary' } : {}) },
        ...(oneShot
          ? []
          : [{ type: 'button', action_id: 'stratus_approve_always', text: { type: 'plain_text', text: 'Always allow' }, value: requestId, style: 'primary' }]),
        { type: 'button', action_id: 'stratus_deny', text: { type: 'plain_text', text: 'Deny' }, value: requestId, style: 'danger' },
      ],
    },
  ];
};

export const CREDENTIAL_ADD_ACTION = 'stratus_credential_add';
export const CREDENTIAL_VIEW = 'stratus_credential';
export const CREDENTIAL_BLOCK = 'credential_value';
export const CREDENTIAL_INPUT = 'value';
// Under Slack's three-second acknowledgement window, with room for the ack
// itself to travel.
export const CREDENTIAL_ACK_MS = 2500;
// A reason is the agent's own text, shown to a person deciding whether to
// hand over a key; long enough to explain, short enough to read.
const CREDENTIAL_REASON_LIMIT = 300;

export const credentialWhose = (agentName: string, scope: CredentialScope): string =>
  scope === 'agent'
    ? `for ${agentName} only`
    : `stored for the whole fleet, granted to ${agentName} (other agents need it in their own soul)`;

/**
 * What answering means when the agent asked for the key in a variable,
 * said before anything is typed: the approval covers the binding too.
 * `agentName` arrives escaped; the variable passed the gateway's rule, so
 * it is letters, digits and underscores.
 */
export const credentialShellLine = (agentName: string, env: string): string =>
  `${agentName}'s shell commands will be able to read this as \`${env}\`, so ${agentName} can see the value.`;

/**
 * The request as it appears in the conversation. What it says about the
 * value is the promise the form keeps: straight to the credential store,
 * never into the thread, and never over a key already there.
 */
/**
 * Where a form shown away from its conversation was asked from, so an
 * approver can tell a pager call from a stranger's thread on another
 * channel. The kind is the gateway's, but it comes from session metadata,
 * so it is escaped and kept short.
 */
const credentialAskedFromLine = (askedFrom: string): string => {
  if (askedFrom === 'schedule') {
    return 'Asked from a scheduled turn, not here.';
  }
  if (askedFrom === 'api') {
    return 'Asked from a turn with no chat conversation (the control API), not here.';
  }
  const kind = askedFrom.length > 40 ? `${wholeCharactersUpTo(askedFrom, 40)}…` : askedFrom;
  return `Asked from a ${escapeSlackText(kind)} conversation, not here.`;
};

export const credentialRequestBlocks = (
  agentName: string,
  name: string,
  scope: CredentialScope,
  reason: string | undefined,
  requestId: string,
  replace = false,
  env?: string,
  askedFrom?: string,
): SlackBlock[] => {
  const shortReason = reason !== undefined && reason.length > CREDENTIAL_REASON_LIMIT
    ? `${wholeCharactersUpTo(reason, CREDENTIAL_REASON_LIMIT)}…`
    : reason;
  return [
    {
      type: 'section',
      text: {
        type: 'mrkdwn',
        text: replace
          ? `*${escapeSlackText(agentName)}* is asking for a new value for a credential it holds: \`${escapeSlackText(name)}\`, ${credentialWhose(escapeSlackText(agentName), scope)}.`
          : `*${escapeSlackText(agentName)}* is asking for a credential: \`${escapeSlackText(name)}\`, ${credentialWhose(escapeSlackText(agentName), scope)}.`,
      },
    },
    ...(shortReason !== undefined
      ? [{ type: 'section', text: { type: 'mrkdwn', text: `_${escapeSlackText(agentName)} says:_ ${escapeSlackText(shortReason)}` } }]
      : []),
    ...(env !== undefined
      ? [{ type: 'section', text: { type: 'mrkdwn', text: `*${credentialShellLine(escapeSlackText(agentName), escapeSlackText(env))}*` } }]
      : []),
    ...(askedFrom !== undefined
      ? [{ type: 'context', elements: [{ type: 'mrkdwn', text: credentialAskedFromLine(askedFrom) }] }]
      : []),
    {
      type: 'context',
      elements: [{
        type: 'mrkdwn',
        text: replace
          ? 'Only an approver can replace it. The new value goes straight to the credential store, never into this conversation, and the stored one is kept until it saves.'
          : 'Only an approver can add it. The value goes straight to the credential store, never into this conversation, and a key already stored is never replaced by an add.',
      }],
    },
    {
      type: 'actions',
      elements: [{
        type: 'button',
        action_id: CREDENTIAL_ADD_ACTION,
        style: 'primary',
        value: requestId,
        text: { type: 'plain_text', text: replace ? 'Replace credential' : 'Add credential' },
      }],
    },
  ];
};
