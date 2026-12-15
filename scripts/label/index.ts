import { issueNumber, UsageError, type Command } from '../lib/context.ts';
import { isKnown } from '../lib/labels.ts';
import { formatSlash, fromSigned } from '../lib/slash.ts';

const usage = `label N [+]L... -L... [--body-file F]
    在 #N 评论 /label、/unlabel，由 bot 修改 label。+status:in-review 前先 /assign reviewer（作者以外的人）；
    reviewer 回复后（PR 上 approve 或提出修改）打 +status:needs-author 交回作者。--body-file 的内容
    （UTF-8，- 为 stdin）写在同一条评论里命令之前：v2 运行打 +status:in-review 时，用它附上界面截图。`;

export const command: Command = {
  usage,
  run(args, ctx) {
    const n = issueNumber(args[0], usage);
    const rest = args.slice(1);
    const file = rest.indexOf('--body-file');
    const note = file < 0 ? undefined : rest.splice(file, 2)[1];
    if (file >= 0 && !note) throw new UsageError(`label: --body-file 要写文件路径\n\n${usage}`);
    const commands = fromSigned(rest, 'label', 'unlabel');
    if (!commands.length) throw new UsageError(usage);
    const unknown = commands.flatMap((c) => c.args).filter((l) => !isKnown(l));
    if (unknown.length) throw new UsageError(`label: 未登记的 label：${unknown.join(' ')}`);
    const parts = [note && ctx.read(note).trim(), formatSlash(commands)].filter(Boolean);
    ctx.gh(['issue', 'comment', String(n), '-R', ctx.repo, '--body-file', '-'], parts.join('\n\n'));
  },
};
