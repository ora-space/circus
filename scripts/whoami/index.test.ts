import { test } from 'node:test';
import assert from 'node:assert/strict';
import { command } from './index.ts';
import { fakeContext } from '../lib/testing.ts';
import { maintainedBy, parseMaintainers } from '../lib/maintainers.ts';

const TABLE = `# 维护者

| 仓库 | 维护者 |
|---|---|
| circus | @Alice @bob |
| desktop | @bob |
`;

test('maintainers: table rows map repositories to logins, case-insensitively', () => {
  const table = parseMaintainers(TABLE);
  assert.deepEqual(table.get('circus'), ['Alice', 'bob']);
  assert.equal(table.has('仓库'), false);
  assert.deepEqual(maintainedBy(table, 'BOB'), ['circus', 'desktop']);
  assert.deepEqual(maintainedBy(table, 'carol'), []);
});

test('whoami: names the repositories the account maintains, with no owner role', () => {
  const { ctx, lines } = fakeContext(() => 'alice\n');
  ctx.root = process.cwd();
  command.run([], ctx);
  assert.match(lines[0], /^你是 @alice（协作者，/);
  assert.match(lines[0], /circus 没有 owner/);
});

test('whoami: the checked-in table lists circus maintainers', () => {
  const { ctx, lines } = fakeContext(() => 'HappyAuratus\n');
  ctx.root = process.cwd();
  command.run([], ctx);
  assert.match(lines[0], /维护 circus/);
});

test('whoami: a checkout without MAINTAINERS.md maintains nothing instead of failing', () => {
  const { ctx, lines } = fakeContext(() => 'alice\n');
  command.run([], ctx);
  assert.match(lines[0], /不维护任何仓库/);
});
