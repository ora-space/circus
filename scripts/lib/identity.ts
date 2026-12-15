// Who the session acts as. Agents share their human's GitHub account, so this is also who
// the agent is talking to. circus has no owner: everyone is a collaborator, and some also
// maintain repositories (MAINTAINERS.md). Nobody's word is final on its own; agreement comes
// from the reviewers an author asks.
import type { Context } from './context.ts';
import { maintainedBy, readMaintainers } from './maintainers.ts';

export interface Identity {
  login: string;
  maintains: string[];
}

export function whoami(ctx: Context): Identity {
  const login = ctx.gh(['api', 'user', '--jq', '.login']).trim();
  return { login, maintains: maintainedBy(readMaintainers(ctx.root), login) };
}

export function describeIdentity(id: Identity): string {
  const role = id.maintains.length ? `维护 ${id.maintains.join('、')}` : '不维护任何仓库';
  return `你是 @${id.login}（协作者，${role}）。circus 没有 owner：你开的 issue 由你推进，送审时自己指定 reviewer；维护者的 approve 计入合并条件，但不是拍板人。`;
}
