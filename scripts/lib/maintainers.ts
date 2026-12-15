// The maintainer table in MAINTAINERS.md: which logins maintain which ora-space repository.
// Maintainers' approvals count towards merging and they are a repository's default contact;
// nobody has the final word.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export type Maintainers = Map<string, string[]>;

// Rows `| repo | @a @b |` of the table; other lines are ignored.
export function parseMaintainers(text: string): Maintainers {
  const out: Maintainers = new Map();
  for (const line of text.split('\n')) {
    const m = /^\|\s*([\w.-]+)\s*\|([^|]*)\|\s*$/.exec(line.trim());
    if (!m) continue;
    const logins = [...m[2].matchAll(/@([\w-]+)/g)].map((x) => x[1]);
    if (logins.length) out.set(m[1], logins);
  }
  return out;
}

// A checkout without the table (an old fork, a test root) maintains nothing rather than failing:
// most commands only need the login.
export function readMaintainers(root: string): Maintainers {
  const path = join(root, 'MAINTAINERS.md');
  return existsSync(path) ? parseMaintainers(readFileSync(path, 'utf8')) : new Map();
}

// Repositories `login` maintains, in table order; GitHub logins are case-insensitive.
export const maintainedBy = (table: Maintainers, login: string): string[] =>
  [...table].filter(([, logins]) => logins.some((l) => l.toLowerCase() === login.toLowerCase())).map(([repo]) => repo);
