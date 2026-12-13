/**
 * Where a message sends someone to read a docs page. The CLI comes from
 * npm and its package ships only dist, so `docs/guides/...` names a file
 * only a clone of the repository has; the page on GitHub opens anywhere.
 */
export const docsUrl = (page: string): string => `https://github.com/stratuslabs/agent/blob/main/docs/${page}`;
