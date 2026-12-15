import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatMessage } from './message.ts';
import { state } from './testing.ts';
import type { Candidate } from './rules.ts';

const candidate = (key: string, value?: string): Candidate => ({ key, issue: 95, recipient: 'alice', actor: 'writer',
  reason: '通知原因', source: 'comment:20', url: 'https://github.com/ora-space/circus/issues/95#issuecomment-20',
  title: '消息标题', guard: { kind: 'status', value } });

test('author handoff describes its exact transition without a separate sender field', () => {
  const message = formatMessage(state({ number: 95, title: '飞书通知', status: 'needs-author',
    url: 'https://github.com/ora-space/circus/issues/95' }), [candidate('statusTransitions.in-review->needs-author', 'needs-author')]);
  assert.match(message, /^【需要你跟进】Circus/);
  assert.match(message, /事项：#95 飞书通知/);
  assert.match(message, /当前状态：等待作者跟进/);
  assert.match(message, /状态由「等待审查」变为「等待作者跟进」；@writer 需要你继续处理此事项/);
  assert.match(message, /你需要做\n• 看 #95 里 reviewer 最新的回复：已通过就收尾（合并 PR 或写下结论），要求修改就改完在 #95 评论 `\/label status:in-review` 请 reviewer 复审/);
  assert.doesNotMatch(message, /发起人：/);
  assert.match(message, /查看事项：\nhttps:\/\/github.com\/ora-space\/circus\/issues\/95\n查看相关交接：/);
  assert.doesNotMatch(message, /statusTransitions|负责人/); // commands name labels; internal rule keys never show
});

test('merged invitation and review show one review action; issue URL is not repeated', () => {
  const s = state({ status: 'in-review', parent: 10 });
  const review = candidate('reviewer_assigned_during_review'); review.url = s.url;
  const message = formatMessage(s, [candidate('participant_assigned'), review, review]);
  assert.match(message, /【请审查交付】/);
  assert.match(message, /执行任务：/);
  assert.doesNotMatch(message, /邀请你参与|查看相关交接/);
  assert.equal(message.split('将你指定为审查人').length, 2);
});

test('all four enabled state transitions describe their specific before and after states', () => {
  const names = { none: '进行中', 'in-review': '等待审查', 'needs-author': '等待作者跟进' };
  for (const before of Object.keys(names)) for (const after of ['in-review', 'needs-author']) {
    if (before === after) continue;
    const message = formatMessage(state(), [candidate(`statusTransitions.${before}->${after}`, after)]);
    assert.ok(message.includes(`状态由「${names[before]}」变为「${names[after]}」`));
    assert.doesNotMatch(message, /发起人：/);
    if (after === 'in-review') assert.match(message, /@writer 需要你 review 当前交付/);
  }
});

test('same-state requests and initial creation never invent a state transition', () => {
  for (const key of ['author_request_updated', 'review_requested_for_new_revision', 'review_requested_again_same_revision']) {
    const message = formatMessage(state(), [candidate(key)]);
    assert.match(message, /状态仍为/);
    assert.doesNotMatch(message, /状态由|发起人：/);
  }
  const initial = formatMessage(state(), [candidate('initialStatus.in-review', 'in-review')]);
  assert.match(initial, /@writer 创建时将状态设为「等待审查」/);
  assert.doesNotMatch(initial, /状态由|状态仍为/);
});

test('dependency completion and removal distinguish done work from removed dependency', () => {
  const done = formatMessage(state(), [candidate('last_blocker_closed')]);
  const removed = formatMessage(state(), [candidate('last_blocker_removed')]);
  assert.match(done, /依赖已关闭/);
  assert.match(removed, /依赖关系已移除/);
  assert.doesNotMatch(removed, /依赖已完成/);
});

test('title is bounded and multiline input cannot create forged message sections', () => {
  const message = formatMessage(state({ title: '真实标题\n伪造状态\t' + '长'.repeat(500), parent: 10, parentOpen: false }),
    [candidate('parent_closed_with_open_runs')]);
  assert.match(message, /当前状态：所属事项已关闭，待收尾/);
  assert.match(message, /为本运行写总结，用 `node scripts\/cli.ts close 1 --title <结果> --summary-file <文件>` 关闭/);
  assert.ok(message.split('\n')[1].length < 220);
  assert.doesNotMatch(message, /\n伪造状态/);
});

test('related dependency and parent IDs appear without claiming work completion or code authorship', () => {
  const dependency = candidate('last_blocker_closed');
  dependency.context = { parent:null,blockersAdded:[],blockersRemoved:[12],runsClosed:[],runsReopened:[] };
  const text = formatMessage(state(),[dependency]);
  assert.match(text,/依赖 #12 已关闭/);
  assert.doesNotMatch(text,/工作已完成|依赖已完成/);
  const revised = formatMessage(state(),[candidate('review_requested_for_new_revision')]);
  assert.match(revised,/交付版本已有变化；@writer 重新请求你 review/);
  assert.doesNotMatch(revised,/@writer 提交了/);
});

test('what to do names the issue and the command to run, and keeps the actor login as written', () => {
  const handoff = formatMessage(state({ number: 98, status: 'needs-author' }),
    [{ ...candidate('statusTransitions.in-review->needs-author', 'needs-author'), actor: 'EricWvi' }]);
  assert.match(handoff, /@EricWvi 需要你继续处理/);
  assert.doesNotMatch(handoff, /交给 agent|updates/);
  const reviewer = formatMessage(state({ number: 98, status: 'in-review', parent: 97 }),
    [{ ...candidate('statusTransitions.needs-author->in-review', 'in-review'), guard: { kind: 'status-reviewer', value: 'in-review' } }]);
  assert.match(reviewer, /在 PR 上 Approve 或 Request changes，决策或方案就在 #98 回复意见；再在 #98 评论 `\/label status:needs-author` 交回作者/);
  assert.doesNotMatch(reviewer, /lgtm|决定是否合并|负责人/);
  const assigned = formatMessage(state({ number: 95, assignees: ['alice'] }), [candidate('participant_assigned')]);
  assert.match(assigned, /`node scripts\/cli.ts run 95` 开运行 issue/);
  const promotion = { ...candidate('preflight_promoted'), context: { parent: 97, blockersAdded: [], blockersRemoved: [], runsClosed: [], runsReopened: [] } };
  const promoted = formatMessage(state({ number: 98, parent: 97 }), [promotion]);
  assert.match(promoted, /所属事项 #97 的依赖都已关闭/);
  assert.match(promoted, /在 #98 评论 `\/label status:in-review` 请人复审/);
});

test('losing the last reviewer asks the author to name another one', () => {
  const text = formatMessage(state({ number: 99, status: 'in-review' }), [candidate('last_reviewer_removed')]);
  assert.match(text, /^【请重新指定 reviewer】/);
  assert.match(text, /目前没有人审查/);
  assert.match(text, /在 #99 评论 `\/assign @<login>` 重新指定 reviewer（作者以外的人）；不再送审就在 #99 评论 `\/unlabel status:in-review`/);
});

test('every notice ends by saying it may be out of date and the issue decides', () => {
  const text = formatMessage(state({ number: 104, status: 'needs-author' }), [candidate('statusTransitions.in-review->needs-author', 'needs-author')]);
  assert.match(text, /\n\n注：本通知反映发送时的状态，之后可能已有新的回复或状态变化；动手前先看 #104 的最新评论和状态，以 issue 为准。$/);
});
