import { existsSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import path from 'node:path';

import type { JsonObject } from '@stratusagent/core';

/**
 * Any Chromium installed under `PLAYWRIGHT_BROWSERS_PATH`, whatever its
 * revision: one installed for a different Playwright than this package's
 * renders a page just as well, and the default lookup asks for its own.
 */
const installedChromiums = async (): Promise<JsonObject[]> => {
  const root = process.env.PLAYWRIGHT_BROWSERS_PATH;
  if (!root) {
    return [];
  }
  const entries = await readdir(root).catch(() => [] as string[]);
  return entries
    .filter((entry) => /^chromium-\d+$/.test(entry))
    .flatMap((entry) => ['chrome-linux64', 'chrome-linux'].map((build) => path.join(root, entry, build, 'chrome')))
    .filter((candidate) => existsSync(candidate))
    .map((executablePath) => ({ executablePath }));
};

/**
 * The settings for a real browser, for tests whose subject exists only in
 * one (which text is rendered, whether Chromium starts sandboxed, whether
 * a click lands); a fake page returns whatever the fake says. Tests use a
 * browser named by `CHROME_PATH`, the Chromium Playwright finds, one
 * installed beside it, or the Chrome a CI runner ships with, and skip with
 * a reason only when there is none of them.
 */
export const launchable = async (): Promise<JsonObject | undefined> => {
  const { chromium } = await import('playwright-core');
  const named = process.env.CHROME_PATH ? [{ executablePath: process.env.CHROME_PATH }] : [];
  for (const settings of [...named, {}, ...await installedChromiums(), { channel: 'chrome' }]) {
    try {
      const browser = await chromium.launch({ headless: true, ...settings });
      await browser.close();
      return settings;
    } catch {
      // Not installed this way; try the next.
    }
  }
  return undefined;
};
