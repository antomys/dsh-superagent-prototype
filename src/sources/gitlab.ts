/**
 * GitLab Source kind: names the GitLab instance, the projects the agent works on and the agent's glab, which makes GitLab the
 * forge instead of github.com. Requests reach the agent through other Sources, such as Jira, and workers open merge requests
 * with glab. GitLab pushes no events here: a poll tracks the merge requests of tickets (see `gitlab-mr.ts`).
 */
import type { Context } from '@deepseek-ai/cordis'
import { z } from 'zod'
import { GitlabAccountsSchema } from '../deployment.ts'
import { record } from '../kv.ts'
import { approvalProblems, pollMergeRequests, tracking } from './gitlab-mr.ts'
import { health, sourceContext, type SourceContext } from './host.ts'
import type { Localized, SourceKind } from './kind.ts'
import { Wake } from './poll.ts'

const POLL_MS = 60_000
const FAILURES_BEFORE_ERROR = 3
/** Polls in a row with nothing to track before polling pauses; it resumes once a ticket is open again. */
const IDLE_POLLS = 3
/** Merge requests updated after this time are read at the next poll; it trails each poll's start so none is missed. */
const SINCE = record<string>('gitlab-mr-since')

export const SOURCE = 'gitlab'
const GitlabConfigSchema = GitlabAccountsSchema.strict()
export type GitlabConfig = z.infer<typeof GitlabConfigSchema>

export const gitlabKind: SourceKind<GitlabConfig> = {
  kind: SOURCE,
  title: { zh: 'GitLab', en: 'GitLab' },
  description: { zh: '智能体交付工作的 GitLab：实例、项目和 glab。设置了项目时取代 GitHub；它轮询工单的合并请求，把新评论交给工单。', en: 'The GitLab the agent delivers to: its instance, projects and glab. With a project set it replaces GitHub; it polls the tickets\' merge requests and passes their new comments to the tickets.' },
  schema: GitlabConfigSchema,
  fields: [
    { key: 'host', type: 'text', pattern: '[A-Za-z0-9.\\-]+', label: { zh: 'GitLab 主机', en: 'GitLab host' },
      hint: { zh: '例如 gitlab.example.com。保存时检查账号和项目，然后重启 dsh-superagent。', en: 'Such as gitlab.example.com. Saving checks the account and projects, then restarts dsh-superagent.' } },
    { key: 'repositories', type: 'rows', label: { zh: '项目', en: 'Projects' },
      columns: [{ key: 'path', type: 'text', label: { zh: 'group/project', en: 'group/project' }, pattern: '[A-Za-z0-9_.\\-]+(/[A-Za-z0-9_.\\-]+)+' }] },
    { key: 'cli', type: 'text', label: { zh: '智能体的 GitLab CLI', en: 'Agent GitLab CLI' },
      hint: { zh: '命令名或绝对路径，登录到智能体账号的 glab。执行器以 glab 调用它，git 也用它取凭据。', en: 'A command name or absolute path of a glab signed in to the agent account. The Executor calls it as glab, and git takes its credentials from it.' } },
  ],
  health: ['gitlab'],
  environment: {
    variables: [
      { key: 'DSH_SUPERAGENT_GITLAB_HOST', description: { zh: '交付工作的 GitLab 主机；glab 调用用 --hostname 或 -R 指向它', en: 'The GitLab host work is delivered to; point glab at it with --hostname or -R' } },
      { key: 'DSH_SUPERAGENT_GITLAB_REPOSITORIES', description: { zh: '智能体工作的项目，空格分隔的 group/project；工单目录里每个项目一个子目录，以项目最后一段命名', en: 'The projects the agent works on, space-separated group/project; the ticket directory holds one subdirectory per project, named by its last path segment' } },
      { key: 'DSH_SUPERAGENT_GITLAB_ACCOUNT', description: { zh: '智能体的 GitLab 账号；glab 以它登录，所有 GitLab 操作都用 glab', en: 'The agent\'s GitLab account. glab is signed in to it; use glab for every GitLab operation' } },
      { key: 'DSH_SUPERAGENT_GITLAB_COMMIT_NAME', description: { zh: '提交作者名。这里的 git 没有身份：按提示词写明的作者提交，没有写明时用这个名字和下面的邮箱', en: 'Commit author name. git has no identity here: commit as the author these instructions name, or with this name and the email below when they name none' } },
      { key: 'DSH_SUPERAGENT_GITLAB_COMMIT_EMAIL', description: { zh: '提交作者邮箱', en: 'Commit author email' } },
    ],
    values: ({ deployment }) => {
      const gitlab = deployment.gitlab
      return { DSH_SUPERAGENT_GITLAB_HOST: gitlab?.host ?? '', DSH_SUPERAGENT_GITLAB_REPOSITORIES: gitlab?.repositories.map(item => item.path).join(' ') ?? '',
        DSH_SUPERAGENT_GITLAB_ACCOUNT: gitlab?.login ?? '', DSH_SUPERAGENT_GITLAB_COMMIT_NAME: gitlab?.name ?? '', DSH_SUPERAGENT_GITLAB_COMMIT_EMAIL: gitlab?.email ?? '' }
    },
  },
  facts: (deployment): Record<string, Localized | string> => deployment?.gitlab ? {
    cli: { zh: '当前账号 @' + deployment.gitlab.login, en: 'Current account @' + deployment.gitlab.login },
  } : {},
}

export const name = 'dsh-superagent-gitlab'
export const inject = ['orchestrator']
export function apply(ctx: Context): void {
  ctx.effect(() => ctx.orchestrator.sources.register(gitlabKind), 'gitlab: source kind')
  ctx.effect(() => {
    const source = sourceContext(ctx.orchestrator, gitlabKind)
    const controller = new AbortController()
    const wake = new Wake()
    const unpoll = ctx.orchestrator.sources.onPoll(gitlabKind.kind, () => { wake.trigger() })
    const running = watch(source, controller.signal, wake).catch((error: unknown) => { source.report('gitlab', { state: 'error', detail: String(error) }) })
    return async () => { unpoll(); controller.abort(); await running }
  })
}

async function watch(source: SourceContext, signal: AbortSignal, wake = new Wake()): Promise<void> {
  await source.ready
  if (signal.aborted) return
  const gitlab = source.configured() ? source.deployment.gitlab : undefined
  if (!source.configured()) { source.report('gitlab', health('paused', 'setupPending')); return }
  if (!gitlab) { source.report('gitlab', health('paused', 'sourceOff')); return }
  const where = gitlab.repositories.map(item => item.path).join(', ') + ' on ' + gitlab.host + ' as @' + gitlab.login
  let failures = 0, idle = 0
  while (!signal.aborted) {
    // Paused: nothing is open to track, so wait without calling GitLab until a ticket opens or reopens.
    if (idle >= IDLE_POLLS) {
      if (!tracking(source)) { await wake.wait(POLL_MS, signal); continue }
      idle = 0
    }
    const started = new Date(Date.now() - POLL_MS).toISOString()
    try {
      const detail = await pollMergeRequests(source, gitlab, source.state.get(SINCE), signal)
      source.state.set(SINCE, started)
      idle = tracking(source) ? 0 : idle + 1
      const paused = idle >= IDLE_POLLS ? '; paused: no open ticket or merge request' : ''
      // A merge request whose approvals cannot be read would never wake its ticket, so it is reported, not hidden: as an error
      // once reads failed as often in a row as polls do, and until then beside the detail.
      const unread = approvalProblems(source), failing = approvalProblems(source, FAILURES_BEFORE_ERROR)
      const unreadDetail = unread.length ? '; approvals unread on ' + unread.join('; ') : ''
      if (failing.length) source.report('gitlab', { state: 'error', at: new Date().toISOString(), detail: where + '; approvals unread on ' + unread.join('; ') })
      else source.report('gitlab', { state: 'ready', at: new Date().toISOString(), detail: where + '; ' + detail + paused + unreadDetail })
      failures = 0
    } catch (error) {
      failures += 1
      if (!signal.aborted && failures >= FAILURES_BEFORE_ERROR) source.report('gitlab', health('error', 'pollFailures', { count: String(failures), error: String(error) }))
    }
    await wake.wait(POLL_MS, signal)
  }
}
