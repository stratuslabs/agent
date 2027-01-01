/**
 * Markdown as a model writes it, in the spelling Slack actually renders.
 *
 * Slack's mrkdwn is not Markdown, and the gap is not cosmetic: `**bold**`
 * reaches a reader as four literal asterisks, and `## Heading` as a line
 * that starts with two hashes. Models write Markdown because that is what
 * every other surface here renders, and a soul should not have to know
 * which channel is carrying it, so the translation happens at the edge that
 * does know.
 *
 * This reads the reply once into tokens and renders from those. It replaced
 * a chain of regexes over the text, which was correct in the end and got
 * there the hard way: nine rounds of review, four of them the same defect —
 * a character disappearing from inside a code span — reached from four
 * unrelated directions. Nothing in a chain of rewrites holds a model of
 * what is code, so every rule had to rediscover it, and each could be wrong
 * on its own; one pair of rules in one commit turned out to disagree about
 * whether Slack pairs backticks across a newline. Deciding that once, here,
 * is the whole point of the shape.
 *
 * Three properties fall out of it rather than being enforced by a rule
 * each, and they are the ones every one of those defects violated:
 *
 * - **A code run is one token.** Nothing below can see inside it, rewrite
 *   part of it, or cut a line out of it — the newlines in a fence are not
 *   line breaks in this stream, so a `#` on a line of somebody's shell
 *   script is not a heading to be found.
 * - **A delimiter is matched to its partner, not to a pattern.** An
 *   emphasis run pairs across whatever sits between it and its closer, code
 *   included, so ``**the `fs.read` tool**`` is one bold run rather than two
 *   halves that never meet.
 * - **A wrapper is emitted only when its own character is not already loose
 *   in what it wraps.** Slack has one delimiter per style and no way to
 *   nest it, so `*a *b* c*` renders as neither bold nor text. One rule
 *   covers the heading that already contains bold, the bold run with a
 *   stray asterisk in it, and every pairing of the two.
 *
 * Only what differs is touched. Lists, block quotes, and inline code
 * already mean in mrkdwn what they mean in Markdown; rewriting them would
 * add ways to be wrong and fix nothing.
 */

import { NO_REPLY_MARKER } from '@stratusagent/core';

/**
 * The delimiters worth reading, and how many of each a style can spend.
 *
 * `least` is the shortest run that means anything. Two of them start at
 * two: a single `_` is already italic to Slack, and a single `~` is not a
 * delimiter to either dialect, so a run of one is text in both cases —
 * converting it could only change what a reader sees. A single `*` is the
 * one that has to move, since Markdown reads it as italic and Slack as
 * bold, so leaving it alone is the one thing that is certainly wrong.
 *
 * `most` is where the styles stop. Asterisks and underscores reach three,
 * which is bold and italic together; tildes have only the one style and
 * stop at two. Spending more than a style has is how characters go
 * missing: read as three, `~~~obsolete~~~` had two of its tildes charged
 * to a style that does not exist and simply vanished.
 */
const DELIMITERS: Readonly<Record<string, { readonly least: number; readonly most: number }>> = {
  '*': { least: 1, most: 3 },
  _: { least: 2, most: 3 },
  '~': { least: 2, most: 2 },
};

/** Where a link's two halves begin and end. Nothing else reads brackets. */
const BRACKETS = new Set(['[', ']', '(', ')']);

/**
 * A destination Slack will make a link of: a scheme it follows, and no
 * whitespace to end it early. A bare `[1](2)` in prose is not a link
 * anybody meant to follow. Parentheses are allowed, as Markdown allows
 * them, when they balance: `findLinks` only ever hands over the text up to
 * the `)` matching the link's own `(`.
 */
const LINK_DESTINATION = /^(?:https?:\/\/|mailto:)\S+$/;

/** How a destination begins: the scheme half of `LINK_DESTINATION`. */
const LINK_SCHEME = /^(?:https?:\/\/|mailto:)/;

/**
 * A link's label and address as they go between Slack's `<` and `>`. Slack
 * ends that markup at the first `>` and splits it at the first `|`, so a
 * label naming a menu path (`Settings > API keys`) or an address with a pipe
 * in its query was cut short, and the link stopped partway or pointed at
 * half the address. The label's `<` and `>` become the entities Slack shows
 * as those characters (its docs: `&`, `<` and `>` are its control
 * characters); a `|` in the label is already the label's, since the split
 * is at the first one. The address's `|`, `<` and `>` are percent-encoded,
 * which browsers and servers read as the same address — there is no entity
 * for `|`.
 */
const asLinkLabel = (text: string): string => text.replace(/[<>]/g, (char) => (char === '<' ? '&lt;' : '&gt;'));
const asLinkAddress = (address: string): string =>
  address.replace(/[|<>]/g, (char) => ({ '|': '%7C', '<': '%3C', '>': '%3E' })[char] ?? char);

/**
 * A heading's opening syntax: up to three spaces, its hashes, then air.
 *
 * What follows the air is deliberately not this pattern's business. The
 * text token holding the hashes ends wherever the first marker or snippet
 * begins, so `## **Title**` has nothing after the space to look at, and a
 * pattern that demanded some would read that line as prose. Whether a
 * heading has any content is asked later, of the rendered line, where the
 * answer does not depend on which token the content landed in.
 */
/**
 * Where a bare address may begin: a scheme Slack links, with the character
 * before it not one that would make it the middle of something else — a
 * word, a path, or Slack's own `<…>` and `<…|…>` markup, which is already
 * a link and is left exactly as written. Nor a `(`: that is where a
 * Markdown link's destination starts, and one that turns out not to be a
 * link stays as it was written, as it always has.
 */
const BARE_URL_START = /^(?:https?:\/\/|mailto:)[^\s<>()[\]`"|]/i;
const NOT_BEFORE_BARE_URL = /[\p{L}\p{N}<|(\/@&.+-]/u;

/**
 * Characters an address does not run through: whitespace, the brackets a
 * link label and Slack's markup are spelled with, a backtick, so a snippet
 * that follows an address is still a snippet, and `|`, which inside
 * `<…>` is Slack's label separator — `https://x/a|FAKE` sent whole would
 * show a link labelled FAKE. Parentheses are not among them:
 * `…/wiki/Function_(mathematics)` is one address, and only a `)` the
 * address never opened is cut from its end (see below).
 */
const BARE_URL_END = /[\s<>[\]`"|]/;

/**
 * Punctuation that ends a sentence or closes emphasis rather than ending
 * the address, as GFM's autolinks read it: in `see **https://x/a**.` the
 * address is `https://x/a`, and the `**.` is the sentence's. Not `;`:
 * `https://x/path;` keeps it, and only an entity-like `&hl;` at the end
 * comes off, whole (see `bareUrlAt`).
 */
const BARE_URL_TRAILING = /^[?!.,:*_~"]$/;

/** How long the bare address starting at `at` is, or 0 when none starts there. */
const bareUrlAt = (text: string, at: number): number => {
  // Schemes are case-insensitive: `HTTPS://x/*a*` is as much an address.
  const ch = text[at] ?? '';
  if ((ch !== 'h' && ch !== 'H' && ch !== 'm' && ch !== 'M') || !BARE_URL_START.test(text.slice(at, at + 9))) {
    return 0;
  }
  const before = text[at - 1];
  if (before !== undefined && NOT_BEFORE_BARE_URL.test(before)) {
    return 0;
  }
  let end = at;
  while (end < text.length && !BARE_URL_END.test(text[end] ?? '')) {
    end += 1;
  }
  // GFM's rule, both halves until neither applies: sentence punctuation
  // comes off the end, and so does a `)` with no `(` of its own in the
  // address — `(see https://x/a)` is a parenthesis around an address,
  // `https://x/f_(m)` an address with one in it. The balance is counted
  // once and kept as characters come off, so a reply ending in thousands
  // of `)` is one pass, not one recount per parenthesis.
  let opened = 0;
  let closed = 0;
  for (let index = at; index < end; index += 1) {
    if (text[index] === '(') {
      opened += 1;
    } else if (text[index] === ')') {
      closed += 1;
    }
  }
  for (;;) {
    const last = text[end - 1] ?? '';
    if (end > at && BARE_URL_TRAILING.test(last)) {
      end -= 1;
      continue;
    }
    if (last === ')' && closed > opened) {
      end -= 1;
      closed -= 1;
      continue;
    }
    // GFM again: a `;` ending something shaped like an entity reference,
    // `&` and letters or digits, is not the address's, and goes as a unit.
    // Any other `;` stays.
    if (last === ';') {
      let from = end - 2;
      while (from > at && /[A-Za-z0-9]/.test(text[from] ?? '')) {
        from -= 1;
      }
      if (from < end - 2 && text[from] === '&') {
        end = from;
        continue;
      }
    }
    break;
  }
  // Nothing after the scheme once trailing punctuation is gone is not an
  // address anybody can follow.
  return /^(?:https?:\/\/|mailto:)./i.test(text.slice(at, end)) ? end - at : 0;
};

const HEADING_OPENER = /^ {0,3}#{1,6}[ \t]+/;

/**
 * A heading's closing hashes, which Markdown allows and mrkdwn has no use
 * for. They only count as syntax when spaced off the text — without that,
 * `# C#` is a heading whose name loses its last character.
 */
const HEADING_CLOSER = /(?:[ \t]+#+)?\s*$/;

type Token =
  | { readonly kind: 'text'; readonly text: string }
  /** A backtick run and everything it holds, verbatim. `closed` is false for one still open at the end of the reply. */
  | { readonly kind: 'code'; readonly text: string; readonly closed: boolean }
  | { readonly kind: 'run'; readonly char: string; readonly length: number; readonly opens: boolean; readonly closes: boolean }
  | { readonly kind: 'punct'; readonly text: string }
  /** A bare web address, verbatim: what stands in it is part of the address, not markup. */
  | { readonly kind: 'url'; readonly text: string }
  | { readonly kind: 'break' };

/** The characters a token was written with, whatever it came to mean. */
const sourceOf = (token: Token): string => {
  switch (token.kind) {
    case 'run':
      return token.char.repeat(token.length);
    case 'break':
      return '\n';
    default:
      return token.text;
  }
};

/**
 * Where the run of exactly `length` backticks that closes an open one
 * begins, or -1. Exactly: a longer run is not a closer, which is the whole
 * point of writing a span as ``code with a ` in it`` and a fence as ````
 * when the block itself contains ```.
 */
const closingBacktickRun = (text: string, from: number, length: number): number => {
  const run = '`'.repeat(length);
  for (let at = text.indexOf(run, from); at !== -1; at = text.indexOf(run, at + 1)) {
    if (text[at - 1] !== '`' && text[at + length] !== '`') {
      return at;
    }
  }
  return -1;
};

/**
 * The reply as tokens.
 *
 * A code run may close on a later line and is one token the whole way.
 * That looks wasteful — two stray backticks paragraphs apart become one
 * long "span" whose contents go unconverted — and it was once changed to
 * end a span at its line for exactly that reason. That was wrong, and the
 * reason is the rule this file answers to: what Slack does with the message
 * decides, not what Markdown says. Slack pairs those backticks too, so the
 * text between them is what it renders as code, and rewriting a `**bold**`
 * in there would alter the contents of somebody's snippet. Prose left
 * unconverted is a cosmetic loss; code whose contents change is not, so the
 * doubt resolves toward protecting more.
 *
 * A run of three or more with no closer takes the rest of the reply, which
 * is what a fence still being streamed looks like on every edit before its
 * last. One or two unmatched backticks are the opposite case — text, since
 * "use the ` character" must not swallow what follows.
 */
const scan = (text: string): Token[] => {
  const tokens: Token[] = [];
  let plain = '';
  const flush = (): void => {
    if (plain.length > 0) {
      tokens.push({ kind: 'text', text: plain });
      plain = '';
    }
  };

  let at = 0;
  while (at < text.length) {
    const char = text[at] ?? '';

    if (char === '`') {
      let length = 1;
      while (text[at + length] === '`') {
        length += 1;
      }
      const close = closingBacktickRun(text, at + length, length);
      if (close === -1 && length < 3) {
        plain += '`'.repeat(length);
        at += length;
        continue;
      }
      flush();
      if (close === -1) {
        tokens.push({ kind: 'code', text: text.slice(at), closed: false });
        return tokens;
      }
      tokens.push({ kind: 'code', text: text.slice(at, close + length), closed: true });
      at = close + length;
      continue;
    }

    if (char === '\n') {
      flush();
      tokens.push({ kind: 'break' });
      at += 1;
      continue;
    }

    const delimiter = DELIMITERS[char];
    if (delimiter !== undefined) {
      let length = 1;
      while (text[at + length] === char) {
        length += 1;
      }
      const before = text[at - 1];
      const after = text[at + length];
      // A delimiter has to hug what it marks: `3 * 4 * 5` is arithmetic.
      // An underscore has to stand clear of a word as well, so that
      // `snake_case_name` is a name — which is why the two are separate
      // questions rather than one, since `a**b**c` is bold in Markdown and
      // reads that way in Slack too.
      const tight = length >= delimiter.least;
      const inWord = (side: string | undefined): boolean => side !== undefined && /[\p{L}\p{N}]/u.test(side);
      flush();
      tokens.push({
        kind: 'run',
        char,
        length,
        opens: tight && after !== undefined && !/\s/.test(after) && (char !== '_' || !inWord(before)),
        closes: tight && before !== undefined && !/\s/.test(before) && (char !== '_' || !inWord(after)),
      });
      at += length;
      continue;
    }

    const url = bareUrlAt(text, at);
    if (url > 0) {
      flush();
      tokens.push({ kind: 'url', text: text.slice(at, at + url) });
      at += url;
      continue;
    }

    if (BRACKETS.has(char)) {
      flush();
      tokens.push({ kind: 'punct', text: char });
      at += 1;
      continue;
    }

    plain += char;
    at += 1;
  }
  flush();
  return tokens;
};

interface Pair {
  readonly open: number;
  readonly close: number;
  /** How many of each run's characters the pair consumed: 1 italic, 2 bold, 3 both. */
  readonly use: number;
  /** Characters of the opening run nothing spent, which stay text outside this pair. */
  readonly before: number;
  /** The same for the closing run. */
  readonly after: number;
}

/**
 * Each closing run matched to the nearest opener still standing.
 *
 * A break clears the openers because emphasis does not cross a line in
 * either dialect — one stray marker at the end of a paragraph must not
 * italicize the next one. Nothing else clears them, and code in particular
 * does not: a run reaches its partner across a snippet, which is the
 * difference between ``**the `fs.read` tool**`` arriving as bold and
 * arriving as four asterisks.
 *
 * `inert` holds the characters of a link's destination, which are no more
 * markup than a snippet's are. A URL is written to be followed, and a `*`
 * in a path is part of the path: left pairable, the one in
 * `**[files](https://host/files/*.txt)**` closed the bold run that opened
 * before the link, and the address arrived as `/files/_.txt` — a URL
 * altered, which is the same defect as a snippet altered and was missed in
 * the same place, by not asking whether anything else in a reply is as
 * literal as code.
 */
const pairEmphasis = (
  tokens: readonly Token[],
  inert: ReadonlySet<number>,
  labelled: readonly number[],
): Map<number, Pair[]> => {
  // In creation order, which is innermost first at any run they share: a
  // closer answers the nearest opener before it reaches the one further
  // out, and an opener is spent from the end nearest what it marks.
  const made: Array<{ open: number; close: number; use: number }> = [];
  // What each run has left to spend. A run is not one marker but a purse:
  // `**bold and *italic***` ends on three asterisks that have two jobs, and
  // answering only the nearest opener left the outer `**` unanswered and
  // its asterisks on the line.
  const left = new Map<number, number>();
  // One stack per delimiter character rather than one for all of them. A
  // closer only ever answers an opener spelled the same way, so a single
  // stack means walking past every opener that is not: 32 000 asterisks
  // followed by 32 000 `~~` spent ten seconds discovering, each time, that
  // none of them was a tilde. Each stack is in position order, so its last
  // entry is the nearest opener of that character, and everything the
  // closer invalidates is at the end of some stack.
  const openers = new Map<string, number[]>(Object.keys(DELIMITERS).map((char) => [char, []]));
  // How far down a closer of a given kind still has to look. A closer that
  // found nothing tells every later closer of its kind that there is
  // nothing below it either, because the stack under it only ever shrinks
  // — without which the rule below would put back the walk over every
  // standing opener that the one-stack-per-character change took out.
  const floor = new Map<string, number>();

  tokens.forEach((token, index) => {
    if (token.kind === 'break') {
      for (const stack of openers.values()) {
        stack.length = 0;
      }
      return;
    }
    if (token.kind !== 'run' || inert.has(index)) {
      return;
    }
    const own = openers.get(token.char);
    const least = DELIMITERS[token.char]?.least ?? 1;
    const most = DELIMITERS[token.char]?.most ?? 1;
    let purse = token.length;
    let spent = false;
    // Each opener answers this closer at most once. Without that, a run
    // with characters to spare pairs with itself again — `****quad****`
    // would buy a second style with the asterisks it could not spend the
    // first time, where today they stay on the line as written.
    let ceiling = tokens.length;

    if (token.closes && own !== undefined) {
      while (purse >= least) {
        // Markdown's rule of three: where either half could face both ways,
        // runs whose lengths add to a multiple of three do not pair, unless
        // both are multiples of three. It is what keeps the `*` in
        // `**cost 2*3**` a multiplication sign — answered by the `**` before
        // it, it italicised `cost 2`, text the reply never marked at all, and
        // left the closing `**` with nothing.
        const kind = `${token.char}${token.length % 3}${token.opens ? 'o' : ''}`;
        const bottom = floor.get(kind) ?? -1;
        let candidate = -1;
        for (let slot = own.length - 1; slot >= 0; slot -= 1) {
          const standing = own[slot];
          if (standing === undefined || standing <= bottom) {
            break;
          }
          if (standing >= ceiling) {
            continue;
          }
          // A pair lies wholly inside a link's label or wholly outside it,
          // never half of each. There is no way to render one that straddles
          // the boundary — the label is written as `<url|label>`, so a
          // wrapper cannot begin outside it and end inside — and every
          // attempt to leaves characters behind: `*a [**b***](https://x)`
          // lost the link outright, and `*a [**b](https://x)***` lost the
          // asterisks the unrenderable pair had claimed.
          if (labelled[standing] !== labelled[index]) {
            continue;
          }
          const waiting = tokens[standing];
          if (waiting?.kind !== 'run') {
            continue;
          }
          const faces = token.opens || waiting.closes;
          const thirds = (waiting.length + token.length) % 3 === 0;
          const both = waiting.length % 3 === 0 && token.length % 3 === 0;
          if (!(faces && thirds && !both)) {
            candidate = standing;
            break;
          }
        }
        if (candidate === -1) {
          // Everything *before* this closer, not including it: a closer the
          // rule turned away is still an opener for what comes after, and
          // shutting the door on itself is what stopped `2*3 and 4*5`
          // pairing. Only worth recording while nothing has been spent —
          // once it has, this closer is not the one a later one can learn
          // from, because what it could not reach it never looked for.
          if (!spent) {
            floor.set(kind, index - 1);
          }
          break;
        }
        const purseOfOpener = left.get(candidate) ?? 0;
        const use = Math.min(purseOfOpener, purse, most);
        if (use < least) {
          break;
        }
        made.push({ open: candidate, close: index, use });
        left.set(candidate, purseOfOpener - use);
        purse -= use;
        spent = true;
        ceiling = candidate;
        // Everything opened inside the pair and never closed is text —
        // including whatever the rule above stepped over, which sits above
        // this one. The opener itself stays only while it has something
        // left to spend on a closer further along. Each entry is dropped
        // once however many closers pass over it, so the pass stays linear.
        for (const stack of openers.values()) {
          while (stack.length > 0 && (stack[stack.length - 1] ?? -1) > candidate) {
            stack.pop();
          }
        }
        if ((left.get(candidate) ?? 0) < least && own[own.length - 1] === candidate) {
          own.pop();
        }
      }
    }
    left.set(index, purse);
    // A run that spent anything closing does not go on to open: the
    // renderer enters a pair at its opening run and leaves past its
    // closing one, so a run that is both would have to be stopped at
    // twice, and the second stop is the one that does not exist yet.
    // `**bold***italic*` is bold then italic in Markdown and comes out as
    // two bold runs here, as it did before this branch.
    if (!spent && token.opens) {
      own?.push(index);
    }
  });

  // What is left of a run is text, and belongs to the outermost pair that
  // touches it — the last one made there, since pairs are made from the
  // inside out.
  const pairs = new Map<number, Pair[]>();
  const outermost = new Map<number, number>();
  made.forEach((entry, at) => {
    outermost.set(entry.open, at);
    outermost.set(entry.close, at);
  });
  made.forEach((entry, at) => {
    const pair: Pair = {
      open: entry.open,
      close: entry.close,
      use: entry.use,
      before: outermost.get(entry.open) === at ? left.get(entry.open) ?? 0 : 0,
      after: outermost.get(entry.close) === at ? left.get(entry.close) ?? 0 : 0,
    };
    const opening = pairs.get(entry.open);
    if (opening === undefined) {
      pairs.set(entry.open, [pair]);
    } else {
      // Outermost first, so the range it covers is entered before the ones
      // inside it and its markup is written to the outside of theirs.
      opening.unshift(pair);
    }
  });
  return pairs;
};

interface Link {
  readonly label: readonly [number, number];
  readonly destination: string;
  /** Every token the link's own syntax accounts for, so rendering skips them. */
  readonly through: number;
  /** `![alt](address)`: its `!` ends the text token before the `[`. */
  readonly image: boolean;
}

/**
 * Whether the `[` at `opener` opens an image: the text right before it
 * ends in a `!` that no backslash escapes. Counted, because escaping is a
 * matter of parity: in `\\![a](u)` the backslashes escape each other and
 * the `!` is the image's.
 */
const opensImage = (tokens: readonly Token[], opener: number): boolean => {
  const before = tokens[opener - 1];
  if (before?.kind !== 'text' || !before.text.endsWith('!')) {
    return false;
  }
  let slashes = 0;
  while (before.text[before.text.length - 2 - slashes] === '\\') {
    slashes += 1;
  }
  return slashes % 2 === 0;
};

/**
 * `[label](destination)`, the one construct Slack spells backwards.
 *
 * The destination is read as the characters it was written with, so a
 * snippet inside one is judged by what it says: `https://host/`a b`` has a
 * space in it and is not a destination, while `https://host/`b`` is. The
 * old rewrite could not see either — it matched a masked stand-in and had
 * to be told separately whether the thing behind it held whitespace.
 *
 * `<url|label>` is one line's worth of markup, so a link is one line. A
 * break between the brackets already ends the search, and a snippet with a
 * newline inside it has to as well: the newline is hidden in a single
 * token there, which is exactly what makes it easy to miss.
 */
const findLinks = (tokens: readonly Token[]): Map<number, Link> => {
  const links = new Map<number, Link>();
  // Where the `)` matching each `(` is, and how many snippets with a newline
  // in them have been passed. Both were walked per candidate, and a reply
  // can hold a great many candidates that come to nothing: `[x](` sixteen
  // thousand times sent every one of them looking through the whole of the
  // rest for a `)` that is not there.
  //
  // A destination holds no whitespace and no break, and the parentheses in
  // it balance, as Markdown has them: `…/wiki/Mercury_(planet)` is one
  // address, and the `)` that ends the link is the one matching its `(`.
  // So one pass pairs parentheses on a stack that whitespace and breaks
  // empty, and a candidate's destination ends at the partner of the `(`
  // after its `]`, or nowhere. A snippet or a bare address is one token
  // whose parentheses count too, since a destination is rebuilt from the
  // characters it was written with: in `https://h/`f(x`)` the `)` closes
  // the snippet's `(`, not the link. One closed inside a token can't end a
  // link, so the `(` it closes is left without a partner (-1 on the stack).
  const partner = new Array<number>(tokens.length).fill(-1);
  const opened: number[] = [];
  tokens.forEach((token, at) => {
    if (token.kind === 'punct' && token.text === '(') {
      opened.push(at);
    } else if (token.kind === 'punct' && token.text === ')') {
      const open = opened.pop();
      if (open !== undefined && open !== -1) {
        partner[open] = at;
      }
    } else if (token.kind === 'break' || /\s/.test(sourceOf(token))) {
      opened.length = 0;
    } else if (token.kind === 'code' || token.kind === 'url') {
      for (const char of token.text) {
        if (char === '(') {
          opened.push(-1);
        } else if (char === ')') {
          opened.pop();
        }
      }
    }
  });
  const wrapped = new Array<number>(tokens.length + 1).fill(0);
  for (let at = tokens.length - 1; at >= 0; at -= 1) {
    const token = tokens[at];
    wrapped[at] = (wrapped[at + 1] ?? 0) + (token?.kind === 'code' && token.text.includes('\n') ? 1 : 0);
  }

  // The `[`s still waiting for their `]`, nearest last, as Markdown keeps
  // them. One opener at a time lost the outer `[` of a README badge,
  // `[![build](…)](…)`, the moment the image's own `[` opened, so the link
  // around the image never formed; and a label holding brackets that pair,
  // `[see [1]](…)`, lost its opener to the `[1]`.
  const openers: number[] = [];
  // Links don't nest, so a link closes every `[` before it that opens no
  // image, the way Markdown has it: in `[a [b](u1)](u2)` the inner one is
  // the link. Images are not links and stay open: a link can sit in an
  // image's text, and an image in a link's. Kept as a mark rather than by
  // sweeping the stack, so a reply full of links costs one step each.
  let closedBefore = -1;

  for (let at = 0; at < tokens.length; at += 1) {
    const token = tokens[at];
    if (token?.kind === 'break') {
      openers.length = 0;
      continue;
    }
    if (token?.kind !== 'punct') {
      continue;
    }
    if (token.text === '[') {
      openers.push(at);
      continue;
    }
    if (token.text !== ']') {
      continue;
    }
    // A closing bracket spends its opener whether or not a destination
    // follows, the way Markdown's own does. Kept, it would let a `](…)`
    // further along the line reach back past the bracket that already
    // answered it: `[not a link] text](https://example.com)` became one
    // link over the lot, hiding the text in between inside a label.
    const opened = openers.pop() ?? -1;
    const candidate = opened < closedBefore && !opensImage(tokens, opened) ? -1 : opened;
    const after = tokens[at + 1];
    if (candidate === -1 || after?.kind !== 'punct' || after.text !== '(') {
      continue;
    }
    // Markdown allows an empty label; Slack's spelling has nowhere to put
    // one. `[](https://example.com)` became `<https://example.com|>`, which
    // is a link with no text for the reader to see or click, so the line
    // stays as it was written and the address stays visible in it.
    if (candidate + 1 === at) {
      continue;
    }
    const close = partner[at + 1] ?? -1;
    if (close === -1) {
      continue;
    }
    if ((wrapped[candidate + 1] ?? 0) - (wrapped[close] ?? 0) > 0) {
      continue;
    }
    // The scheme first, from the one token it has to sit in, before the
    // destination is built: building it is the expensive half, and `[x](a`
    // sixteen thousand times with as many `)` after them gives every
    // candidate a partner far along the line.
    const first = tokens[at + 2];
    if (first === undefined || !LINK_SCHEME.test(sourceOf(first))) {
      continue;
    }
    const destination = tokens.slice(at + 2, close).map(sourceOf).join('');
    if (!LINK_DESTINATION.test(destination)) {
      continue;
    }
    const image = opensImage(tokens, candidate);
    links.set(candidate, { label: [candidate + 1, at], destination, through: close, image });
    if (!image) {
      closedBefore = candidate;
    }
    at = close;
  }
  return links;
};

/**
 * A rendered fragment, and the three things a wrapper around it has to ask.
 *
 * `loose` is the set of delimiter characters standing in this text outside
 * any code — the ones Slack would try to pair. A wrapper whose own
 * character is in there cannot be emitted: Slack has one delimiter per
 * style and no way to nest it, so `*a *b* c*` renders as neither bold nor
 * plain text. It counts wrappers this pass emitted as well as markers it
 * left alone, which is why a heading that already contains bold is not
 * bolded again.
 */
interface Rendered {
  readonly text: string;
  readonly loose: ReadonlySet<string>;
  /** Holds a code run with no closer: nothing after it is prose to Slack. */
  readonly unclosed: boolean;
  /** Holds a code run with a newline in it, so this fragment is not one line. */
  readonly wraps: boolean;
}

/** What each style is spelled with once it is Slack's. */
const wrapperFor = (char: string, use: number): readonly [string, string] => {
  if (char === '~') {
    return ['~', '~'];
  }
  // Three is both styles at once, for either character that reaches it —
  // read as bold alone, `___important___` lost the italic half it asked
  // for while `***important***` kept it.
  if (use >= 3) {
    return ['*_', '_*'];
  }
  return char === '_' || use === 2 ? ['*', '*'] : ['_', '_'];
};

interface Context {
  readonly tokens: readonly Token[];
  readonly pairs: ReadonlyMap<number, readonly Pair[]>;
  readonly links: ReadonlyMap<number, Link>;
  /**
   * Text to use in place of a token's own — how a heading sheds its hashes
   * and an image its `!`. Only ever asked for one token's text, so a
   * heading can lay its own two over the reply's without copying them.
   */
  readonly edits: Pick<ReadonlyMap<number, string>, 'get'>;
}

type Run = Extract<Token, { readonly kind: 'run' }>;

/**
 * A range being rendered, and what encloses it.
 *
 * What the range has written so far is in the shared chunk list rather than
 * the frame: its markup goes on both ends of that, and appending to a list
 * is the only way to add to the front of something in constant time. `slot`
 * is the chunk reserved for the opening half before the range was entered,
 * filled in once the range is finished and its wrapper can be decided;
 * `after` is where the enclosing range picks back up — past the pair's
 * closing run, or past the whole of the link.
 *
 * The rest is what the range turned out to hold, which is what the wrapper
 * decision reads. Each one is folded into the enclosing frame on the way
 * out.
 */
interface FrameBase {
  readonly to: number;
  readonly loose: Set<string>;
  unclosed: boolean;
  wraps: boolean;
}

interface RangeFrame extends FrameBase {
  readonly kind: 'range';
}

interface PairFrame extends FrameBase {
  readonly kind: 'pair';
  readonly slot: number;
  readonly after: number;
  readonly open: Run;
  readonly close: Run;
  readonly use: number;
  /** What nothing spent of the opening and closing runs, for this pair to keep. */
  readonly spare: readonly [number, number];
}

interface LabelFrame extends FrameBase {
  readonly kind: 'label';
  readonly slot: number;
  readonly after: number;
  readonly link: Link;
}

type Frame = RangeFrame | PairFrame | LabelFrame;

/**
 * The tokens from `from` to `to`, rendered.
 *
 * What a pair encloses is a range in its own right, and so is a link's
 * label, which reads as recursion and was written that way. It cannot be:
 * nesting deep enough — a few thousand pairs one inside the next, which is
 * a runaway model or a pasted file, not a person — exhausted the call stack
 * and threw, and the throw lands in the edit timer, evaluated synchronously
 * outside anything catching, so the reply took the adapter down with it.
 * The depth lives in this array instead, where it costs an entry.
 *
 * Every range writes into one chunk list and nothing re-reads what it
 * wrote. Collecting each range's text and joining it into its enclosing
 * range copies everything below once per level, which is quadratic in the
 * nesting depth — 80 000 pairs took forty seconds of the adapter's event
 * loop, and the converter this replaced took milliseconds. A range reserves
 * its opening chunk before it starts and fills it in when it ends, so the
 * markup reaches the front of the range without moving what follows.
 */
const renderRange = (context: Context, from: number, to: number): Rendered => {
  const chunks: string[] = [];
  const stack: Frame[] = [{ kind: 'range', to, loose: new Set(), unclosed: false, wraps: false }];
  let at = from;
  // How many link labels enclose the current token. An address inside a
  // label is the label's text: `<https://x|<https://x>>` is not a link.
  let labels = 0;

  /** Text that is prose: it contributes whatever delimiters stand in it. */
  const write = (frame: Frame, text: string): void => {
    chunks.push(text);
    for (const char of text) {
      if (char in DELIMITERS) {
        frame.loose.add(char);
      }
    }
  };

  for (;;) {
    const frame = stack[stack.length - 1];
    if (frame === undefined) {
      return { text: '', loose: new Set(), unclosed: false, wraps: false };
    }
    const token = at < frame.to ? context.tokens[at] : undefined;

    if (token === undefined) {
      stack.pop();
      const parent = stack[stack.length - 1];
      // Only the range this call was asked for has nothing around it.
      if (frame.kind === 'range' || parent === undefined) {
        return { text: chunks.join(''), loose: frame.loose, unclosed: frame.unclosed, wraps: frame.wraps };
      }
      if (frame.kind === 'pair') {
        const [open, close] = wrapperFor(frame.open.char, frame.use);
        // The characters of a run nothing spent are text, and stay on the
        // outside of the pair where they were written. A run two pairs
        // share hands them to the outer one, so they are counted here
        // rather than taken from the run's own length.
        const before = frame.open.char.repeat(frame.spare[0]);
        const after = frame.close.char.repeat(frame.spare[1]);
        // Every character the wrapper is spelled with, not just its first:
        // `***both***` is written `*_…_*`, and an underscore already loose
        // inside it would break the italic half exactly as a stray asterisk
        // breaks the bold one.
        const nests = [...open].some((char) => frame.loose.has(char)) || frame.unclosed;
        // Only what this pair spends, for the same reason: the run may have
        // written the other half of somebody else's markup already.
        const kept = frame.open.char.repeat(frame.use);
        chunks[frame.slot] = nests ? before + kept : before + open;
        // Both halves are prose to whatever encloses this, wrappers this
        // pass emitted included — which is why a heading that already holds
        // bold is not bolded again.
        write(parent, nests ? frame.close.char.repeat(frame.use) + after : close + after);
        for (const char of chunks[frame.slot] ?? '') {
          if (char in DELIMITERS) {
            parent.loose.add(char);
          }
        }
      } else if (labels > 1) {
        // An image inside a link's label, a README badge, or a link inside
        // an image's: Slack's links don't nest, so the inner one goes out as
        // its text, and the outer one is what the reader follows. Its text
        // is the outer label's, escaped when that label closes, so each
        // chunk is still visited once however deep the nesting goes.
        labels -= 1;
        chunks[frame.slot] = '';
      } else {
        labels -= 1;
        // Everything after the slot is this label's text, each chunk
        // visited once when its one label closes.
        for (let index = frame.slot + 1; index < chunks.length; index += 1) {
          chunks[index] = asLinkLabel(chunks[index] ?? '');
        }
        chunks[frame.slot] = `<${asLinkAddress(frame.link.destination)}|`;
        chunks.push('>');
        // The destination is an address rather than markup, so its
        // delimiters pair with nothing — but they are still standing there,
        // and a wrapper spelled with one of them would break on them.
        for (const char of frame.link.destination) {
          if (char in DELIMITERS) {
            parent.loose.add(char);
          }
        }
      }
      for (const char of frame.loose) {
        parent.loose.add(char);
      }
      parent.unclosed = parent.unclosed || frame.unclosed;
      parent.wraps = parent.wraps || frame.wraps;
      at = frame.after;
      continue;
    }

    const link = context.links.get(at);
    if (link !== undefined && link.through < frame.to) {
      chunks.push('');
      stack.push({
        kind: 'label',
        to: link.label[1],
        loose: new Set(),
        unclosed: false,
        wraps: false,
        slot: chunks.length - 1,
        after: link.through + 1,
        link,
      });
      labels += 1;
      at = link.label[0];
      continue;
    }

    if (token.kind === 'run') {
      // Every pair this run opens, outermost first, so each is entered
      // before the ones it contains. A run can open more than one: the
      // three asterisks of `***a** b*` buy an italic that ends at the last
      // one and a bold that ends before it.
      // `<=`, not `<`: a pair inside another that ends on the same run
      // closes where its parent does. Nothing is expected to be filtered
      // out here — a pair never crosses a line, never leaves the pair
      // around it, and since pairing kept them out of link labels, never
      // leaves one of those either — but a pair dropped here would take
      // the characters it had claimed with it, so the condition earns its
      // place by making that impossible rather than by catching it.
      const here = (context.pairs.get(at) ?? []).filter((pair) => {
        const closer = context.tokens[pair.close];
        return pair.close <= frame.to && closer?.kind === 'run';
      });
      if (here.length > 0) {
        for (const pair of here) {
          const closer = context.tokens[pair.close];
          if (closer?.kind !== 'run') {
            continue;
          }
          chunks.push('');
          stack.push({
            kind: 'pair',
            to: pair.close,
            loose: new Set(),
            unclosed: false,
            wraps: false,
            slot: chunks.length - 1,
            // Past the closing run for every pair that ends on it, the
            // ones inside included: whatever encloses a pair sharing a run
            // ends on that same run, so it is finished either way and takes
            // its closing markup from the frame rather than from the token.
            after: pair.close + 1,
            open: token,
            close: closer,
            use: pair.use,
            spare: [pair.before, pair.after],
          });
        }
        at += 1;
        continue;
      }
      write(frame, sourceOf(token));
      at += 1;
      continue;
    }

    if (token.kind === 'code') {
      // Not through `write`: what stands in a snippet is not markup.
      chunks.push(token.text);
      frame.unclosed = frame.unclosed || !token.closed;
      frame.wraps = frame.wraps || token.text.includes('\n');
      at += 1;
      continue;
    }

    if (token.kind === 'url' && labels === 0) {
      // Spelled as Slack's own link so nothing around it decides where it
      // ends: written bare, `*https://x/a*` left Slack to guess whether the
      // closing asterisk was part of the address. Not through `write`,
      // because nothing inside the brackets is markup to Slack.
      //
      // Skip the wrapper when the URL alone fills a Slack message: adding
      // `<` and `>` would push it past the 4,000-character limit, and the
      // splitter has no way to keep a `<…>` that cannot fit in one message.
      if (token.text.length <= 3998) {
        chunks.push(`<${token.text}>`);
      } else {
        chunks.push(token.text);
      }
      at += 1;
      continue;
    }

    write(frame, context.edits.get(at) ?? sourceOf(token));
    at += 1;
  }
};

/**
 * One line, as a heading if it is one.
 *
 * A line here is what a reader sees, which is why the hashes inside a fence
 * were never a question: the fence is a single token and its newlines are
 * not breaks, so those lines do not exist to be mistaken for headings.
 *
 * The syntax is shed from the text tokens that actually hold it — the
 * opening hashes from the first, the closing ones from the last. When the
 * line ends inside a code run there is no last text token to take them
 * from, and nothing is taken: the `#` at the end of `` # show `value # ``
 * belongs to whoever wrote the snippet, and so does the whitespace beside
 * it. That is a property of where the characters are rather than a rule
 * about which of them are safe, which is what the rewrite it replaced kept
 * getting wrong — it measured the strip with a pattern that knew `[ \t]`
 * while the trim it guarded took a no-break space too.
 *
 * Bolding is the wrapper rule and two refusals of its own: a line that runs
 * past its own end, through a snippet with a newline in it, is no longer
 * the one line a heading is; and a line holding a fence nobody closed has
 * no prose left at its end to put the closing marker in.
 */
const renderLine = (context: Context, from: number, to: number): string => {
  const first = context.tokens[from];
  if (first?.kind !== 'text') {
    return renderRange(context, from, to).text;
  }
  // What the line already says in place of its tokens' own text: an
  // image's `!` is gone from the token before it before the hashes are.
  const firstText = context.edits.get(from) ?? first.text;
  const opener = HEADING_OPENER.exec(firstText);
  if (opener === null) {
    return renderRange(context, from, to).text;
  }

  // The heading's own edits, over the reply's rather than a copy of them:
  // copied for every heading, a reply of image headings was quadratic.
  const own = new Map<number, string>();
  own.set(from, firstText.slice(opener[0].length));
  const last = to - 1;
  const tail = last > from ? context.tokens[last] : undefined;
  if (last === from) {
    own.set(from, (own.get(from) ?? '').replace(HEADING_CLOSER, ''));
  } else if (tail?.kind === 'text') {
    own.set(last, (context.edits.get(last) ?? tail.text).replace(HEADING_CLOSER, ''));
  }
  const edits = { get: (index: number): string | undefined => own.get(index) ?? context.edits.get(index) };

  const heading = renderRange({ ...context, edits }, from, to);
  if (heading.text.length === 0) {
    return renderRange(context, from, to).text;
  }
  const plain = !heading.loose.has('*') && !heading.unclosed && !heading.wraps;
  return plain ? `*${heading.text}*` : heading.text;
};

/**
 * A code run in text as Slack will read it, and what it takes to cut one in
 * two: `opener` starts a continuation (a fence's whole first line, info
 * string included) and `closer` ends the part before the cut.
 */
export interface CodeRun {
  start: number;
  end: number;
  opener: string;
  closer: string;
}

/**
 * Whether two lines are the header and rule `renderTable` writes: a rule of
 * `─` crossed by `┼`, and a header whose `│` separators stand in exactly
 * those columns. The shape, not a single box-drawing line, because a log
 * that opens with a title and a `────` underline is somebody's text, and
 * repeating its first lines on every part would change it.
 */
const isGridHeader = (header: string, rule: string): boolean => {
  if (!/^─[─┼]*─$/.test(rule) || !rule.includes('┼')) {
    return false;
  }
  // In display columns, the unit the grid was padded in: counted any other
  // way, an emoji or a CJK character before a separator moved it.
  const crossings = columnsOf(rule, '┼');
  const separators = columnsOf(header, '│');
  return crossings.length === separators.length && crossings.every((column, index) => separators[index] === column);
};

/**
 * A fence's first line — and, for a table grid, the header and rule after
 * it, so a grid split across messages names its columns in every part
 * rather than leaving the later ones as rows nobody can read. A grid always
 * has two columns or more (see `renderTable`), so its rule always has a `┼`.
 */
const fenceOpener = (source: string, lineEnd: number): string => {
  const headerEnd = source.indexOf('\n', lineEnd + 1);
  const ruleEnd = headerEnd === -1 ? -1 : source.indexOf('\n', headerEnd + 1);
  const rule = ruleEnd === -1 ? '' : source.slice(headerEnd + 1, ruleEnd);
  const header = headerEnd === -1 ? '' : source.slice(lineEnd + 1, headerEnd);
  return isGridHeader(header, rule) ? source.slice(0, ruleEnd + 1) : source.slice(0, lineEnd + 1);
};

/**
 * Where the code runs sit in already-converted text, read by the same scan
 * that converts it — so the splitter agrees with the converter about what
 * is code, rather than keeping a second idea of it that drifts. Conversion
 * never touches a code token, so the runs of its output are the runs of its
 * input, and scanning it again finds them where they are.
 */
export const codeRunsOf = (text: string): CodeRun[] => {
  const runs: CodeRun[] = [];
  let at = 0;
  for (const token of scan(text)) {
    const source = sourceOf(token);
    if (token.kind === 'code') {
      let ticks = 0;
      while (source[ticks] === '`') {
        ticks += 1;
      }
      const fence = '`'.repeat(ticks);
      const lineEnd = source.indexOf('\n');
      runs.push(ticks >= 3 && lineEnd !== -1
        ? { start: at, end: at + source.length, opener: fenceOpener(source, lineEnd), closer: `\n${fence}` }
        : { start: at, end: at + source.length, opener: fence, closer: fence });
    }
    at += source.length;
  }
  return runs;
};

/**
 * Where the `[label](destination)` links are, as the converter finds them,
 * from the opening `[` through the closing `)`. Half-open `[start, end)`
 * character offsets, in order. Read by the same scan and the same
 * `findLinks` the converter uses, so a label with brackets inside code
 * counts as a link here exactly when it is rendered as one.
 */
export const linkRunsOf = (text: string): Array<{ start: number; end: number }> => {
  const tokens = scan(text);
  const starts: number[] = [];
  let offset = 0;
  for (const token of tokens) {
    starts.push(offset);
    offset += sourceOf(token).length;
  }
  starts.push(offset);
  return [...findLinks(tokens)].map(([opener, link]) => ({
    start: starts[opener] ?? 0,
    end: starts[link.through + 1] ?? offset,
  }));
};

/**
 * Slack's mrkdwn has no tables, so a GFM pipe table reached a thread as rows
 * of literal `|` and a `|---|---|` line (#217). A table becomes a code block
 * with its columns padded to line up — monospace reads as a grid in every
 * client — or, when that grid is wider than a phone shows without wrapping,
 * one line per row naming each value by its header.
 */
const TABLE_MAX_WIDTH = 60;

/**
 * A row's cells: outer pipes dropped, split on the pipes that are not
 * escaped. Read a character at a time, because escaping is a matter of
 * parity: in `a\\|b` the backslashes escape each other and the pipe
 * separates, which no single-character lookbehind can see.
 */
const readRow = (line: string): { cells: string[]; separated: boolean } => {
  const row = line.trim();
  const cells: string[] = [];
  let cell = '';
  let separated = false;
  let endedOnSeparator = false;
  for (let at = 0; at < row.length; at += 1) {
    const char = row[at] ?? '';
    endedOnSeparator = false;
    if (char === '\\' && at + 1 < row.length) {
      const next = row[at + 1] ?? '';
      cell += next === '|' ? '|' : `${char}${next}`;
      at += 1;
      continue;
    }
    if (char === '|') {
      cells.push(cell.trim());
      cell = '';
      separated = true;
      endedOnSeparator = true;
      continue;
    }
    cell += char;
  }
  if (!endedOnSeparator) {
    cells.push(cell.trim());
  }
  if (row.startsWith('|')) {
    cells.shift();
  }
  return { cells, separated };
};

const tableCells = (line: string): string[] => readRow(line).cells;

/**
 * Whether a line has a pipe the row reader splits on. A line whose only
 * pipe is escaped is prose, whatever follows it: `a\|b` over a `---`
 * underline is a sentence, not a one-column table.
 */
const isTableRow = (line: string): boolean => readRow(line).separated;

type Alignment = 'left' | 'right' | 'center';

/** The delimiter row's alignments, or nothing when the line is not one. */
const tableAlignments = (line: string): Alignment[] | undefined => {
  if (!line.includes('-')) {
    return undefined;
  }
  const cells = tableCells(line);
  if (!cells.every((cell) => /^:?-+:?$/.test(cell))) {
    return undefined;
  }
  return cells.map((cell) => (cell.startsWith(':') && cell.endsWith(':') ? 'center' : cell.endsWith(':') ? 'right' : 'left'));
};

/**
 * A cell as the grid shows it. Inside a code block Slack renders nothing,
 * so the emphasis and code markers a model wraps a cell in would show as
 * characters; they are dropped, and the words they marked stay. Which
 * markers are emphasis is the converter's own reading (`readEmphasis`), not
 * a second one: patterns written here missed italics and `***both***`, and
 * then stripped `2 ** 3 ** 4`, each a rule the converter already had.
 */
const plainCell = (cell: string): string => {
  const tokens = scan(cell);
  const spent = new Map<number, number>();
  for (const pairs of readEmphasis(tokens).pairs.values()) {
    for (const pair of pairs) {
      spent.set(pair.open, (spent.get(pair.open) ?? 0) + pair.use);
      spent.set(pair.close, (spent.get(pair.close) ?? 0) + pair.use);
    }
  }
  return tokens
    .map((token, index) => {
      if (token.kind === 'run') {
        return token.char.repeat(token.length - (spent.get(index) ?? 0));
      }
      if (token.kind === 'code' && token.closed) {
        let ticks = 0;
        while (token.text[ticks] === '`') {
          ticks += 1;
        }
        // CommonMark's rule, not a trim: one space comes off each side when
        // both sides have one and the code is not all spaces, so `  a  `
        // keeps the ` a ` it was written to show.
        const code = token.text.slice(ticks, -ticks);
        return code.startsWith(' ') && code.endsWith(' ') && code.trim().length > 0 ? code.slice(1, -1) : code;
      }
      return sourceOf(token);
    })
    .join('')
    // The one italic the converter leaves alone, because Slack already
    // reads `_x_` as italic outside code — inside the grid it would show.
    // Same hugging and word-boundary rule the converter applies to runs.
    .replace(/(?<![\p{L}\p{N}_])_(?=[^\s_])(.*?[^\s_])_(?![\p{L}\p{N}_])/gu, '$1');
};

/**
 * How many monospace columns text takes, counted per displayed character
 * (grapheme cluster): two for wide East Asian characters and any emoji —
 * `👨‍👩‍👧‍👦` is one glyph, not four — none for a stray combining mark, one
 * for the rest. A grid
 * padded by UTF-16 length put `漢` in one column and drew two, and every
 * separator after it moved. An approximation of Unicode's width tables,
 * which Slack's own font does not follow exactly either.
 */
const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

/** One displayed character's columns: what its first code point takes, or two for any emoji. */
const clusterWidth = (cluster: string): number => {
  // Flags (regional-indicator pairs), keycaps, and anything asking for
  // emoji presentation are emoji too, though none of them is pictographic.
  if (/[\p{Extended_Pictographic}\u{1f1e6}-\u{1f1ff}\u20e3\ufe0f]/u.test(cluster)) {
    return 2;
  }
  const code = cluster.codePointAt(0) ?? 0;
  if (/^[\p{Mn}\p{Me}\u200b-\u200f\ufe00-\ufe0f]/u.test(cluster)) {
    return 0;
  }
  const wide = (code >= 0x1100 && code <= 0x115f)
    || (code >= 0x2e80 && code <= 0x303e)
    || (code >= 0x3041 && code <= 0x33ff)
    || (code >= 0x3400 && code <= 0x4dbf)
    || (code >= 0x4e00 && code <= 0x9fff)
    || (code >= 0xa000 && code <= 0xa4cf)
    || (code >= 0xac00 && code <= 0xd7a3)
    || (code >= 0xf900 && code <= 0xfaff)
    || (code >= 0xfe30 && code <= 0xfe4f)
    || (code >= 0xff00 && code <= 0xff60)
    || (code >= 0xffe0 && code <= 0xffe6)
    || (code >= 0x20000 && code <= 0x3fffd);
  return wide ? 2 : 1;
};

const displayWidth = (text: string): number => {
  let width = 0;
  for (const { segment } of graphemes.segment(text)) {
    width += clusterWidth(segment);
  }
  return width;
};

/** The display columns at which `mark` stands in a line. */
const columnsOf = (line: string, mark: string): number[] => {
  const columns: number[] = [];
  let column = 0;
  for (const { segment } of graphemes.segment(line)) {
    if (segment === mark) {
      columns.push(column);
    }
    column += clusterWidth(segment);
  }
  return columns;
};

const pad = (text: string, width: number, alignment: Alignment): string => {
  const gap = width - displayWidth(text);
  if (alignment === 'right') {
    return `${' '.repeat(gap)}${text}`;
  }
  if (alignment === 'center') {
    const left = Math.floor(gap / 2);
    return `${' '.repeat(left)}${text}${' '.repeat(gap - left)}`;
  }
  return `${text}${' '.repeat(gap)}`;
};

/**
 * A header as a label in the list and one-column forms, which mrkdwn reads
 * like prose. Bold only when it holds no marker character at all — the
 * heading renderer's rule, since a loose `*` in `glob *.ts` pairs with the
 * wrapper's own; otherwise the
 * header goes as written, so its own markup is converted rather than
 * unwrapped — a header showing ``` in a code span kept only the three
 * backticks, and they opened a fence that ran to the end of the reply.
 */
const tableLabel = (header: string): string =>
  header.length === 0 ? '' : /[*_~`]/.test(header) ? header : `**${header}**`;

const renderTable = (header: string[], alignments: Alignment[], rows: string[][], forceList = false): string => {
  const columns = header.length;
  const fit = (row: string[]): string[] => Array.from({ length: columns }, (_, index) => row[index] ?? '');
  // One column has nothing to line up, so it is a list under its header.
  // It is also what keeps every grid recognisable when split: a grid always
  // has a `┼` in its rule, which a log's `────` underline never does.
  if (columns === 1) {
    const label = tableLabel(header[0] ?? '');
    const items = rows.map((row) => row[0] ?? '').filter((cell) => cell.length > 0).map((cell) => `• ${cell}`);
    return [...(label.length > 0 ? [label] : []), ...items].join('\n');
  }
  const grid = [header, ...rows.map(fit)].map((row) => row.map(plainCell));
  const widths = Array.from({ length: columns }, (_, index) => Math.max(...grid.map((row) => displayWidth(row[index] ?? ''))));
  const width = widths.reduce((sum, each) => sum + each, 0) + (columns - 1) * 3;
  // A backtick run in a cell could close the fence early, and a link inside
  // a code block is its source text rather than something to click — so a
  // table with either takes the list form, where mrkdwn reads the cells as
  // it reads prose. Links are found by the converter's own reader.
  // A bare address counts too, and so does Slack's own markup — `<@U…>`,
  // `<#C…>`, `<!here>`: Slack acts on all of them in prose and on none of
  // them inside a code block. Slack markup can't hold a bare `<`, so the
  // `<…>` classes leave it out, and a cell of crafted `<a:<a:…` is read in
  // linear time rather than rescanned from every `<`.
  const linked = [header, ...rows].some((row) => row.some((cell) =>
    readEmphasis(scan(cell)).links.size > 0
    || /\b(?:https?:\/\/|mailto:)\S|<[a-z][a-z0-9+.-]*:[^<>\s]+>|<[@#!][^<>\s]+>/i.test(cell)));
  if (!forceList && width <= TABLE_MAX_WIDTH && !linked && !grid.some((row) => row.some((cell) => cell.includes('```')))) {
    const line = (row: string[]): string =>
      row.map((cell, index) => pad(cell, widths[index] ?? 0, alignments[index] ?? 'left')).join(' │ ').trimEnd();
    const rule = widths.map((each) => '─'.repeat(each)).join('─┼─');
    return ['```', line(grid[0] ?? []), rule, ...grid.slice(1).map(line), '```'].join('\n');
  }
  // The list form names each value by its header, so a table with no rows
  // has nothing to name; its header is what it says, and it stays said.
  const headerOnly = header.map(tableLabel).filter((label) => label.length > 0).join(' · ');
  if (rows.length === 0) {
    return headerOnly;
  }
  const listed = rows
    .map(fit)
    .map((row) => row
      .map((cell, index) => ({ label: tableLabel(header[index] ?? ''), cell }))
      .filter(({ cell }) => cell.length > 0)
      .map(({ label, cell }) => (label.length > 0 ? `${label}: ${cell}` : cell))
      .join(' · '))
    .filter((line) => line.length > 0);
  return listed.length > 0 ? listed.join('\n') : headerOnly;
};

/**
 * The block-quote depth and the content after the markers. GFM permits up
 * to three spaces before each `>` and makes the space after it optional,
 * so `  > > x` and `>> x` and `> >x` are all depth 2 with content `x`.
 * Comparison is by depth, not by the raw spelling: two lines at the same
 * depth share a logical prefix regardless of whether they wrote it the
 * same way.
 */
const blockQuoteInfo = (line: string): { depth: number; contentStart: number } => {
  let at = 0;
  let depth = 0;
  while (at < line.length) {
    // Up to three leading spaces before each `>`.
    const mark = at;
    while (at < line.length && line[at] === ' ' && at - mark < 3) at += 1;
    if (at >= line.length || line[at] !== '>') {
      // The spaces were not part of a quote marker: roll back so they
      // remain in the content and isIndentedCode can see them.
      at = mark;
      break;
    }
    at += 1;
    depth += 1;
    // Optional single space after `>`.
    if (at < line.length && line[at] === ' ') at += 1;
  }
  return { depth, contentStart: at };
};

/** Four spaces or a tab: an indented code block, which no table row may be. */
const isIndentedCode = (line: string): boolean => /^(?: {4,}|\t)/.test(line);

/** A pipe table as GFM reads it, by line: `first` is its header line, `end` the line after its last row. */
interface TableBlock {
  first: number;
  end: number;
  header: string[];
  alignments: Alignment[];
  rows: string[][];
  quoteDepth: number;
}

/**
 * The reply's lines and every pipe table among them outside code. A table
 * inside a fence is somebody's text and stays as written — found by the
 * converter's own scan, so this agrees with it about what is code.
 */
const tablesOf = (text: string): { lines: string[]; tables: TableBlock[] } => {
  // Only a run that spans lines hides a table; an inline span in a cell is
  // part of the row, the way GFM reads it.
  const code = codeRunsOf(text).filter((run) => text.slice(run.start, run.end).includes('\n'));
  const lines = text.split('\n');
  // Runs and lines are both in order, so one pointer walks the runs: asking
  // every run about every line was quadratic in a reply of many snippets.
  const inCode: boolean[] = [];
  let offset = 0;
  let next = 0;
  for (const line of lines) {
    const start = offset;
    const end = offset + line.length;
    while (next < code.length && (code[next]?.end ?? 0) <= start) {
      next += 1;
    }
    const run = code[next];
    inCode.push(run !== undefined && run.start < end + 1 && start < run.end);
    offset = end + 1;
  }
  const tables: TableBlock[] = [];
  let at = 0;
  while (at < lines.length) {
    const headerLine = lines[at] ?? '';

    // A run of lines sharing a block-quote depth can hold a table whose
    // `>` marker would otherwise become a spurious cell.
    const bqHeader = blockQuoteInfo(headerLine);
    const stripped = bqHeader.depth > 0 ? headerLine.slice(bqHeader.contentStart) : headerLine;
    const nextRaw = lines[at + 1] ?? '';
    const bqNext = blockQuoteInfo(nextRaw);
    const nextStripped = bqHeader.depth > 0 && bqNext.depth === bqHeader.depth
      ? nextRaw.slice(bqNext.contentStart)
      : nextRaw;

    const quoteDepth = bqHeader.depth > 0 && bqNext.depth === bqHeader.depth ? bqHeader.depth : 0;
    const effectiveHeader = quoteDepth > 0 ? stripped : headerLine;
    const effectiveNext = quoteDepth > 0 ? nextStripped : nextRaw;

    const alignments = inCode[at] || inCode[at + 1] ? undefined : tableAlignments(effectiveNext);
    const header = tableCells(effectiveHeader);
    // Four spaces or a tab of indentation is an indented code block, not a
    // table — GFM allows a table at most three.
    const indented = isIndentedCode(effectiveHeader) || isIndentedCode(effectiveNext);
    if (alignments === undefined || indented || !isTableRow(effectiveHeader) || header.length !== alignments.length) {
      at += 1;
      continue;
    }
    const rows: string[][] = [];
    let next = at + 2;
    while (next < lines.length && !inCode[next]) {
      const rowLine = lines[next] ?? '';
      if (quoteDepth > 0) {
        const bqRow = blockQuoteInfo(rowLine);
        if (bqRow.depth !== quoteDepth) break;
        const rowContent = rowLine.slice(bqRow.contentStart);
        if (isIndentedCode(rowContent) || !isTableRow(rowContent)) break;
        rows.push(tableCells(rowContent));
      } else {
        if (isIndentedCode(rowLine) || !isTableRow(rowLine)) break;
        rows.push(tableCells(rowLine));
      }
      next += 1;
    }
    tables.push({ first: at, end: next, header, alignments, rows, quoteDepth });
    at = next;
  }
  return { lines, tables };
};

/**
 * Where the reply's pipe tables are, header to last row, as the renderer
 * below finds them: anything there goes out as table text, whatever it
 * says. Half-open `[start, end)` character offsets, in order.
 */
export const tableRunsOf = (text: string): Array<{ start: number; end: number }> => {
  const { lines, tables } = tablesOf(text);
  const starts: number[] = [];
  let offset = 0;
  for (const line of lines) {
    starts.push(offset);
    offset += line.length + 1;
  }
  return tables.map(({ first, end }) => ({
    start: starts[first] ?? 0,
    end: (starts[end - 1] ?? 0) + (lines[end - 1] ?? '').length,
  }));
};

/** The reply with every pipe table outside code rendered for Slack. */
const renderTables = (text: string): string => {
  const { lines, tables } = tablesOf(text);
  const out: string[] = [];
  let at = 0;
  for (const { first, end, header, alignments, rows, quoteDepth } of tables) {
    for (let line = at; line < first; line += 1) {
      out.push(lines[line] ?? '');
    }
    // A table inside a block quote always takes the list form: Slack does
    // not reliably render a code-block grid inside `>`, and the list form
    // reads well quoted.
    const rendered = renderTable(header, alignments, rows, quoteDepth > 0);
    if (quoteDepth > 0) {
      // Preserve the header line's outer indentation (from a list or
      // another container) so the rendered table stays at the same nesting
      // level, but normalize the > markers so the output is always `> `.
      const leadingSpaces = (lines[first] ?? '').match(/^( *)/)![0];
      const outputPrefix = leadingSpaces + '> '.repeat(quoteDepth);
      out.push(rendered.split('\n').map((line) => outputPrefix + line).join('\n'));
    } else {
      out.push(rendered);
    }
    at = end;
  }
  for (let line = at; line < lines.length; line += 1) {
    out.push(lines[line] ?? '');
  }
  return out.join('\n');
};

/**
 * What the adapter tells its agents about how a reply looks in Slack
 * (`ChannelAdapter.replyFormat`), which reaches the system prompt of every
 * Slack turn. Every claim in it is something `toSlackMrkdwn` below does, and
 * the tests hold it to that: an agent told links render, writing them as
 * Markdown, needs them to arrive as links. The same goes for copyable text:
 * a code block or a quote stays one message even in `texts` mode
 * (`textingParts`), so a draft put in one can be copied whole. The last part
 * is for an agent with a `front:`, whose prompt says which turns are its
 * conversation side (`FRONT_NOTE` in core): the status is its
 * acknowledgement, kept up by `task-status.ts`, and the outcome its answer.
 */
export const SLACK_REPLY_FORMAT = 'Slack shows links, bold, italics, lists, quotes, and code. '
  + 'Write ordinary Markdown, with links as [label](url), and it is converted for Slack; '
  + 'headings show as bold lines and tables as a plain-text grid. '
  + 'Put anything meant to be copied, such as a draft, code, or a list to paste, whole in '
  + 'one code block if it should paste as plain text, or in one quote if its formatting should come along, '
  + 'so it can be copied in one go. '
  + `When your conversation side starts a background task here, write nothing before the call and reply with exactly ${NO_REPLY_MARKER}: `
  + 'the thread shows that you are working, so a message saying so is one too many. '
  + 'When the task\'s result arrives, always reply with it, as the full answer to what was asked.';

/**
 * The links in a token stream and the emphasis pairs around them — the one
 * reading of emphasis, shared by conversion and by a table cell shedding its
 * markers, so the two cannot disagree about what a `*` is.
 */
const readEmphasis = (tokens: readonly Token[]): { links: Map<number, Link>; pairs: Map<number, Pair[]> } => {
  // Links are found before emphasis is paired, because what they turn out
  // to cover decides what is left for a delimiter to pair with: the
  // characters of a destination are the address, not markup.
  const links = findLinks(tokens);
  const inert = new Set<number>();
  for (const link of links.values()) {
    for (let at = link.label[1] + 2; at < link.through; at += 1) {
      inert.add(at);
    }
  }
  // Where the label each token sits in begins, so pairing can tell that
  // reaching further back would cross out of a link.
  const labelled = new Array<number>(tokens.length).fill(-1);
  // Inner labels are found first, since their `]` comes first, and keep
  // their tokens: a pair inside an image's text stays inside it. The outer
  // label steps over each one it holds, so a token is marked once however
  // deep images go inside links.
  for (const [opener, link] of links) {
    for (let at = link.label[0]; at < link.label[1]; at += 1) {
      const inner = labelled[at] ?? -1;
      if (inner !== -1) {
        at = links.get(inner)?.label[1] ?? at;
      } else {
        labelled[at] = opener;
      }
    }
  }
  return { links, pairs: pairEmphasis(tokens, inert, labelled) };
};

export const toSlackMrkdwn = (text: string): string => {
  const tokens = scan(renderTables(text));
  const { links, pairs } = readEmphasis(tokens);
  // An image goes out as a link to it, the nearest Slack has, and the `!`
  // that marked it would stand in front of that link as text.
  const edits = new Map<number, string>();
  for (const [opener, link] of links) {
    const before = tokens[opener - 1];
    if (link.image && before?.kind === 'text') {
      edits.set(opener - 1, before.text.slice(0, -1));
    }
  }
  const context: Context = { tokens, pairs, links, edits };

  const lines: string[] = [];
  let start = 0;
  for (let at = 0; at <= tokens.length; at += 1) {
    if (at === tokens.length || tokens[at]?.kind === 'break') {
      lines.push(renderLine(context, start, at));
      start = at + 1;
    }
  }
  return lines.join('\n');
};
