// The bot is the only writer of labels and assignees, and the path agents use for
// dependencies (hand edits to dependencies are allowed). It
//   - sets labels and dependencies written in the body when an issue opens,
//   - applies slash commands from comments, checking who may run them,
//   - reverts label and assignee changes made by hand,
//   - reopens issues closed without a summary or by someone other than the author (unless
//     the summary says why), and tells dependents when a blocker closes,
//   - reminds authors to close their issues when a circus PR referencing them is merged,
//   - links runs to their parent and reports their summary back (see lib/run.ts),
//   - refuses runs of decisions, makes runs of issues waiting on a decision preflights, and
//     turns preflights into runs once their parent has no open dependencies,
//   - puts an issue in review only when it has a reviewer (an assignee besides the author),
//     and lets reviewers hand it back (status:needs-author),
//   - keeps v2 work labelled v2: runs and sub-items inherit it, and a v2 run goes to
//     review only with a screenshot of the UI in the same comment,
//   - re-runs the failed CI of a run's product PR for members, who cannot re-run it themselves,
//   - drops status and review labels on close and mirrors issues onto the board (see lib/board.ts);
//     nobody else writes to the board.
// Events caused by bots (including itself) are ignored, so its own writes do not loop.
import type { GitHub, Issue, WorkflowRun } from './github.ts';
import { boardValues, type Board } from '../lib/board.ts';
import { dependsFromBody, epicOf } from '../lib/deps.ts';
import { applyLabels, V2, isBotLabel, isKnown, labelsFromBody } from '../lib/labels.ts';
import { prose } from '../lib/markdown.ts';
import { isPreflightBody, parentOf, PREFLIGHT_LABEL, RUN_LABEL, runKind } from '../lib/run.ts';
import { parseSlash, type SlashCommand } from '../lib/slash.ts';
import { closedForAuthor, hasSummary, splitSummary, SUMMARY_HEADING } from '../lib/summary.ts';

export interface Event {
  name: string; // GITHUB_EVENT_NAME
  payload: any;
}

export interface Effects { acceptedLabel(n: number, label: string): void }

// Labels passed at creation arrive as separate `labeled` events right after `opened`;
// body labels seen in that window are the opener's, not a manual edit.
const OPENING_MS = 60_000;

const names = (issue: Issue) => issue.labels.map((l) => l.name);
const logins = (issue: Issue) => issue.assignees.map((a) => a.login);

// Whoever may write to the repository (circus maintainers and admins) has the author's rights
// on every issue, to repair what an absent author left behind. Their manual edits are still
// reverted: only commands leave a trace and go through the registry.
// isWriter is lazy so the permission lookup only happens for non-authors.
export function authorize(cmd: SlashCommand, actor: string, issue: Issue, isWriter: () => boolean): string | null {
  const author = issue.user.login;
  if (actor === author || isWriter()) return null;
  const who = `作者 @${author} 和有写权限的人`;
  switch (cmd.verb) {
    case 'label':
    case 'unlabel':
      if (!logins(issue).includes(actor)) return `只有${who}可以修改 label`;
      return cmd.verb === 'label' && cmd.args.every((l) => l === NEEDS_AUTHOR)
        ? null
        : `只有${who}可以修改 label；reviewer（作者以外的 assignee）只能 \`/label ${NEEDS_AUTHOR}\``;
    case 'depend':
    case 'undepend':
      return `只有${who}可以修改依赖`;
    case 'assign':
      return logins(issue).includes(actor) ? null : `只有${who}以及现有 assignee 可以拉人`;
    case 'unassign': {
      const others = cmd.args.filter((u) => u !== actor);
      return others.length ? `只有${who}可以移除别人：${others.map((u) => `@${u}`).join(' ')}` : null;
    }
    case 'rerun':
      return logins(issue).includes(actor) ? null : `只有${who}以及 assignee 可以重跑 CI`;
  }
}

// The assignees besides the author are the reviewers the author asked for, on any issue.
// An issue goes into review only with one; a reviewer hands it back with status:needs-author
// (which then replaces status:in-review), whether approving or asking for changes.
export const IN_REVIEW = 'status:in-review';
const NEEDS_AUTHOR = 'status:needs-author';
const reviewersOf = (author: string, assignees: string[]) => assignees.filter((u) => u.toLowerCase() !== author.toLowerCase());
const NO_REVIEWER = `送审要先指定 reviewer：在同一条评论里 \`/assign @某人\`（作者以外的人）再 \`/label ${IN_REVIEW}\``;

// A rendered image: Markdown `![..](https://..)` or an HTML <img> (what GitHub's upload inserts).
export const hasScreenshot = (text: string | null | undefined) =>
  /!\[[^\]]*\]\(\s*<?https?:\/\/|<img\b[^>]*\bsrc\s*=\s*["']?https?:\/\//i.test(prose(text));

const SCREENSHOT_RULE = `v2 运行送审要在同一条评论里附界面截图（Markdown 图片或网页上传的图片）`;

// Why adding a review label is refused given the labels so far; null when allowed.
function reviewRule(label: string, actor: string, issue: Issue, labels: string[], comment: string, isWriter: () => boolean): string | null {
  if (label === IN_REVIEW && parentOf(issue.body) !== null && labels.includes(V2) && !hasScreenshot(comment)) return SCREENSHOT_RULE;
  if (label === NEEDS_AUTHOR && actor !== issue.user.login && !isWriter() && !labels.includes(IN_REVIEW)) {
    return `reviewer 只能在 ${IN_REVIEW} 时打 ${NEEDS_AUTHOR}`;
  }
  return null;
}

// A product PR named as repo#N or by its URL, within the circus organization.
function pullRef(arg: string, org: string): { repo: string; n: number } | null {
  const m = /^([\w.-]+)#(\d+)$/.exec(arg) ?? new RegExp(`^https://github\\.com/${org}/([\\w.-]+)/pull/(\\d+)/?$`).exec(arg);
  return m ? { repo: m[1], n: Number(m[2]) } : null;
}

// Conclusions of a run whose failed (or cancelled) jobs are worth re-running.
const RERUNNABLE = ['failure', 'cancelled', 'timed_out', 'startup_failure'];

// Re-runs the failed jobs of the latest pull_request run of each workflow on the PR's head.
// Only PRs that reference this run issue qualify, so /rerun reaches no unrelated PR.
// Returns a line for the reply, and whether it is a problem.
function rerunPull(gh: GitHub, run: Issue, arg: string, circus: string): { line: string; ok: boolean } {
  const [org] = circus.split('/');
  const ref = pullRef(arg, org);
  if (!ref) return { line: `${arg} 不是 PR，写成 desktop#123 或 PR 链接`, ok: false };
  const name = `${ref.repo}#${ref.n}`;
  let pull;
  try {
    pull = gh.getPull(ref.repo, ref.n);
  } catch {
    return { line: `取不到 ${name}：PR 不存在，或 bot 没有这个仓库的权限`, ok: false };
  }
  if (pull.state !== 'open') return { line: `${name} 已关闭`, ok: false };
  const escaped = circus.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (!new RegExp(`\\brefs\\s*:?\\s+${escaped}#${run.number}(?!\\d)`, 'i').test(pull.body ?? '')) {
    return { line: `${name} 的描述里没有 \`Refs ${circus}#${run.number}\``, ok: false };
  }
  const sha = pull.head.sha.slice(0, 7);
  // A workflow can run more than once on one commit (e.g. after reopening); the newest counts.
  const latest = new Map<number, WorkflowRun>();
  for (const r of gh.pullRuns(ref.repo, pull.head.sha)) if (r.id > (latest.get(r.workflow_id)?.id ?? 0)) latest.set(r.workflow_id, r);
  const runs = [...latest.values()];
  if (!runs.length) return { line: `${name} 在 ${sha} 上没有 CI 运行`, ok: false };
  const failed = runs.filter((r) => r.status === 'completed' && RERUNNABLE.includes(r.conclusion ?? ''));
  const pending = runs.filter((r) => r.status !== 'completed').map((r) => r.name);
  const busy = pending.length ? `，还在跑：${pending.join('、')}` : '';
  if (!failed.length) return { line: `${name} 在 ${sha} 上没有失败的 CI 运行${busy}`, ok: false };
  const done: string[] = [];
  const refused: string[] = [];
  for (const r of failed) {
    try {
      gh.rerunFailedJobs(ref.repo, r.id);
      done.push(`[${r.name}](${r.html_url})`);
    } catch (e) {
      refused.push(`${r.name}（${(e as Error).message.split('\n')[0]}）`);
    }
  }
  if (!done.length) return { line: `${name} 重跑失败：${refused.join('、')}`, ok: false };
  const partial = refused.length ? `；重跑失败：${refused.join('、')}` : '';
  return { line: `${name}（${sha}）已重跑失败的 job：${done.join('、')}${busy}${partial}`, ok: !refused.length };
}

function applyCommands(gh: GitHub, issue: Issue, actor: string, commands: SlashCommand[], comment: string, effects?: Effects, circus = ''): { errors: string[]; reruns: string[] } {
  const errors: string[] = [];
  const reruns: string[] = [];
  const accepted: string[] = [];
  let writer: boolean | undefined;
  const isWriter = () => (writer ??= ['admin', 'write'].includes(gh.permission(actor)));
  // Labels are applied in command order, so review rules see the labels set before them.
  const current = names(issue);
  let labels = current;
  // Assignees after each command; review readiness is judged on them once the comment is done,
  // so `/assign` and `/label status:in-review` work together in either order.
  let assignees = logins(issue);
  for (const cmd of commands) {
    const line = `\`/${cmd.verb}${cmd.args.length ? ' ' + cmd.args.join(' ') : ''}\``;
    if (!cmd.args.length) {
      errors.push(`${line}：缺少参数`);
      continue;
    }
    const denied = authorize(cmd, actor, issue, isWriter);
    if (denied) {
      errors.push(`${line}：${denied}`);
      continue;
    }
    const managed = cmd.args.filter(isBotLabel);
    if ((cmd.verb === 'label' || cmd.verb === 'unlabel') && managed.length) {
      errors.push(`${line}：${managed.join(' ')} 由 bot 管理`);
    }
    if (cmd.verb === 'label') {
      const unknown = cmd.args.filter((l) => !isKnown(l) && !isBotLabel(l));
      if (unknown.length) errors.push(`${line}：未登记的 label ${unknown.join(' ')}`);
      for (const l of cmd.args.filter((x) => isKnown(x))) {
        const refused = reviewRule(l, actor, issue, labels, comment, isWriter);
        if (refused) {
          errors.push(`${line}：${refused}`);
          continue;
        }
        labels = applyLabels(labels, [l], []);
        accepted.push(l);
      }
    } else if (cmd.verb === 'unlabel') {
      // Any other label may be removed, including ones from before the registry.
      labels = applyLabels(labels, [], cmd.args.filter((l) => !isBotLabel(l)));
    } else if (cmd.verb === 'assign') {
      const after = gh.addAssignees(issue.number, cmd.args);
      assignees = after;
      const skipped = cmd.args.filter((u) => !after.includes(u));
      if (skipped.length) errors.push(`${line}：GitHub 拒绝 assign ${skipped.map((u) => `@${u}`).join(' ')}（不是协作者？）`);
    } else if (cmd.verb === 'depend') {
      errors.push(...addDependencies(gh, issue.number, cmd.args).map((e) => `${line}：${e}`));
    } else if (cmd.verb === 'undepend') {
      for (const arg of cmd.args) {
        const blocker = resolve(gh, issue.number, arg);
        if (typeof blocker === 'string') errors.push(`${line}：${blocker}`);
        else gh.removeBlockedBy(issue.number, blocker.id);
      }
      promotePreflights(gh, issue.number);
    } else if (cmd.verb === 'rerun') {
      if (parentOf(issue.body) === null) {
        errors.push(`${line}：只能在运行 issue 里重跑它的 PR 的 CI`);
        continue;
      }
      for (const arg of cmd.args) {
        const { line: result, ok } = rerunPull(gh, issue, arg, circus);
        if (ok) reruns.push(result);
        else errors.push(`${line}：${result}`);
      }
    } else {
      gh.removeAssignees(issue.number, cmd.args);
      assignees = assignees.filter((u) => !cmd.args.includes(u));
    }
  }
  if (accepted.includes(IN_REVIEW) && labels.includes(IN_REVIEW) && !reviewersOf(issue.user.login, assignees).length) {
    // Back to the status it had before this comment.
    labels = [...labels.filter((l) => l !== IN_REVIEW), ...current.filter((l) => l.startsWith('status:') && l !== IN_REVIEW && !labels.includes(l))];
    if (labels.length === current.length && labels.every((l) => current.includes(l))) labels = current;
    accepted.splice(accepted.indexOf(IN_REVIEW), 1);
    errors.push(`\`/label ${IN_REVIEW}\`：${NO_REVIEWER}`);
  }
  if (labels.join('\n') !== current.join('\n')) gh.setLabels(issue.number, labels);
  if (labels.includes(V2) !== current.includes(V2) && parentOf(issue.body) === null) syncV2(gh, issue.number, labels.includes(V2));
  for (const label of accepted.filter(l => labels.includes(l))) effects?.acceptedLabel(issue.number, label);
  return { errors, reruns };
}

// A parent's open runs carry v2 exactly when the parent does.
function syncV2(gh: GitHub, parent: number, v2: boolean): void {
  for (const run of gh.subIssues(parent).filter((i) => i.state === 'open' && parentOf(i.body) === parent)) {
    const current = names(run);
    if (current.includes(V2) === v2) continue;
    gh.setLabels(run.number, v2 ? [...current, V2] : current.filter((l) => l !== V2));
  }
}

// The issue an argument names, or why it cannot be a dependency of n.
function resolve(gh: GitHub, n: number, arg: string): Issue | string {
  if (!/^\d+$/.test(arg)) return `${arg} 不是 issue 编号`;
  if (Number(arg) === n) return '不能依赖自己';
  try {
    const issue = gh.getIssue(Number(arg));
    return issue.pull_request ? `#${arg} 是 PR，不是 issue` : issue;
  } catch {
    return `#${arg} 不存在`;
  }
}

// Marks n as blocked by each issue; returns the problems.
function addDependencies(gh: GitHub, n: number, args: (string | number)[]): string[] {
  const errors: string[] = [];
  for (const arg of args) {
    const blocker = resolve(gh, n, String(arg));
    if (typeof blocker === 'string') {
      errors.push(blocker);
      continue;
    }
    try {
      gh.addBlockedBy(n, blocker.id);
    } catch (e) {
      errors.push(`无法依赖 #${blocker.number}：${(e as Error).message.split('\n')[0]}`);
    }
  }
  return errors;
}

const openRefs = (issues: Issue[]) => issues.filter((i) => i.state === 'open').map((i) => `#${i.number}`);

const runLabel = (body: string | null) => (isPreflightBody(body) ? PREFLIGHT_LABEL : RUN_LABEL);
const expectedBotLabels = (issue: Issue) => (parentOf(issue.body) !== null ? [runLabel(issue.body)] : []);

function openRun(gh: GitHub, run: Issue, parent: number): number | null {
  let item: Issue | null = null;
  try {
    item = gh.getIssue(parent);
  } catch {
    // Missing parent: reported below.
  }
  if (!item || item.pull_request || item.state !== 'open' || parentOf(item.body) !== null) {
    gh.comment(run.number, `#${parent} 不是未关闭的普通 issue，不能作为 parent。请关闭本 issue，修正首行的 \`Parent: #N\` 后重新开。`);
    return null;
  }
  const blockers = gh.blockedBy(parent);
  const kind = runKind(item, blockers, isPreflightBody(run.body));
  if ('refused' in kind) {
    gh.comment(run.number, `${kind.refused}请关闭本 issue。`);
    return null;
  }
  const waiting = openRefs(blockers);
  const preflight = kind.label === PREFLIGHT_LABEL;
  const current = names(gh.getIssue(run.number));
  const next = applyLabels(current, [...labelsFromBody(run.body), kind.label, ...(names(item).includes(V2) ? [V2] : [])], []);
  if (next.join('\n') !== current.join('\n')) gh.setLabels(run.number, next);
  gh.addSubIssue(parent, run.id);
  // Fallback for runs opened without a prior /assign on the parent.
  const author = run.user.login;
  if (!logins(item).includes(author) && !gh.addAssignees(parent, [author]).includes(author)) {
    gh.comment(run.number, `无法把 @${author} assign 到 #${parent}（不是协作者？）。`);
  }
  if (kind.decisions.length) {
    gh.comment(
      run.number,
      `#${parent} 依赖未拍板的决策 ${kind.decisions.map((d) => `#${d}`).join(' ')}，只能开 preflight，已打上 \`${PREFLIGHT_LABEL}\`。` +
        `可以先开发、提 PR、请人 review，合并要等依赖关闭后按结论核对；依赖都关闭后 bot 会换成 \`${RUN_LABEL}\`。`,
    );
  } else if (preflight) {
    gh.comment(
      run.number,
      `preflight：#${parent} 还在等 ${waiting.join(' ')}。可以先开发、提 PR、请人 review，合并要等依赖关闭后按结论核对；` +
        `依赖都关闭后 bot 会把 \`${PREFLIGHT_LABEL}\` 换成 \`${RUN_LABEL}\`。`,
    );
  } else if (isPreflightBody(run.body)) {
    gh.comment(run.number, `#${parent} 没有未完成的依赖，按普通运行打上 \`${RUN_LABEL}\`。`);
  } else if (waiting.length) {
    gh.comment(
      run.number,
      `提醒：#${parent} 还有未完成的依赖 ${waiting.join(' ')}。可以先做不受影响的部分；` +
        `要在依赖未决时先做整块开发，关闭本 issue，改用 \`node scripts/cli.ts run ${parent} --preflight\`。`,
    );
  }
  return parent;
}

const REVERT_HINT = 'label 和 assignee 只能由 bot 修改：在评论里写 `/label`、`/unlabel`、`/assign`、`/unassign`。';

// When a blocker closes, each open dependent hears what is left; returns the dependents.
function notifyDependents(gh: GitHub, blocker: Issue): number[] {
  const dependents = gh.blocking(blocker.number).filter((i) => i.state === 'open');
  for (const d of dependents) {
    const left = openRefs(gh.blockedBy(d.number)).filter((r) => r !== `#${blocker.number}`);
    const next = left.length ? `还在等 ${left.join(' ')}` : '依赖都已完成，可以开始';
    gh.comment(d.number, `依赖 #${blocker.number} 已关闭：**${blocker.title}**，总结见 #${blocker.number}。${next}。`);
    if (!left.length) promotePreflights(gh, d.number);
  }
  return dependents.map((d) => d.number);
}

// Once the parent waits on nothing, its open preflight runs become ordinary runs.
// Idempotent, so the scheduled resync repeats it to repair a promotion an event run missed.
function promotePreflights(gh: GitHub, parent: number): void {
  const preflights = gh.subIssues(parent).filter((i) => i.state === 'open' && names(i).includes(PREFLIGHT_LABEL));
  if (!preflights.length || openRefs(gh.blockedBy(parent)).length) return;
  for (const run of preflights) {
    const current = names(run);
    gh.setLabels(run.number, applyLabels(current.filter((l) => l !== PREFLIGHT_LABEL), [RUN_LABEL], []));
    gh.comment(
      run.number,
      `@${run.user.login} #${parent} 的依赖都已关闭，本运行由 \`${PREFLIGHT_LABEL}\` 转为 \`${RUN_LABEL}\`。` +
        '请对照依赖的结论核对 PR：有出入先改，改完重新打 `status:in-review` 请人复审。',
    );
  }
}

// Mirrors a non-run issue onto the board.
function syncBoard(gh: GitHub, board: Board, item: Issue): void {
  if (item.pull_request || parentOf(item.body) !== null) return;
  const runs = gh.subIssues(item.number).filter((i) => i.state === 'open' && parentOf(i.body) !== null);
  const preflights = runs.filter((i) => names(i).includes(PREFLIGHT_LABEL)).length;
  board.sync(item.node_id, boardValues(item, runs.length, item.issue_dependencies_summary?.blocked_by ?? 0, preflights));
}

// Scheduled and manual workflow runs resync every open issue: they promote preflights an
// event run missed, undo edits made on the board by hand and refill values cleared by a
// Status options change.
const RESYNC_EVENTS = ['schedule', 'workflow_dispatch'];

// Issues a PR body points at with "Refs/Fixes/Closes/Resolves #N" (or owner/repo#N for this repository).
export function referencedIssues(body: string | null | undefined, repo: string): number[] {
  const escaped = repo.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`\\b(?:refs|fixes|fixed|closes|closed|resolves|resolved)\\s*:?\\s+(?:${escaped})?#(\\d+)`, 'gi');
  const out: number[] = [];
  for (const m of (body ?? '').matchAll(re)) if (!out.includes(Number(m[1]))) out.push(Number(m[1]));
  return out;
}

export function handle(event: Event, gh: GitHub, board?: Board, effects?: Effects): void {
  if (RESYNC_EVENTS.includes(event.name)) {
    for (const item of gh.listOpenIssues()) {
      if (item.pull_request || parentOf(item.body) !== null) continue;
      promotePreflights(gh, item.number);
      if (board) syncBoard(gh, board, gh.getIssue(item.number));
    }
    return;
  }
  const touched = dispatch(event, gh, effects);
  if (board) for (const n of new Set(touched)) syncBoard(gh, board, gh.getIssue(n));
}

// Applies the event and returns the issues whose board entry may have changed.
function dispatch(event: Event, gh: GitHub, effects?: Effects): number[] {
  const { action, issue, sender } = event.payload;
  if (!issue || issue.pull_request || sender?.type === 'Bot') return [];
  const n: number = issue.number;
  const who = `@${sender.login}`;

  switch (`${event.name}.${action}`) {
    case 'issues.opened': {
      const parent = parentOf(issue.body);
      if (parent !== null) {
        const synced = openRun(gh, issue, parent);
        return synced === null ? [] : [synced];
      }
      const failed = addDependencies(gh, n, dependsFromBody(issue.body));
      if (failed.length) gh.comment(n, [`正文里的依赖有问题：`, ...failed.map((e) => `- ${e}`), '', '用 `/depend #N` 补上。'].join('\n'));
      const wanted = labelsFromBody(issue.body);
      const epic = epicOf(issue.body);
      if (epic !== null && !wanted.includes(V2)) {
        try {
          if (names(gh.getIssue(epic)).includes(V2)) wanted.push(V2);
        } catch {
          // A missing epic only matters to brief.
        }
      }
      if (wanted.length) {
        const current = names(gh.getIssue(n));
        const next = applyLabels(current, wanted, []);
        if (next.join('\n') !== current.join('\n')) gh.setLabels(n, next);
      }
      return [n];
    }
    case 'issues.labeled': {
      const label: string = event.payload.label.name;
      const opening = Date.parse(issue.updated_at) - Date.parse(issue.created_at) < OPENING_MS;
      if (opening && labelsFromBody(issue.body).includes(label)) return [];
      if (expectedBotLabels(issue).includes(label)) return [];
      const current = names(gh.getIssue(n));
      if (!current.includes(label)) return [];
      gh.setLabels(n, current.filter((l) => l !== label));
      gh.comment(n, `${who} 已撤销手动打上的 \`${label}\`。${REVERT_HINT}`);
      return [];
    }
    case 'issues.unlabeled': {
      const label: string = event.payload.label.name;
      const current = names(gh.getIssue(n));
      if (current.includes(label)) return [];
      gh.setLabels(n, [...current, label]);
      gh.comment(n, `${who} 已恢复被手动移除的 \`${label}\`。${REVERT_HINT}`);
      return [];
    }
    case 'issues.assigned': {
      const user: string = event.payload.assignee.login;
      gh.removeAssignees(n, [user]);
      gh.comment(n, `${who} 已撤销手动 assign 的 @${user}。${REVERT_HINT}`);
      return [];
    }
    case 'issues.unassigned': {
      const user: string = event.payload.assignee.login;
      gh.addAssignees(n, [user]);
      gh.comment(n, `${who} 已恢复被手动移除的 assignee @${user}。${REVERT_HINT}`);
      return [];
    }
    case 'issues.closed': {
      const author: string = issue.user.login;
      if (hasSummary(issue.body) && sender.login !== author && !closedForAuthor(splitSummary(issue.body).summary, author)) {
        gh.reopen(n);
        gh.comment(
          n,
          `${who} 这个 issue 应由作者 @${author} 关闭，已重新打开。@${author} 请把整个 issue 读一遍，写总结后关闭。` +
            '确需代关时，用 `node scripts/cli.ts close N --for-author "<理由>"`，总结第一行会记下代关理由。',
        );
        return [n];
      }
      if (hasSummary(issue.body)) {
        // Done is the closed state itself, not a label; neither is a review left on it.
        const current = names(gh.getIssue(n));
        const open = current.filter((l) => !l.startsWith('status:') && !l.startsWith('review:'));
        if (open.length !== current.length) gh.setLabels(n, open);
        const parent = parentOf(issue.body);
        if (parent === null) return [n, ...notifyDependents(gh, issue)];
        const { summary } = splitSummary(issue.body);
        gh.comment(parent, `运行 #${n}（@${issue.user.login}）已结束：**${issue.title}**\n\n${summary}`);
        return [parent, ...notifyDependents(gh, issue)];
      }
      gh.reopen(n);
      gh.comment(
        n,
        `${who} 关闭前需要先总结：把整个 issue 读一遍，改成能概括结果的标题，并在正文开头写 \`${SUMMARY_HEADING}\`。` +
          '用 `node scripts/cli.ts close N --title T --summary-file F` 一步完成。已重新打开。',
      );
      return [n];
    }
    case 'issues.reopened': {
      const parent = parentOf(issue.body);
      if (parent !== null) return [parent, ...gh.blocking(n).filter((i) => i.state === 'open').map((i) => i.number)];
      return [n, ...gh.blocking(n).filter((i) => i.state === 'open').map((i) => i.number)];
    }
    case 'issue_comment.created': {
      const commands = parseSlash(event.payload.comment.body);
      if (!commands.length) return [];
      const { errors, reruns } = applyCommands(gh, gh.getIssue(n), sender.login, commands, event.payload.comment.body, effects, event.payload.repository?.full_name ?? '');
      if (reruns.length) gh.comment(n, [`${who} 已重跑 CI：`, ...reruns.map((r) => `- ${r}`)].join('\n'));
      if (errors.length) gh.comment(n, [`${who} 以下命令有问题，其余已执行：`, ...errors.map((e) => `- ${e}`)].join('\n'));
      else gh.react(event.payload.comment.id, '+1');
      return [n];
    }
  }
  return [];
}
