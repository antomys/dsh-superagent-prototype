/** Tool-call guards: a worker acts only on Jira issues of its own ticket's project, and the main Session's schedules name a model. */
import { z } from 'zod'
import type { Ticket } from '../core/index.ts'
import { configPath, readJson } from '../infra/local-config.ts'

export interface ToolCall { name: string; arguments: unknown }
const ATLASSIAN = 'mcp__atlassian__'
/** The Atlassian tools that change an issue, which a worker may use on issues of its ticket's project only. */
export const ISSUE_TOOLS: readonly string[] = ['addCommentToJiraIssue', 'transitionJiraIssue'].map(tool => ATLASSIAN + tool)
const ISSUE_KEY = /^[A-Za-z][A-Za-z0-9_]*-\d+$/

/** The keys of the Jira issues `ticket` belongs to: the issues it was accepted from, which its replies go to, and the ones it follows. */
export function ticketIssues(ticket: Pick<Ticket, 'channels' | 'follows'>): Set<string> {
  const keys = new Set<string>()
  for (const channel of ticket.channels) if (channel.source === 'jira' && channel.address.key) keys.add(channel.address.key.toUpperCase())
  for (const follow of ticket.follows ?? []) if (follow.thread.startsWith('jira:')) keys.add(follow.thread.slice('jira:'.length).toUpperCase())
  return keys
}

const siteId = (site: string): string => site.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/+$/, '')

/**
 * The refusal for a call that comments on or transitions an issue the ticket does not belong to, `undefined` for any other call.
 * The issue must be named by its key: an id has no project to compare, so it is refused too. Any issue in a project of one of the
 * ticket's issues is allowed, on the Jira site the Source uses only: project keys are local to a site, so the call's cloudId must be
 * the one `site` the Source reads with (its cloudId, else its host name; compared without case, scheme or trailing slash).
 */
export function foreignIssue(ticket: Pick<Ticket, 'channels' | 'follows'>, { name, arguments: input }: ToolCall, site: string): string | undefined {
  if (!ISSUE_TOOLS.includes(name)) return undefined
  const args = (input ?? {}) as { issueIdOrKey?: unknown; cloudId?: unknown }
  const tool = name.slice(ATLASSIAN.length)
  const projects = new Set([...ticketIssues(ticket)].map(key => key.split('-')[0]!))
  const where = projects.size ? `issues in project ${[...projects].join(', ')}` : 'no issue, as this ticket did not start on Jira'
  const target = typeof args.issueIdOrKey === 'string' ? args.issueIdOrKey.trim() : ''
  if (!ISSUE_KEY.test(target)) {
    return `${tool} refused: name the issue by its key, such as ABC-123; a worker may act on ${where} only`
  }
  if (!projects.has(target.toUpperCase().split('-')[0]!)) {
    return `${tool} refused: ${target} is not in this ticket's project; a worker may act on ${where} only`
  }
  if (!siteId(site) || typeof args.cloudId !== 'string' || siteId(args.cloudId) !== siteId(site)) {
    return `${tool} refused: pass the Jira site ${site.trim() || '(not configured)'} as cloudId; a worker may act on the ticket's own Jira site only`
  }
  return undefined
}

const ADD_COMMENT = ATLASSIAN + 'addCommentToJiraIssue'
interface ToolOutcome {
  isError?: boolean
  content?: readonly { type?: string; text?: string }[]
  /** The tool's full value; for an MCP tool its `content` and `structuredContent`, which the text shown to the model may cut short. */
  value?: unknown
}
const idIn = (text: string): string | undefined => {
  const start = text.indexOf('{')
  if (start === -1) return undefined
  try {
    const id = (JSON.parse(text.slice(start)) as { id?: unknown }).id
    return idOf(id)
  } catch { return undefined }
}
const idOf = (id: unknown): string | undefined => (typeof id === 'string' && id !== '') || typeof id === 'number' ? String(id) : undefined
/** The first ID found in a text block of `content`, each block read on its own; `content` of any other shape names none. */
const idInContent = (content: unknown): string | undefined => {
  if (!Array.isArray(content)) return undefined
  for (const block of content as { type?: string; text?: unknown }[]) {
    const id = block?.type === 'text' && typeof block.text === 'string' ? idIn(block.text) : undefined
    if (id) return id
  }
  return undefined
}

/**
 * The ID of the Jira comment a successful `addCommentToJiraIssue` call created, read from the tool's full value, else from
 * the text shown to the model; `undefined` for any other call, a failed one, an edit of an existing comment (which does not
 * make it the worker's), or an answer without an ID.
 */
export function postedComment({ name, arguments: input }: ToolCall, result: ToolOutcome): string | undefined {
  const edited = (input as { commentId?: unknown } | null)?.commentId
  if (name !== ADD_COMMENT || result.isError || edited != null && edited !== '') return undefined
  const value = result.value as { content?: unknown; structuredContent?: { id?: unknown } | null } | null | undefined
  return idOf(value?.structuredContent?.id) ?? idInContent(value?.content) ?? idInContent(result.content)
}

const ScheduledTasksSchema = z.object({
  defaultModel: z.object({ provider: z.string().min(1), model: z.string().min(1), reasoningEffort: z.string().min(1).optional() }).strict(),
}).strict()
export type ScheduleModel = z.infer<typeof ScheduledTasksSchema>['defaultModel']
const SCHEDULED_TASKS_ENV = 'DSH_SUPERAGENT_SCHEDULED_TASKS'

/** The default model for scheduled tasks from `scheduled-tasks.json`; `undefined` when there is no file or it is not valid. */
export function scheduleDefaultModel(path = configPath('scheduled-tasks.json', SCHEDULED_TASKS_ENV)): ScheduleModel | undefined {
  try {
    const raw = readJson(path)
    return raw === undefined ? undefined : ScheduledTasksSchema.parse(raw).defaultModel
  } catch { return undefined }
}

/**
 * The refusal for a `schedule_create` that names no model for the Sessions its deliveries open, which tells the Session which
 * to pass. `undefined` for any other call, for a schedule delivered to the Session itself, which has no model to choose, when
 * there is no default model, and when the `schedule_create` tool has no `model` parameter (a DSH without schedule models).
 */
export function scheduleModel({ name, arguments: input }: ToolCall, defaults: ScheduleModel | undefined, accepts: boolean): string | undefined {
  if (name !== 'schedule_create' || !defaults || !accepts) return undefined
  const args = (input ?? {}) as { model?: unknown; target?: unknown }
  if (args.model !== undefined || args.target === 'this_session') return undefined
  return 'schedule_create refused: name the model the scheduled task starts on, so it does not run on an expensive default. Pass model '
    + JSON.stringify(defaults) + ' unless the person asked for another model (list_subagent_models lists them).'
}

const BrowserToolsSchema = z.object({ servers: z.array(z.string().min(1)) }).strict()
const BROWSER_TOOLS_ENV = 'DSH_SUPERAGENT_BROWSER_TOOLS'

/** The MCP servers whose tools workers may use, from `browser-tools.json` (`{"servers": ["name", ...]}`); none when there is no file or it is not valid. */
export function workerMcpServers(path = configPath('browser-tools.json', BROWSER_TOOLS_ENV)): string[] {
  try {
    const raw = readJson(path)
    return raw === undefined ? [] : BrowserToolsSchema.parse(raw).servers
  } catch { return [] }
}
