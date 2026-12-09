import { codeRunsOf, linkRunsOf, tableRunsOf } from './mrkdwn.ts';

/**
 * Where a name is not a name: code, Slack markup (a mention, channel or
 * link already written as `<…>`), a Markdown link, a web address, and a
 * table, which goes out as table text. Half-open `[start, end)`.
 *
 * Code, links and tables come from the renderer's own readings of them, so
 * what is protected here is what goes out as code, a link or a table. The
 * two patterns left are linear: neither class can run into the next
 * match's start, and a scheme is short.
 */
const protectedRanges = (text: string): Array<{ start: number; end: number }> => {
  const ranges = [...codeRunsOf(text).map(({ start, end }) => ({ start, end })), ...linkRunsOf(text), ...tableRunsOf(text)];
  for (const pattern of [/<[^<>\n]*>/g, /\b[a-z][a-z0-9+.-]{0,31}:\/\/\S+/gi]) {
    for (const match of text.matchAll(pattern)) {
      ranges.push({ start: match.index, end: match.index + match[0].length });
    }
  }
  return ranges;
};

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * An agent's own words with the teammate agents it addresses turned into
 * real Slack mentions, so the agent it named hears it. Written as plain
 * text, `@Blair` or `Blair, …` reaches nobody: Slack notifies only on
 * `<@U…>`, and a teammate agent admits only a message that tags its bot.
 *
 * Two forms count: `@Name` anywhere, and `Name,` at the very start of the
 * message. A name anywhere else is talk about that agent, not to it, and
 * stays as written. So do code, links, mentions already in Slack markup,
 * web and mail addresses (a name that runs on into `.domain` is one),
 * tables, a longer word that starts with a name, and the posting agent's
 * own name (`self`).
 *
 * `teammates` is name → bot user id, matched in any case; the first entry
 * under a name wins it. Only agents' bots are named here, never people:
 * there is no name map for them.
 */
export const addressTeammates = (text: string, teammates: Iterable<readonly [string, string]>, self: string): string => {
  const ids = new Map<string, string>();
  for (const [name, id] of teammates) {
    const key = name.trim().toLowerCase();
    if (key.length > 0 && key !== self.toLowerCase() && id.length > 0 && !ids.has(key)) {
      ids.set(key, id);
    }
  }
  if (ids.size === 0 || text.length === 0) {
    return text;
  }
  const names = [...ids.keys()].sort((a, b) => b.length - a.length).map(escapeRegExp).join('|');
  const pattern = new RegExp(`^(\\s*)(${names})(?=,)|(?<![\\p{L}\\p{N}_@/\\\\])@(${names})(?![\\p{L}\\p{N}_-]|\\.[\\p{L}\\p{N}])`, 'giu');
  const ranges = protectedRanges(text);
  const isProtected = (at: number): boolean => ranges.some((range) => at >= range.start && at < range.end);
  return text.replace(pattern, (match: string, lead: string | undefined, opening: string | undefined, tagged: string | undefined, offset: number) => {
    const name = opening ?? tagged ?? '';
    const at = opening !== undefined ? offset + (lead ?? '').length : offset;
    const id = ids.get(name.toLowerCase());
    if (id === undefined || isProtected(at)) {
      return match;
    }
    return `${lead ?? ''}<@${id}>`;
  });
};
