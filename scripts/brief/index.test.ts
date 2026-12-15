import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { command, format, newReplies, tree, type ListedIssue } from './index.ts';
import { fakeContext } from '../lib/testing.ts';

const issue = (number: number, title: string, author: string, extra: Partial<ListedIssue> = {}): ListedIssue => ({
  number,
  title,
  author,
  assignees: [],
  labels: [],
  body: '',
  waitingOn: [],
  mergedPrs: [],
  reopenedByBot: false,
  comments: [],
  ...extra,
});

test('brief: groups by whose move it is, then mine by priority, then others', () => {
  const issues = [
    issue(1, 'theirs', 'bob', { labels: ['status:in-review'], assignees: ['carol'] }),
    issue(2, 'helping', 'bob', { assignees: ['me'], labels: ['repo:desktop'] }),
    issue(3, 'answered', 'me', { labels: ['status:needs-author'], assignees: ['bob'] }),
    issue(4, 'blocked', 'me', { labels: ['status:in-review', 'priority:p1'], assignees: ['bob'] }),
    issue(5, 'urgent', 'me', { labels: ['priority:p0'] }),
    issue(6, 'ask me', 'bob', { labels: ['status:in-review'], assignees: ['me'] }),
  ];
  assert.equal(
    format(issues, 'me', false),
    [
      '## 等我跟进（reviewer 已回复） (1)',
      '- #3 answered  @me → @bob [status:needs-author]',
      '',
      '## 需要我 review（assign 给我的） (1)',
      '- #6 ask me  @bob → @me [status:in-review]',
      '',
      '## 等别人 review（我创建的） (1)',
      '- #4 blocked  @me → @bob [status:in-review priority:p1]',
      '',
      '## 我负责的（@me） (2)',
      '- #5 urgent  @me [priority:p0]',
      '- #2 helping  @bob → @me [repo:desktop]',
      '',
      '## 其他 (1)',
      '- #1 theirs  @bob → @carol [status:in-review]',
    ].join('\n'),
  );
  assert.doesNotMatch(format(issues, 'me', true), /其他|theirs/);
});

test('brief: an issue of mine in review with no other assignee asks for a reviewer', () => {
  const issues = [
    issue(1, 'alone', 'me', { labels: ['status:in-review'] }),
    issue(2, 'self', 'me', { labels: ['status:in-review'], assignees: ['me'] }),
    issue(3, 'asked', 'me', { labels: ['status:in-review'], assignees: ['me', 'bob'] }),
  ];
  assert.equal(
    format(issues, 'me', true),
    [
      '## 等别人 review（我创建的） (3)',
      '- #1 alone（没有 reviewer，请 /assign）  @me [status:in-review]',
      '- #2 self（没有 reviewer，请 /assign）  @me → @me [status:in-review]',
      '- #3 asked  @me → @me @bob [status:in-review]',
    ].join('\n'),
  );
});

test('brief: issues of mine that look done come first, others\' never', () => {
  const issues = [
    issue(1, 'merged', 'me', { mergedPrs: ['#22', 'ora-space/desktop#5'], labels: ['status:in-review'] }),
    issue(2, 'reopened', 'me', { reopenedByBot: true, labels: ['status:needs-author'] }),
    issue(3, '运行：旧事', 'me', { body: 'Parent: #99' }),
    issue(4, 'their merged', 'bob', { mergedPrs: ['#23'], assignees: ['me'] }),
    issue(5, 'plain', 'me'),
  ];
  assert.equal(
    format(issues, 'me', true),
    [
      '## 待关闭（我创建的） (3)',
      '- #1 merged（PR #22 ora-space/desktop#5 已合并）  @me [status:in-review]',
      '- #2 reopened（被 bot 重新打开，补总结后关闭）  @me [status:needs-author]',
      '- #3 运行：旧事（parent #99 已关闭；运行 → #99）  @me',
      '',
      '## 我负责的（@me） (2)',
      '- #4 their merged  @bob → @me',
      '- #5 plain  @me',
    ].join('\n'),
  );
});

test('brief: a preflight waiting for review names what its parent still waits on', () => {
  const issues = [
    issue(8, '定时任务', 'bob', { waitingOn: [3] }),
    issue(2, '运行：定时任务', 'bob', { body: 'Parent: #8 (preflight)', labels: ['preflight', 'status:in-review'], assignees: ['me'] }),
  ];
  assert.equal(
    format(issues, 'me', false).split('\n')[1],
    '- #2 运行：定时任务（preflight：#8 还在等 #3，合并前按结论核对；运行 → #8）  @bob → @me [preflight status:in-review]',
  );
});

test('brief: any issue of someone else assigned to me and in review is mine to review', () => {
  const run = (number: number, author: string, assignees: string[], labels = ['status:in-review']) =>
    issue(number, `运行 ${number}`, author, { body: 'Parent: #8', labels: ['run', ...labels], assignees });
  const issues = [
    issue(8, 'parent', 'carol'),
    run(1, 'bob', ['me']),
    run(2, 'bob', []),
    run(3, 'me', ['me', 'bob']),
    issue(4, 'not a run', 'bob', { assignees: ['me'], labels: ['status:in-review'] }),
    run(5, 'bob', ['me'], []),
    issue(6, 'decision', 'carol', { assignees: ['me'], labels: ['type:decision', 'status:needs-author'] }),
  ];
  const text = format(issues, 'me', false);
  assert.match(text, /## 需要我 review（assign 给我的） \(2\)\n- #1 .*\n- #4 not a run/);
  assert.match(text, /## 等别人 review（我创建的） \(1\)\n- #3 /);
  assert.match(text, /## 我负责的（@me） \(2\)\n- #5 .*\n- #6 /);
  assert.equal(format([], 'me', false), '没有未关闭的 issue');
});

test('brief marks people\'s replies after my latest comment on issues I am responsible for', () => {
  const c = (author: string, body = 'text', bot = false) => ({ author, bot, body });
  const mineReplied = issue(1, 'mine', 'me', { comments: [c('bob'), c('me'), c('bob'), c('carol', '/label status:needs-author'), c('bot', 'x', true), c('carol', '结论如下')] });
  assert.equal(newReplies(mineReplied, 'me'), 2);
  assert.equal(newReplies(issue(2, 'quiet', 'me', { comments: [c('bob'), c('me')] }), 'me'), 0);
  const text = format([mineReplied, issue(3, 'theirs', 'bob', { comments: [c('carol')] })], 'me', false);
  assert.match(text, /- #1 mine（2 条新回复，用 updates 1 查看）  @me/);
  assert.match(text, /- #3 theirs  @bob/);
});

test('tree nests sub-items and runs, marks waits, and notes parents outside the section', () => {
  const lines = tree([
    issue(11, '总事项', 'a'),
    issue(13, '部署', 'a', { body: '关联总事项 #11。' }),
    issue(18, '验收', 'a', { body: '总事项：#11', waitingOn: [13, 14] }),
    issue(20, '运行：部署', 'b', { body: 'Parent: #13', labels: ['run'] }),
    issue(21, '运行：别处', 'b', { body: 'Parent: #99' }),
    issue(22, '另一个子项', 'b', { body: '总事项：#98' }),
  ]);
  assert.deepEqual(lines, [
    '- #11 总事项  @a',
    '  ├─ #13 部署  @a',
    '  │  └─ #20 运行：部署  @b [run]',
    '  └─ #18 验收（等待 #13 #14）  @a',
    '- #21 运行：别处（运行 → #99）  @b',
    '- #22 另一个子项（总事项 #98）  @b',
  ]);
});

test('tree survives cycles in written relations', () => {
  const lines = tree([issue(1, 'a', 'x', { body: '总事项：#2' }), issue(2, 'b', 'x', { body: '总事项：#1' })]);
  assert.deepEqual(lines, ['- #1 a（总事项 #2）  @x', '- #2 b（总事项 #1）  @x']);
});

test('brief pages through GraphQL and keeps only open blockers', () => {
  const page = (nodes: unknown[], next: string | null) =>
    JSON.stringify({ data: { repository: { issues: { pageInfo: { hasNextPage: next !== null, endCursor: next }, nodes } } } });
  const node = (number: number, blockers: [number, string][] = []) => ({
    number,
    title: `t${number}`,
    body: '',
    author: { login: 'me' },
    assignees: { nodes: [] },
    labels: { nodes: [] },
    blockedBy: { nodes: blockers.map(([n, state]) => ({ number: n, state })) },
    comments: { nodes: [] },
    timelineItems: {
      nodes: [
        { __typename: 'CrossReferencedEvent', source: { __typename: 'PullRequest', number: 7, merged: number === 1, repository: { nameWithOwner: 'ora-space/circus' } } },
        { __typename: 'CrossReferencedEvent', source: { __typename: 'Issue' } },
        { __typename: 'ReopenedEvent', actor: { __typename: 'Bot' } },
        { __typename: 'ReopenedEvent', actor: { __typename: number === 1 ? 'Bot' : 'User' } },
      ],
    },
  });
  const { ctx, calls, lines } = fakeContext((args, input) => {
    if (args[1] === 'user') return 'me\n';
    return JSON.parse(input!).variables.after ? page([node(2)], null) : page([node(1, [[5, 'OPEN'], [3, 'CLOSED'], [2, 'OPEN']])], 'c1');
  });
  ctx.root = mkdtempSync(join(tmpdir(), 'brief-'));
  writeFileSync(join(ctx.root, 'MAINTAINERS.md'), '| desktop | @bob |\n');
  command.run(['--mine'], ctx);
  assert.equal(calls.length, 3);
  assert.match(lines[0], /^你是 @me（协作者，不维护任何仓库）/);
  assert.match(lines[1], /## 待关闭（我创建的） \(1\)\n- #1 t1（PR #7 已合并；被 bot 重新打开，补总结后关闭；等待 #2 #5）  @me/);
  assert.match(lines[1], /## 我负责的（@me） \(1\)\n- #2 t2  @me/);
});
