import assert from 'node:assert/strict';
import { access } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * The CLI comes from npm, and its package ships only dist, so a message
 * that names a docs page by its repository path (docs/guides/...) names a
 * file only a clone has. Messages link the page on GitHub instead.
 */
const DOCS_LINK = /https:\/\/github\.com\/stratuslabs\/agent\/blob\/main\/(docs\/[\w./-]+?\.md)(?![\w/-])/g;

const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));

/**
 * Asserts that `text` names no docs page by a bare repository path, and
 * that every page it links is in this repository's docs. Returns the
 * linked pages, repository-relative, so a caller can say which it expects.
 */
export const assertDocsLinks = async (text: string): Promise<string[]> => {
  const pages = [...text.matchAll(DOCS_LINK)].map((match) => match[1]!);
  assert.doesNotMatch(text.replace(DOCS_LINK, ''), /(?:^|[^\w/])docs\//m, `a docs page named by a repository path in:\n${text}`);
  for (const page of pages) {
    await access(path.join(REPO_ROOT, page));
  }
  return pages;
};
