import { readFileSync } from 'node:fs';
import { chmod, lstat, mkdir, open, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { assertDerivedStatePath } from './state-directory.ts';
import { GrantFileUnflushedError, replaceGrantFile } from './grant-file.ts';

import { describeCommandScope, parseCommandScope, sameScope, type CommandScope } from './commands.ts';
import { parseCommandNameGrant, type CommandNameGrant } from './compound.ts';
import { parseToolGrant, sameToolGrant, type ToolGrant } from './grants.ts';
import {
  describeDestinationGrant,
  parseDestinationGrant,
  sameDestinationGrant,
  type DestinationGrant,
} from './destinations.ts';
import { describeOriginScope, parseOriginScope, sameOriginScope, type OriginScope } from './origins.ts';

/**
 * What one agent may run unattended, beyond the built-in safe list.
 *
 * Per agent, because "always allow" is an answer about one identity's work
 * — a scope somebody granted Ava in a repository of theirs is not a scope
 * Juno inherits, and neither is a site.
 */
export interface CommandWhitelistStore {
  scopesFor(agentId: string): Promise<CommandScope[]>;
  remember(agentId: string, scope: CommandScope): Promise<void>;
}

/**
 * Which commands one agent may run unattended by name, inside its
 * workspace — see `compound.ts`. Its own interface so a host that stores
 * scopes need not store these; the policy then keeps them for the process.
 */
export interface CommandNameStore {
  commandNamesFor(agentId: string): Promise<CommandNameGrant[]>;
  rememberCommandName(agentId: string, grant: CommandNameGrant): Promise<void>;
}

/**
 * Which origins one agent may act on unattended — `commandFor`'s half of
 * the same file, for `originFor`.
 *
 * A separate interface rather than two more methods on the one above,
 * because they are separate answers: a host that judges commands need not
 * judge browser actions, and `createFileCommandWhitelist` returns one
 * object satisfying both because there is one file and an operator should
 * have one place to look.
 */
export interface OriginWhitelistStore {
  originsFor(agentId: string): Promise<OriginScope[]>;
  rememberOrigin(agentId: string, scope: OriginScope): Promise<void>;
}

/**
 * Which tools one agent may run unattended by name — the third answer in
 * the same file, for a gated tool that names no scope at all.
 *
 * Its own interface for the same reason the origin half is: a host that
 * judges commands need not keep standing grants, and the engine treats a
 * policy built without this the way it treats one built without a
 * whitelist — the answer holds for the process, and `headless` cannot use
 * it, because `headless` never asks anyone.
 */
export interface ToolGrantStore {
  toolGrantsFor(agentId: string): Promise<ToolGrant[]>;
  rememberTool(agentId: string, grant: ToolGrant): Promise<void>;
}

/**
 * Which conversations one agent may read or send to unattended — the
 * fourth answer in the same file, for a tool judged by destination
 * (`Tool.destinationFor`). See `destinations.ts`.
 */
export interface DestinationWhitelistStore {
  destinationsFor(agentId: string): Promise<DestinationGrant[]>;
  rememberDestination(agentId: string, grant: DestinationGrant): Promise<void>;
}

/** Everything one agent may do unattended beyond the built-in safe list, as one read. */
export interface AgentGrants {
  scopes: CommandScope[];
  /** Commands granted by name. Absent from a store that predates them. */
  commands?: CommandNameGrant[];
  origins: OriginScope[];
  tools: ToolGrant[];
  destinations: DestinationGrant[];
}

/**
 * One agent's grants as an operator reads them — every kind, each with the
 * line a listing shows. The one renderer for `stratus grants` and for
 * `GET /agents/:id/grants`, so a scope revokes by exactly the string both
 * of them print (`forgetScope` takes it).
 */
export interface AgentGrantsListing {
  scopes: Array<{ description: string; scope: CommandScope }>;
  /** Revoked by `command` through `forgetScope`, the same as a scope. */
  commands: CommandNameGrant[];
  origins: Array<{ origin: string; tool?: string; description: string }>;
  tools: ToolGrant[];
  destinations: Array<DestinationGrant & { description: string }>;
}

export const describeAgentGrants = (grants: AgentGrants): AgentGrantsListing => ({
  scopes: grants.scopes.map((scope) => ({ description: describeCommandScope(scope), scope })),
  commands: [...(grants.commands ?? [])],
  origins: grants.origins.map((scope) => ({
    origin: scope.origin,
    ...(scope.tool !== undefined ? { tool: scope.tool } : {}),
    description: describeOriginScope(scope),
  })),
  tools: [...grants.tools],
  destinations: grants.destinations.map((grant) => ({ ...grant, description: describeDestinationGrant(grant) })),
});

/**
 * The operator's view of one agent's file: all three kinds together, and
 * the way to take one back.
 *
 * Revocation lives here and not on the three engine-facing interfaces
 * above, because the engine never revokes — an operator does, through
 * `stratus grants revoke` or the control API — and a host implementing
 * only the half the engine reads should not have to implement the half it
 * does not. Each `forget` answers whether anything was removed, and a
 * removal is visible to the next call on this store at once: a revoked
 * grant that kept working until a restart would be a ratchet with a delay.
 */
export interface AgentGrantStore
  extends CommandWhitelistStore, CommandNameStore, OriginWhitelistStore, ToolGrantStore, DestinationWhitelistStore {
  grantsFor(agentId: string): Promise<AgentGrants>;
  /**
   * By the line the listing shows (`describeCommandScope`), since that is
   * what an operator has in front of them. Two stored scopes reading the
   * same are the same permission to a person, and both go — and so does a
   * by-name grant on that command (`grep`), which reads the same.
   */
  forgetScope(agentId: string, description: string): Promise<boolean>;
  forgetOrigin(agentId: string, origin: string): Promise<boolean>;
  forgetTool(agentId: string, tool: string): Promise<boolean>;
  /** Every grant on this destination, or only `tool`'s when one is named. */
  forgetDestination(agentId: string, destination: string, tool?: string): Promise<boolean>;
  /**
   * Every agent id with a grant file, sorted: the soul's, and any whose
   * soul is gone. A grant outlives its agent, and without this the only
   * way to find one was to already know the id. Names, not grants: the
   * listing is `grantsFor`. A host that omits it cannot answer the
   * question, and the control API says so (`501`) rather than reporting
   * nobody.
   */
  owners?(): Promise<string[]>;
}

interface WhitelistFile {
  version: number;
  scopes: CommandScope[];
  /**
   * Optional, and the version stays 1 — but only the *reading* direction is
   * clean, and the claim has to say so. A daemon predating origin scopes
   * reads a file carrying them as a file of command scopes, which is right:
   * it has no `browser.act` to judge with them. Its next `remember` then
   * rewrites the file without this key, so rolling a daemon back and
   * approving one shell command there discards every origin grant.
   *
   * Not guarded here, and deliberately. What would prevent it is the state
   * schema stamp, which makes a rolled-back build refuse to write under
   * `~/.stratus` at all — reserved for migrations, and far too blunt for an
   * additive key. The loss also fails in the safe direction: a grant that
   * vanishes means the call asks again, or is refused in `headless`, and
   * the log names the site it fell outside. `docs/guides/updating.md` says
   * so where rolling back is documented.
   */
  origins?: OriginScope[];
  /**
   * The standing tool grants, on the same terms as `origins`: additive,
   * version still 1, and dropped by a rolled-back daemon's next write. The
   * loss fails the same safe way — the tool asks again, or is refused in
   * `headless`, and the log names it.
   */
  tools?: ToolGrant[];
  /** Per-conversation grants, on the same additive terms as `origins`. */
  destinations?: DestinationGrant[];
  /**
   * Commands granted by name, on the same additive terms — and here the
   * rollback direction is the one that matters. A daemon predating them
   * ignores this key rather than reading `grep` as a scope with no
   * arguments, which it would honor anywhere on disk without the workspace
   * check these depend on. Its next write drops them: the command asks
   * again.
   */
  commands?: CommandNameGrant[];
}

const WHITELIST_VERSION = 1;

/** What one agent's file grants, as this store holds it in memory. */
type Grants = AgentGrants & { commands: CommandNameGrant[] };

/**
 * `<agentsDirectory>/<id>/whitelist.json` — inside the agent's own state
 * directory, beside its sessions and its memories, rather than the
 * `<id>.whitelist.json` file it used to be in the shared one.
 *
 * Per-agent *directory* rather than a per-agent file in a shared one is
 * what per-agent state is: a store is opened on one agent's path, so
 * there is no read that could return another agent's grants. The soul
 * stays a file in the parent directory — it is the operator's input, not
 * the agent's state.
 *
 * The one implementation of the rule. `@stratusagent/state`'s layout
 * migration imports it rather than re-deriving the join, which is how the
 * file the daemon reads and the file the migration writes cannot drift
 * apart.
 */
export const whitelistPathFor = (directory: string, agentId: string): string =>
  path.join(directory, agentId, 'whitelist.json');

/**
 * Where the same grants lived before the per-agent directory —
 * `<agentsDirectory>/<id>.whitelist.json`.
 *
 * Kept because the move needs a bracket: it happens with the daemon
 * stopped, since a serving daemon of the older build holds its grants
 * cached and would write a later revocation back to this path, leaving the
 * moved file claiming a grant the operator had taken away. Until that
 * bracket comes, the file is still here and still authoritative — see
 * {@link resolveWhitelistPath}.
 */
export const LEGACY_WHITELIST_SUFFIX = '.whitelist.json';

export const legacyWhitelistPathFor = (directory: string, agentId: string): string =>
  path.join(directory, `${agentId}${LEGACY_WHITELIST_SUFFIX}`);

/**
 * The file that actually holds this agent's grants right now.
 *
 * The agent's own directory once the layout migration has run, and the old
 * `<id>.whitelist.json` while it is still pending — a read that looked only
 * at the new path in that window would report an agent with no standing
 * grants at all, which is a misleading answer about a security-relevant
 * list and, worse, the answer a *revocation* made through the still-serving
 * old daemon would be hidden behind.
 *
 * Reads resolve; writes never do — `save` always writes the new path, so
 * the daemon that owns the file after the move is the one that decides
 * where it lives.
 */
export const resolveWhitelistPath = async (
  home: string,
  directory: string,
  agentId: string,
): Promise<string> => {
  const current = whitelistPathFor(directory, agentId);
  // Before either `stat` below, because both follow links: an `agents/<id>`
  // pointing at another agent's directory resolves to *that* agent's
  // `whitelist.json`, and every read through here — `grantsFor`, the policy,
  // the audit listing — would report its standing permissions as this
  // agent's. Refused on the read path as well as the write, since inheriting
  // another identity's grants is the failure, not just recording them there.
  // Every component below the home, not just this one: a linked `agents/`
  // redirects the whole fleet's grants and answered "not a symlink" here
  // while the check looked only at `agents/<id>`.
  await assertDerivedStatePath(home, path.dirname(current), 'directory');
  // And the grant file itself: a real `agents/<id>/` can hold a linked
  // `whitelist.json`, which the `stat` below would follow and make
  // authoritative — the migration would then see the destination as
  // populated and archive the real legacy file, after which this agent
  // reads another's unattended grants and writes its revocations through
  // the link.
  await assertDerivedStatePath(home, current, 'file');
  try {
    await stat(current);
    return current;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw error;
    }
  }
  const legacy = legacyWhitelistPathFor(directory, agentId);
  // The same rule as `current` above, and the asymmetry is what made this
  // reachable: the migration discovers legacy files with `Dirent.isFile()`,
  // which reports a link as a link, so a symlinked `<id>.whitelist.json`
  // is never moved — while this `stat` follows it and makes its target
  // authoritative. The home is then stamped as migrated with the link
  // still in place, this resolver keeps answering from outside the home,
  // and `writeLegacy` opens and truncates whatever it points at.
  await assertDerivedStatePath(home, legacy, 'file');
  try {
    await stat(legacy);
    return legacy;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw error;
    }
  }
  return current;
};

/**
 * Thrown by `remember` for an agent whose whitelist exists but could not be
 * read. The policy catches it by type: the answer still holds for the
 * session, and the log says why it was not saved.
 */
export class WhitelistUnreadableError extends Error {
  constructor(file: string, reason: string) {
    super(`${file} could not be read (${reason}), so nothing is written over it. Fix the file and restart the daemon.`);
    this.name = 'WhitelistUnreadableError';
  }
}

/**
 * Thrown by a grant change when the host's `serializeWrite` could not take
 * its lock: nothing was changed. A `WhitelistUnreadableError` because the
 * bargain is the same one — an "always" answer holds for this process and
 * is not saved, a revoke reports a conflict — and every caller already
 * makes it by that type. Its own message, because there is nothing to fix
 * in the file, only something to wait for.
 */
class WhitelistBusyError extends WhitelistUnreadableError {
  constructor(agentId: string, cause: unknown) {
    super('', '');
    this.name = 'WhitelistBusyError';
    this.message = `${agentId}'s grants were not changed: ${cause instanceof Error ? cause.message : String(cause)} `
      + 'Try again; if it keeps happening, look for a `stratus grants` that is stuck.';
  }
}

/** A read the host's `serializeRead` could not serialize: transient, never cached. */
class GrantReadDeferred extends Error {
  readonly reason: string;

  constructor(cause: unknown) {
    const reason = cause instanceof Error ? cause.message : String(cause);
    super(reason);
    this.name = 'GrantReadDeferred';
    this.reason = reason;
  }
}

/**
 * The persistent tier of the scope resolution, on disk — every kind of
 * grant, in one file per agent: command scopes, origins, and the standing
 * tool grants an operator's "always allow" answers with.
 *
 * Written `0600` and replaced whole (see `replaceGrantFile`), like every
 * other file in `~/.stratus` that decides something: this one lists
 * commands that run, and sites that get clicked on, with nobody watching —
 * so another account on the machine appending a line to it is the whole
 * permission engine defeated. Each write is a new file at that mode, so a
 * looser one an older install left is not kept either.
 *
 * Scopes are cached in memory once read. A daemon therefore does not notice
 * a hand-edited file until it restarts — which is the right way round for a
 * file whose edits grant permissions, and the same bargain the credential
 * store makes. It is also why revocation is a method here rather than a
 * file edit: a `forget` through the daemon's own instance is the next
 * decision's answer, and the control API and `stratus grants` reach it that
 * way.
 */
export const createFileCommandWhitelist = (options: {
  directory: string;
  /**
   * The state home `directory` sits under, so the invariant can be asked
   * about every component rather than the last one — see
   * `assertDerivedStatePath`. `directory` is `<home>/agents`, and a link at
   * *it* redirects every agent's grants at once.
   */
  stateHome: string;
  /**
   * Where to say that a whitelist exists but could not be read. Once per
   * agent per process; a host that omits it gets the same behavior with
   * no line about it.
   */
  warn?: (line: string) => void;
  /**
   * Runs each read of a grant file's bytes, which is synchronous on
   * purpose: the daemon passes a cross-process lock here, and a lock other
   * code in the process can wait on must not be held across an `await`.
   *
   * The store caches what it reads for the life of the process, so a read
   * that lands in the middle of `stratus grants revoke` rewriting the file
   * caches the grant the CLI then reports as revoked (#184). Under the same
   * lock the revoke takes, the read is wholly before or wholly after it.
   * A host that omits it reads without one, as every host did before.
   *
   * If it throws without running the read, that read is taken as no grants
   * — the safe answer, which asks a human — and is not cached, so the next
   * call reads again. Reading through instead is the race.
   */
  serializeRead?: <T>(read: () => T) => T;
  /**
   * Runs each grant change — its read, its change, and its save — and
   * means the change starts from the file rather than from this process's
   * cache. The daemon passes the same cross-process lock as `serializeRead`.
   *
   * Without it, a write applied its change to what this process had cached
   * and wrote the lot back: landing after a `stratus grants revoke` that
   * rewrote the file, it restored the revoked grant, and landing before it,
   * the revoke's write dropped this one (#184). A host that omits it keeps
   * the cached read-modify-write, which is right when nothing else writes
   * the file. If it throws without running the change, the change is
   * refused with a `WhitelistUnreadableError`, and nothing is written.
   */
  serializeWrite?: <T>(write: () => Promise<T>) => Promise<T>;
}): AgentGrantStore => {
  /**
   * One read per agent per process, shared by everyone who asks — as a
   * promise, so two sessions asking for the same agent at once share the
   * read in flight rather than each missing an empty cache, each failing,
   * and each warning.
   *
   * Both grant lists come out of one read, because they come out of one
   * file: reading it twice would give a shell call and a browser call
   * different views of a file somebody edited between them.
   */
  const cache = new Map<string, Promise<Grants>>();
  /**
   * Files that exist and could not be read, by agent — never written over.
   * The path is kept beside the reason because the read resolves it (see
   * `resolveWhitelistPath`), and the refusal must name the file that
   * actually failed rather than the one a write would have gone to.
   */
  const unreadable = new Map<string, { file: string; reason: string }>();

  const read = (agentId: string): Promise<Grants> => {
    const cached = cache.get(agentId);
    if (cached) {
      return cached;
    }
    const reading = readFresh(agentId);
    cache.set(agentId, reading);
    return reading;
  };

  /**
   * The file's bytes, or undefined when there is no such file. Anything
   * else — a permission, a directory in the way — is the caller's to
   * report, because it means the grants exist and could not be read.
   */
  const serialize = options.serializeRead ?? (<T>(read: () => T): T => read());
  const readAt = (file: string): string | undefined => {
    let ran = false;
    try {
      return serialize(() => {
        ran = true;
        try {
          return readFileSync(file, 'utf8');
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
            return undefined;
          }
          throw error;
        }
      });
    } catch (error) {
      throw ran ? error : new GrantReadDeferred(error);
    }
  };

  const readFresh = async (agentId: string): Promise<Grants> => {
    let scopes: CommandScope[] = [];
    let origins: OriginScope[] = [];
    let tools: ToolGrant[] = [];
    let destinations: DestinationGrant[] = [];
    let commands: CommandNameGrant[] = [];
    // The agent id is a validated invariant by the time it reaches any
    // path join (see 03) — it is a single path segment or it was refused
    // at the parse boundary, so this does not re-check it.
    let file = await resolveWhitelistPath(options.stateHome, options.directory, agentId);
    try {
      let raw = readAt(file);
      if (raw === undefined) {
        // Resolved, then gone: the exclusive migration renames the legacy
        // `<id>.whitelist.json` into the agent's own directory, and a read
        // that resolved just before it finds nothing at the path it was
        // handed. Taking that as "this agent has no grants" is the most
        // expensive wrong answer this file can give — it is cached for the
        // process, and the next "always" writes that emptiness plus one
        // new scope to the current path, over every grant the migration
        // had just moved there. So the question is asked again: the second
        // resolve sees the world after the rename. A path that comes back
        // unchanged really is absent, which is the ordinary case of an
        // agent that has never been granted anything.
        const moved = await resolveWhitelistPath(options.stateHome, options.directory, agentId);
        if (moved !== file) {
          file = moved;
          raw = readAt(file);
        }
      }
      if (raw !== undefined) {
        const parsed = JSON.parse(raw) as Partial<WhitelistFile>;
        scopes = Array.isArray(parsed.scopes)
          ? parsed.scopes.map(parseCommandScope).filter((scope): scope is CommandScope => scope !== undefined)
          : [];
        origins = Array.isArray(parsed.origins)
          ? parsed.origins.map(parseOriginScope).filter((scope): scope is OriginScope => scope !== undefined)
          : [];
        tools = Array.isArray(parsed.tools)
          ? parsed.tools.map(parseToolGrant).filter((grant): grant is ToolGrant => grant !== undefined)
          : [];
        destinations = Array.isArray(parsed.destinations)
          ? parsed.destinations
            .map(parseDestinationGrant)
            .filter((grant): grant is DestinationGrant => grant !== undefined)
          : [];
        commands = Array.isArray(parsed.commands)
          ? parsed.commands
            .map(parseCommandNameGrant)
            .filter((grant): grant is CommandNameGrant => grant !== undefined)
          : [];
      }
    } catch (error) {
      if (error instanceof GrantReadDeferred) {
        // Nothing wrong with the file, so nothing marked against it, and
        // not cached: an agent must not lose its grants until a restart
        // over one read that had to wait too long.
        cache.delete(agentId);
        options.warn?.(
          `${file} was not read (${error.reason}); ${agentId} is treated as having no grants until the next call reads it.`,
        );
        return { scopes: [], origins: [], tools: [], destinations: [], commands: [] };
      }
      // No whitelist means no stored scopes, and is not worth failing a
      // turn over: the fallback is asking a human, which is where an agent
      // with no whitelist starts anyway — that case reaches here as an
      // `undefined` above, not as a throw. A whitelist that exists and
      // will not read is the same to this call and not the same to the
      // file: one hand-edited comma made a grant list read as empty with
      // no line about it, and the next "always" wrote a single new scope
      // over every grant it held. So it is said once, and `remember`
      // refuses. The path named is the one that actually failed, which is
      // why `file` is read here rather than resolved again.
      scopes = [];
      origins = [];
      tools = [];
      destinations = [];
      commands = [];
      const reason = error instanceof Error ? error.message : String(error);
      unreadable.set(agentId, { file, reason });
      options.warn?.(
        `${file} could not be read (${reason}); its scopes are ignored and "always" answers for ${agentId} `
          + 'are not saved over it until it is fixed and the daemon restarted.',
      );
    }
    return { scopes, origins, tools, destinations, commands };
  };

  /**
   * Every list, always — a write of one carries the others through
   * untouched. Persisting only the kind that changed would drop the rest
   * of a file this daemon had read and understood, which is the same data
   * loss the unreadable-file guard above exists to prevent.
   */
  const save = async (agentId: string, grants: Grants): Promise<void> => {
    // Whichever file is the agent's right now — see `resolveWhitelistPath`.
    // A write that always took the new path would fork the list while the
    // move is still pending.
    const target = await resolveWhitelistPath(options.stateHome, options.directory, agentId);
    const file: WhitelistFile = {
      version: WHITELIST_VERSION,
      scopes: grants.scopes,
      ...(grants.origins.length > 0 ? { origins: grants.origins } : {}),
      ...(grants.tools.length > 0 ? { tools: grants.tools } : {}),
      ...(grants.destinations.length > 0 ? { destinations: grants.destinations } : {}),
      ...(grants.commands.length > 0 ? { commands: grants.commands } : {}),
    };
    const body = `${JSON.stringify(file, null, 2)}\n`;
    const current = whitelistPathFor(options.directory, agentId);
    try {
      if (target === current) {
        // The agent's own directory, owner-only like every other per-agent
        // resource: it holds what this agent may do unattended.
        //
        // Never a symlink — see `isSymlinkedStateDirectory`. This is the call
        // site where following one is worst: a link into another agent's
        // directory makes two identities resolve the same `whitelist.json`,
        // so each inherits what the other was granted unattended and a
        // revocation for one silently revokes for both.
        const directory = path.dirname(target);
        await assertDerivedStatePath(options.stateHome, directory, 'directory');
        await mkdir(directory, { recursive: true, mode: 0o700 });
        // `mkdir`'s mode applies only to what it creates, so an `agents/<id>/`
        // an older build or an operator already left is whatever it was — and
        // this file is the one saying what the agent may do unattended, so a
        // group- or world-writable directory lets another local account
        // replace it wholesale and hand the agent grants nobody approved.
        // The memory and session stores tighten on the same reasoning; this
        // was the third site of that rule and the one it mattered most at.
        await chmod(directory, 0o700);
        await replaceGrantFile(target, body);
      } else {
        await writeLegacy(target, current, body);
      }
    } catch (error) {
      if (error instanceof GrantFileUnflushedError) {
        // The new list is already in place; only the flush after the rename
        // failed. A cache still holding the old list would keep honoring a
        // grant the file no longer has, so it follows the file here too, and
        // the caller still hears that the change may not survive a crash.
        cache.set(agentId, Promise.resolve(grants));
      }
      throw error;
    }
    // The cache is updated only once the file holds the same thing, and the
    // direction that matters is revocation. Updating it first meant a write
    // that failed — a read-only mount, a full disk — still dropped the grant
    // from the daemon's live view while leaving it in the file: the operator
    // is told the revoke failed, the agent stops being able to act anyway,
    // and the grant they thought they had removed comes back at the next
    // restart. A grant that returns from the dead is the ratchet this whole
    // step exists to prevent, so the cache follows the file rather than
    // leading it. Writes are serialized per agent, so a reader mid-write
    // sees the old grants, which is what the file still says.
    cache.set(agentId, Promise.resolve(grants));
  };

  /**
   * Write the old file *without* being able to create it.
   *
   * There is a gap between resolving the path and writing it, and the
   * exclusive migration can rename the file away inside it. A plain
   * `writeFile` would then recreate the old name after the move had already
   * copied and stamped — leaving the grants the daemon now reads missing
   * this write, and a legacy file on disk that makes the next `start()`
   * refuse the home as un-migrated, forever, because the migration is
   * recorded as done.
   *
   * Opening without `O_CREAT` closes it, because a rename moves the inode
   * rather than the bytes: either the open succeeds and the write lands in
   * that file — following it to its new name if the move happens next — or
   * it fails with ENOENT because the move already happened, and the write
   * goes to where the grants now live. Neither outcome leaves a file behind
   * that nothing will read again.
   *
   * This is the one grant write still made in place. A legacy file lives
   * only until the migration moves it, and replacing it whole means
   * creating its name, which is exactly what this must not do.
   */
  const writeLegacy = async (legacy: string, current: string, body: string): Promise<void> => {
    let handle;
    try {
      handle = await open(legacy, 'r+');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw error;
      }
      await mkdir(path.dirname(current), { recursive: true, mode: 0o700 });
      await replaceGrantFile(current, body);
      return;
    }
    try {
      await handle.chmod(0o600);
      await handle.truncate(0);
      await handle.write(body, 0, 'utf8');
    } finally {
      await handle.close();
    }
  };

  /**
   * Read-modify-write runs one at a time per agent.
   *
   * Every grant is "read what is there, add one, write it all back", and
   * the read yields — so two answers settling together both saw the file
   * before either changed it, and the second write drops the first grant.
   * It bites hardest across the two kinds now that one file holds both: a
   * shell "always" and a browser "always" resolved in the same moment, and
   * whichever landed second silently deleted the other agent's site grant.
   * Serializing also means only one write is ever in flight on the file,
   * so two overlapping writes cannot leave a mixed one behind.
   *
   * A queue, like the browser pool's admission: the work is short, and the
   * alternative (reserving and unwinding) is the same serialization with
   * more ways to leak a reservation. The tail swallows failures, so one
   * grant that throws does not reject every grant queued behind it — the
   * caller still sees its own rejection, because that is `queued`.
   */
  const writes = new Map<string, Promise<unknown>>();

  const serialized = <T>(agentId: string, work: () => Promise<T>): Promise<T> => {
    const serializeWrite = options.serializeWrite;
    const guarded = serializeWrite
      ? async (): Promise<T> => {
        let ran = false;
        try {
          return await serializeWrite(() => {
            ran = true;
            return work();
          });
        } catch (error) {
          throw ran ? error : new WhitelistBusyError(agentId, error);
        }
      }
      : work;
    const queued = (writes.get(agentId) ?? Promise.resolve()).then(guarded, guarded);
    writes.set(agentId, queued.then(() => undefined, () => undefined));
    return queued;
  };

  /**
   * What a change starts from: the file itself when the host serializes
   * writes, since another process may have rewritten it since this one
   * cached it, and the cache otherwise. A fresh read that succeeds clears
   * an earlier failure, and becomes the cache.
   */
  const readForChange = async (agentId: string): Promise<Grants> => {
    if (!options.serializeWrite) {
      return read(agentId);
    }
    unreadable.delete(agentId);
    const fresh = readFresh(agentId);
    cache.set(agentId, fresh);
    return fresh;
  };

  /** Nothing is written over a grant list nobody could read. */
  const refuseIfUnreadable = (agentId: string): void => {
    const failed = unreadable.get(agentId);
    if (failed !== undefined) {
      throw new WhitelistUnreadableError(failed.file, failed.reason);
    }
  };

  return {
    async scopesFor(agentId) {
      return [...(await read(agentId)).scopes];
    },
    async remember(agentId, scope) {
      // The read is inside the queue, not before it: a grant that started
      // from a snapshot taken before the one ahead of it saved would write
      // that one back out of existence, which is the whole race.
      return serialized(agentId, async () => {
        const grants = await readForChange(agentId);
        refuseIfUnreadable(agentId);
        if (grants.scopes.some((existing) => sameScope(existing, scope))) {
          return;
        }
        await save(agentId, { ...grants, scopes: [...grants.scopes, scope] });
      });
    },
    async commandNamesFor(agentId) {
      return [...(await read(agentId)).commands];
    },
    async rememberCommandName(agentId, grant) {
      return serialized(agentId, async () => {
        const grants = await readForChange(agentId);
        refuseIfUnreadable(agentId);
        // Replaces rather than skips, so the row carries the latest answer.
        const kept = grants.commands.filter((existing) => existing.command !== grant.command);
        await save(agentId, { ...grants, commands: [...kept, grant] });
      });
    },
    async originsFor(agentId) {
      return [...(await read(agentId)).origins];
    },
    async rememberOrigin(agentId, scope) {
      return serialized(agentId, async () => {
        const grants = await readForChange(agentId);
        refuseIfUnreadable(agentId);
        if (grants.origins.some((existing) => sameOriginScope(existing, scope))) {
          return;
        }
        await save(agentId, { ...grants, origins: [...grants.origins, scope] });
      });
    },
    async toolGrantsFor(agentId) {
      return [...(await read(agentId)).tools];
    },
    async rememberTool(agentId, grant) {
      return serialized(agentId, async () => {
        const grants = await readForChange(agentId);
        refuseIfUnreadable(agentId);
        // Replaces rather than skips: the new row carries the package the
        // operator was just shown, and a stale row for the same name would
        // otherwise shadow it in the listing. See `sameToolGrant`.
        const kept = grants.tools.filter((existing) => !sameToolGrant(existing, grant));
        await save(agentId, { ...grants, tools: [...kept, grant] });
      });
    },
    async destinationsFor(agentId) {
      return [...(await read(agentId)).destinations];
    },
    async rememberDestination(agentId, grant) {
      return serialized(agentId, async () => {
        const grants = await readForChange(agentId);
        refuseIfUnreadable(agentId);
        // Replaces rather than skips, so the row carries the latest answer.
        const kept = grants.destinations.filter((existing) => !sameDestinationGrant(existing, grant));
        await save(agentId, { ...grants, destinations: [...kept, grant] });
      });
    },
    async owners() {
      // The directory the way every read checks a path below the home: a
      // linked `agents/` would list another tree's ids as this fleet's.
      await assertDerivedStatePath(options.stateHome, options.directory, 'directory');
      let entries;
      try {
        entries = await readdir(options.directory, { withFileTypes: true });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          return [];
        }
        throw error;
      }
      const ids = new Set<string>();
      for (const listed of entries) {
        // Some filesystems (NFS, SMB, FUSE) don't say what an entry is, and
        // skipping those would leave an agent out of an audit list; ask.
        const known = listed.isDirectory() || listed.isFile() || listed.isSymbolicLink();
        const entry = known ? listed : Object.assign(await lstat(path.join(options.directory, listed.name)), { name: listed.name });
        // Not followed, as `resolveWhitelistPath` refuses to follow them:
        // a linked `agents/<id>` or `whitelist.json` is not this agent's.
        if (entry.isDirectory()) {
          const file = whitelistPathFor(options.directory, entry.name);
          // Only a file that isn't there is no grant file. Anything else
          // (a directory with no search permission, an I/O error) fails
          // the listing: an audit list that quietly leaves an agent out
          // reads as that agent holding nothing.
          const found = await lstat(file).catch((error: unknown) => {
            const code = (error as NodeJS.ErrnoException).code;
            if (code === 'ENOENT' || code === 'ENOTDIR') {
              return undefined;
            }
            throw error;
          });
          if (found?.isFile() === true) {
            ids.add(entry.name);
          }
        } else if (entry.isFile() && entry.name.endsWith(LEGACY_WHITELIST_SUFFIX)) {
          // Still authoritative until the layout migration moves it.
          ids.add(entry.name.slice(0, -LEGACY_WHITELIST_SUFFIX.length));
        }
      }
      return [...ids].filter((id) => id.length > 0).sort();
    },
    async grantsFor(agentId) {
      const grants = await read(agentId);
      return {
        scopes: [...grants.scopes],
        origins: [...grants.origins],
        tools: [...grants.tools],
        destinations: [...grants.destinations],
        commands: [...grants.commands],
      };
    },
    async forgetScope(agentId, description) {
      return serialized(agentId, async () => {
        const grants = await readForChange(agentId);
        refuseIfUnreadable(agentId);
        const kept = grants.scopes.filter((scope) => describeCommandScope(scope) !== description);
        const keptCommands = grants.commands.filter((grant) => grant.command !== description);
        if (kept.length === grants.scopes.length && keptCommands.length === grants.commands.length) {
          return false;
        }
        await save(agentId, { ...grants, scopes: kept, commands: keptCommands });
        return true;
      });
    },
    async forgetOrigin(agentId, origin) {
      return serialized(agentId, async () => {
        const grants = await readForChange(agentId);
        refuseIfUnreadable(agentId);
        const kept = grants.origins.filter((scope) => scope.origin !== origin);
        if (kept.length === grants.origins.length) {
          return false;
        }
        await save(agentId, { ...grants, origins: kept });
        return true;
      });
    },
    async forgetDestination(agentId, destination, tool) {
      return serialized(agentId, async () => {
        const grants = await readForChange(agentId);
        refuseIfUnreadable(agentId);
        const kept = grants.destinations.filter((grant) =>
          grant.destination !== destination || (tool !== undefined && grant.tool !== tool));
        if (kept.length === grants.destinations.length) {
          return false;
        }
        await save(agentId, { ...grants, destinations: kept });
        return true;
      });
    },
    async forgetTool(agentId, tool) {
      return serialized(agentId, async () => {
        const grants = await readForChange(agentId);
        refuseIfUnreadable(agentId);
        const kept = grants.tools.filter((grant) => grant.tool !== tool);
        if (kept.length === grants.tools.length) {
          return false;
        }
        await save(agentId, { ...grants, tools: kept });
        return true;
      });
    },
  };
};
