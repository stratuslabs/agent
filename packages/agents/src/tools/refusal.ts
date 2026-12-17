import type { JsonObject, Session } from '@stratusagent/core';

/**
 * A gated tool's `refusalFor`, from the checks its `execute` makes first.
 *
 * A gated call may be put to a person before it runs, and a person asked
 * about a call the tool then refuses for its input alone has said yes for
 * nothing, and is asked again for the fixed call. So each gated tool here
 * keeps those checks in one function, which `execute` calls first and
 * `refusalFor` calls through this: the text is the same either way, and
 * `execute` still refuses the call when nobody asked first.
 *
 * Only checks of the call's own input and session belong in `check`:
 * anything that asks the host (does this task exist, may this app post
 * there) can change while a person decides, so it stays in `execute`.
 */
export const refusalOf = (check: (input: JsonObject, session: Session) => unknown) =>
  (input: JsonObject, session: Session): string | undefined => {
    try {
      check(input, session);
      return undefined;
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  };
