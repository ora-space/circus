// The label registry. A label is `<prefix>:<value>`; only registered labels can be set
// through the bot.
import { prose } from './markdown.ts';

export interface LabelFamily {
  prefix: string;
  values: readonly string[];
  description: string;
  // Per-value description; falls back to `description`.
  descriptions?: Readonly<Record<string, string>>;
  color: string;
  // At most one value of the family per issue; setting one replaces the other.
  exclusive: boolean;
  // May be set by writing `<prefix>:<value>` in the issue body when the issue is opened.
  fromBody: boolean;
}

export const FAMILIES: readonly LabelFamily[] = [
  {
    prefix: 'type',
    values: ['task', 'bug', 'decision', 'question', 'idea'],
    description: '事项类型',
    descriptions: {
      task: '需要动手的工作',
      bug: '缺陷',
      decision: '等 owner 拍板的决策；关闭后是查"为什么这么定"的入口',
      question: '待调研或待澄清的问题',
      idea: '建议、想法，未决定做不做',
    },
    color: '1d76db',
    exclusive: true,
    fromBody: true,
  },
  {
    prefix: 'status',
    values: ['needs-owner', 'in-review', 'needs-author'],
    description: '等谁处理',
    descriptions: {
      'needs-owner': '等 owner 回复、决策或授权',
      'in-review': 'PR 待 owner 审',
      'needs-author': 'owner 或 reviewer 已回复、决定或提出要求，等作者跟进',
    },
    color: 'fbca04',
    exclusive: true,
    fromBody: true,
  },
  {
    prefix: 'priority',
    values: ['p0', 'p1', 'p2', 'p3'],
    description: '优先级',
    descriptions: { p0: '立即', p1: '高', p2: '中', p3: '低' },
    color: 'd93f0b',
    exclusive: true,
    fromBody: true,
  },
  {
    prefix: 'phase',
    values: ['1', '2', '3'],
    description: '事项属于 Ora 的哪个阶段',
    descriptions: {
      '1': 'v2 演示：功能覆盖演示场景',
      '2': 'desktop 与 cloud 协调：走正常 specs 流程',
      '3': '真实多租户云端集群：正式 Cloud 简化并对齐 v2-server API',
    },
    color: 'bfd4f2',
    exclusive: true,
    fromBody: true,
  },
  {
    // Not settable from the body: an author must not approve their own run.
    prefix: 'review',
    values: ['lgtm'],
    description: 'review 结论',
    descriptions: { lgtm: '别人审过运行 issue 的 PR，认为可以合并；作者重新打 status:in-review 或有人打 status:needs-author 时清除' },
    color: '0e8a16',
    exclusive: true,
    fromBody: false,
  },
  {
    prefix: 'repo',
    values: ['desktop', 'specs', 'cluster', 'cloud', 'sandbox', 'marketplace', 'dept-llm-gateway', 'codeagent-agent-ora-plugin'],
    description: '事项落在哪个 ora-space 仓库',
    color: 'c5def5',
    exclusive: false,
    fromBody: true,
  },
];

// Labels without a value that only the bot sets and removes; no command can change them.
export const BOT_LABELS = [
  { name: 'run', description: '一次运行：正文首行 Parent: #N', color: '5319e7' },
  { name: 'preflight', description: '依赖未完成时先做的运行：正文首行 Parent: #N (preflight)；依赖都关闭后转为 run', color: 'd4c5f9' },
] as const;

export const isBotLabel = (label: string) => BOT_LABELS.some((l) => l.name === label);

// Labels without a value that people set like registered ones. A bare word is too common in
// prose to match anywhere in a body, so the body sets a tag only on a `Labels:` line.
export const TAGS = [
  { name: 'v2', description: 'cloud v2：正式 v2 前端与 v2-server（API 基准）；运行 issue 随 parent 继承；不走 specs 流程；送审要附界面截图', color: 'f9d0c4' },
] as const;

export const V2 = 'v2';
export const isTag = (label: string) => TAGS.some((t) => t.name === label);

export function familyOf(label: string, families = FAMILIES): LabelFamily | undefined {
  const i = label.indexOf(':');
  if (i < 0) return undefined;
  const f = families.find((x) => x.prefix === label.slice(0, i));
  return f && f.values.includes(label.slice(i + 1)) ? f : undefined;
}

export const isKnown = (label: string, families = FAMILIES) => familyOf(label, families) !== undefined || isTag(label);

// Whether `<label>` written in the body is set when the issue opens.
export const isBodyLabel = (label: string, families = FAMILIES) => isTag(label) || familyOf(label, families)?.fromBody === true;

export function allLabels(families = FAMILIES): { name: string; description: string; color: string }[] {
  return [
    ...families.flatMap((f) => f.values.map((v) => ({ name: `${f.prefix}:${v}`, description: f.descriptions?.[v] ?? f.description, color: f.color }))),
    ...BOT_LABELS,
    ...TAGS,
  ];
}

// Registered labels of body-settable families written in the body's prose, in order of
// appearance, then tags on `Labels:` lines; an exclusive family keeps its first match.
export function labelsFromBody(body: string | null | undefined, families = FAMILIES): string[] {
  const text = prose(body);
  const found: string[] = [];
  for (const m of text.matchAll(/(?<![\w:/.-])([a-z][\w-]*):([\w.-]+)/g)) {
    const label = `${m[1]}:${m[2]}`;
    const f = familyOf(label, families);
    if (!f || !f.fromBody || found.includes(label)) continue;
    if (f.exclusive && found.some((l) => familyOf(l, families) === f)) continue;
    found.push(label);
  }
  for (const m of text.matchAll(/^\s*labels\s*[:：]([^\n]*)$/gim)) {
    for (const word of m[1].split(/\s+/)) if (isTag(word) && !found.includes(word)) found.push(word);
  }
  return found;
}

// The label set after removing then adding; adding to an exclusive family replaces its value.
// Labels outside the registry are kept untouched.
export function applyLabels(current: string[], add: string[], remove: string[], families = FAMILIES): string[] {
  let next = current.filter((l) => !remove.includes(l));
  for (const label of add) {
    const f = familyOf(label, families);
    if (f?.exclusive) next = next.filter((l) => familyOf(l, families) !== f);
    if (!next.includes(label)) next.push(label);
  }
  return next;
}
