/**
 * Jira Source kind: a Jira issue that comes to match the Source's JQL, by default one assigned to the signed-in person in
 * status In Progress, is a request to do it. It reads and writes Jira through the tools of dsh-atlassian-plugin, which
 * signs in to Atlassian's remote MCP server; no Jira token is stored here.
 */
import type { Context } from '@deepseek-ai/cordis'
import { z } from 'zod'
import { key, type OutboundMessage, type Trigger } from '../core/index.ts'
import { family, KV, record } from '../kv.ts'
import { health, sourceContext, type SourceContext } from './host.ts'
import type { ContextMessage, ContextPart, Localized, SourceKind } from './kind.ts'
import { runAtlassianExport } from './atlassian-export.ts'
import { Wake, webhookManager } from './webhook.ts'

export const SOURCE = 'jira'
const TOOL_PREFIX = 'mcp__atlassian__'
const TEXT_MAX = 30_000

const JiraConfigSchema = z.object({
  site: z.string().trim().regex(/^([A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+)?$/, 'a host name such as example.atlassian.net').default(''),
  cloudId: z.string().trim().default(''),
  jql: z.string().trim().default('assignee = currentUser() AND status = "In Progress"'),
  pollSeconds: z.number().int().min(30).max(3600).default(60),
  failuresBeforeError: z.number().int().min(1).max(20).default(3),
  startDateField: z.string().trim().regex(/^(customfield_\d+)?$/, 'a field id such as customfield_12345').default(''),
  startDateTimeZone: z.string().trim().default('UTC').refine(zone => { try { new Intl.DateTimeFormat('en', { timeZone: zone }); return true } catch { return false } }, 'an IANA time zone such as America/Toronto'),
}).strict()
export type JiraConfig = z.infer<typeof JiraConfigSchema>

/** The issues matching the JQL at the last poll, with how often each came to match; undefined before the first poll. */
const MATCHING = record<Record<string, { entries: number; present: boolean }>>('jira-matching')
/** The issue Triggers whose start date was attempted, so a restart retries only one not yet attempted and none twice. */
const START_DATE_DONE = family<true, [trigger: string]>('jira-start-date:')
/** The Jira comment each outbound message became, by message ID, so a retried send does not post twice. */
const SENT = KV.jira.sent

/** Calls one tool of dsh-atlassian-plugin and returns its text; the plugin registers them once it is signed in. */
export type AtlassianCall = (tool: string, args: Record<string, unknown>, signal?: AbortSignal) => Promise<string>
interface ToolLike { parameters?: { properties?: Record<string, unknown> }; execute(args: unknown, exec: unknown): Promise<unknown> }
interface ToolRegistry { get(name: string): ToolLike | undefined }
export function atlassianCaller(tools: ToolRegistry): AtlassianCall & { accepts(tool: string, parameter: string): boolean } {
  let calls = 0
  const call = async (tool: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<string> => {
    const definition = tools.get(TOOL_PREFIX + tool)
    if (!definition) throw new Error('The Atlassian tools are not available: install dsh-atlassian-plugin in this profile and sign in with /atlassian login')
    const id = 'dsh-superagent-jira-' + ++calls
    const exec = { callId: id, rootCallId: id, token: id, name: TOOL_PREFIX + tool, args, signal: signal ?? new AbortController().signal,
      deferContext: () => {}, concludeTurn: () => {} }
    const value = await definition.execute(args, exec) as { content?: { type?: string; text?: string }[]; isError?: boolean }
    const text = (value.content ?? []).flatMap(block => block.type === 'text' && block.text ? [block.text] : []).join('\n')
    if (value.isError) throw new Error(`${tool} failed: ${text || 'no detail'}`)
    return text
  }
  return Object.assign(call, { accepts: (tool: string, parameter: string) => !!tools.get(TOOL_PREFIX + tool)?.parameters?.properties?.[parameter] })
}

const UserSchema = z.looseObject({ accountId: z.string(), displayName: z.string().nullish(), accountType: z.string().nullish() }).nullish()
const IssueSchema = z.looseObject({
  id: z.string(), key: z.string().regex(/^[A-Z][A-Z0-9_]*-\d+$/),
  fields: z.looseObject({
    summary: z.string().nullish(), description: z.unknown().optional(), updated: z.string().nullish(), assignee: UserSchema,
    status: z.looseObject({ name: z.string() }).nullish(), project: z.looseObject({ key: z.string() }).nullish(),
    comment: z.looseObject({ comments: z.array(z.looseObject({ id: z.string(), author: UserSchema, body: z.unknown(), created: z.string().nullish(), updated: z.string().nullish() })).default([]) }).nullish(),
  }),
})
type Issue = z.infer<typeof IssueSchema>
type Comment = NonNullable<Issue['fields']['comment']>['comments'][number]
const SearchSchema = z.looseObject({ issues: z.array(z.unknown()).default([]), isLast: z.boolean().nullish(), nextPageToken: z.string().nullish() })

/** The JSON object in a tool's text; a text without one is an error the tool printed, thrown as it is. */
const json = (text: string): unknown => {
  const start = text.indexOf('{')
  if (start === -1) throw new Error(text.trim() || 'The Atlassian tool returned nothing')
  return JSON.parse(text.slice(start))
}
/** Issue keys per `key in (…)` query, so one long list does not make one long query. */
const KEYS_PER_QUERY = 50
const textOf = (value: unknown): string => typeof value === 'string' ? value : value == null ? '' : JSON.stringify(value)
const cut = (text: string): string => text.length > TEXT_MAX ? text.slice(0, TEXT_MAX) + '\n… (cut; read the issue for the rest)' : text
const siteOf = (config: JiraConfig): string => config.cloudId || config.site
export const issueUrl = (config: Pick<JiraConfig, 'site'>, issueKey: string): string => config.site ? 'https://' + config.site + '/browse/' + issueKey : ''

/** The Trigger of an issue coming to match the JQL for the entry-th time; its assignee is its actor. */
export function issueTrigger(issue: Issue, entry: number, config: JiraConfig): Trigger {
  const assignee = issue.fields.assignee
  const summary = issue.fields.summary ?? ''
  const url = issueUrl(config, issue.key)
  return { id: key('jira-issue', issue.key, String(entry)), source: SOURCE, threads: [{ source: SOURCE, id: issue.key }],
    actor: { source: SOURCE, id: assignee?.accountId ?? '' }, human: !!assignee && assignee.accountType !== 'app', addressed: 'direct',
    at: issue.fields.updated ? new Date(issue.fields.updated).toISOString() : new Date().toISOString(),
    text: cut(issue.key + ': ' + summary + '\n\nStatus: ' + (issue.fields.status?.name ?? '') + '\n\n' + textOf(issue.fields.description)),
    channel: { source: SOURCE, thread: SOURCE + ':' + issue.key, address: { key: issue.key } },
    ...url ? { url } : {},
    meta: { key: issue.key, project: issue.fields.project?.key ?? '', status: issue.fields.status?.name ?? '', entry, kind: 'issue' } }
}

/**
 * The Trigger of a comment on an issue a ticket follows. Keyed by the comment alone, so an edit is not delivered again; `human`
 * is false for a bot's comment and for one this Source posted, which is written as the same person.
 */
export function commentTrigger(issue: Issue, comment: Comment, human: boolean, config: JiraConfig): Trigger {
  const url = issueUrl(config, issue.key)
  return { id: key('jira-comment', issue.key, comment.id), source: SOURCE, threads: [{ source: SOURCE, id: issue.key }],
    actor: { source: SOURCE, id: comment.author?.accountId ?? '' }, human,
    at: comment.created ? new Date(comment.created).toISOString() : new Date().toISOString(), text: cut(textOf(comment.body)),
    channel: { source: SOURCE, thread: SOURCE + ':' + issue.key, address: { key: issue.key } },
    ...url ? { url: url + '?focusedCommentId=' + comment.id } : {},
    meta: { key: issue.key, project: issue.fields.project?.key ?? '', status: issue.fields.status?.name ?? '', kind: 'comment', commentId: comment.id } }
}

/** The Jira kind, bound to the Atlassian tools and to the Source's state for remembering sent comments. */
export function jiraKind(call: ReturnType<typeof atlassianCaller>, state: () => SourceContext | undefined, retry: () => void = () => {}): SourceKind<JiraConfig> {
  const config = (): JiraConfig | undefined => state()?.config<JiraConfig>(SOURCE)
  const readIssue = async (issueKey: string, signal?: AbortSignal): Promise<Issue> => {
    const current = config()
    if (!current) throw new Error('The Jira Source is off')
    return IssueSchema.parse(json(await call('getJiraIssue', { cloudId: siteOf(current), issueIdOrKey: issueKey,
      fields: ['summary', 'description', 'status', 'assignee', 'project', 'updated', 'comment'], responseContentFormat: 'markdown' }, signal)))
  }
  return {
    kind: SOURCE,
    title: { zh: 'Jira', en: 'Jira' },
    description: { zh: '符合 JQL 的 Jira 问题（默认：分配给登录者、状态为 In Progress）每次进入这个条件就是一次请求；回复写成问题的评论。通过 dsh-atlassian-plugin 读写 Jira。', en: 'Each time a Jira issue comes to match the JQL (by default: assigned to the signed-in person, in status In Progress) it is a request; replies are comments on the issue. Reads and writes Jira through dsh-atlassian-plugin.' },
    schema: JiraConfigSchema,
    fields: [
      { key: 'site', type: 'text', pattern: '[A-Za-z0-9.\\-]+', label: { zh: 'Jira 站点', en: 'Jira site' }, hint: { zh: '例如 example.atlassian.net', en: 'Such as example.atlassian.net' } },
      { key: 'cloudId', type: 'text', label: { zh: 'Cloud ID', en: 'Cloud ID' }, advanced: true, hint: { zh: '空着时用站点名。', en: 'Empty uses the site name.' } },
      { key: 'jql', type: 'text', label: { zh: 'JQL', en: 'JQL' }, hint: { zh: '问题每次进入这个查询的结果就是一次请求。第一次轮询时已在结果里的问题不算。', en: 'Each time an issue enters this query\'s results it is a request. Issues already in the results at the first poll do not count.' } },
      { key: 'startDateField', type: 'text', advanced: true, label: { zh: '开始日期字段', en: 'Start date field' }, hint: { zh: '字段 ID，例如 customfield_12345。问题以 In Progress 进入 JQL 时，若该字段为空，则写入进入当天。空着则不写。', en: 'A field id such as customfield_12345. An issue that enters the JQL in status In Progress gets the day it entered in this field, if the field is empty. Empty writes nothing.' } },
      { key: 'startDateTimeZone', type: 'text', advanced: true, label: { zh: '开始日期时区', en: 'Start date time zone' }, hint: { zh: 'IANA 时区，例如 America/Toronto；默认 UTC。', en: 'An IANA time zone such as America/Toronto; default UTC.' } },
      { key: 'pollSeconds', type: 'number', advanced: true, min: 30, max: 3600, label: { zh: '轮询间隔 / 秒', en: 'Polling interval / seconds' } },
      { key: 'failuresBeforeError', type: 'number', advanced: true, min: 1, max: 20, label: { zh: '连续失败几次后报告异常', en: 'Failed polls before reporting an error' } },
    ],
    health: ['jira'],
    retry,
    scope: () => ({ listened: true, observed: false }),
    channel: {
      async send(_host, message: OutboundMessage) {
        const source = state(), current = config()
        if (!source || !current) throw new Error('The Jira Source is off')
        const issueKey = message.channel.address.key
        if (!issueKey) return 'gone'
        if (source.state.get(SENT(message.id))) return 'sent'
        const args: Record<string, unknown> = { cloudId: siteOf(current), issueIdOrKey: issueKey, commentBody: message.text }
        if (call.accepts('addCommentToJiraIssue', 'contentFormat')) args.contentFormat = 'markdown'
        try {
          const result = await call('addCommentToJiraIssue', args)
          let id = 'sent'
          try { id = String((json(result) as { id?: unknown }).id ?? 'sent') } catch { /* A non-JSON answer still means the comment was posted. */ }
          source.state.set(SENT(message.id), id)
          return 'sent'
        } catch (error) {
          if (/\b(404|does not exist|not found)\b/i.test(String(error))) return 'gone'
          throw error
        }
      },
      link: address => {
        const current = config()
        return { url: current ? issueUrl(current, address.key ?? '') : '', label: { zh: 'Jira ' + (address.key ?? ''), en: 'Jira ' + (address.key ?? '') } }
      },
    },
    threadContext: {
      messageId: trigger => String(trigger.meta.kind === 'comment' ? trigger.meta.commentId ?? '' : trigger.meta.key ?? ''),
      async read(_commands, trigger, part): Promise<ContextPart> {
        const issue = await readIssue(String(trigger.meta.key ?? trigger.threads[0]?.id ?? ''))
        const current = config()
        const root: ContextMessage = { id: issue.key, from: issue.fields.assignee?.displayName ?? '', at: issue.fields.updated ?? '',
          text: cut((issue.fields.summary ?? '') + '\n\n' + textOf(issue.fields.description)), ...current?.site ? { url: issueUrl(current, issue.key) } : {} }
        if (part !== 'thread') return { messages: [root], body: { key: issue.key, status: issue.fields.status?.name ?? '' } }
        const comments = (issue.fields.comment?.comments ?? []).map((comment): ContextMessage => ({ id: comment.id,
          from: comment.author?.displayName ?? comment.author?.accountId ?? '', at: comment.created ?? '', text: cut(textOf(comment.body)),
          ...comment.author?.accountType === 'app' ? { bot: true as const } : {} }))
        return { messages: [root, ...comments], body: { key: issue.key, status: issue.fields.status?.name ?? '' } }
      },
    },
    find: query => {
      const match = /(?:^|\/browse\/)([A-Z][A-Z0-9_]*-\d+)\b/.exec(query.trim())
      return { threads: match ? [SOURCE + ':' + match[1]] : [], terms: [] }
    },
    policy: {
      schema: z.object({ allowed: z.array(z.object({ id: z.string().trim().min(1).max(200), name: z.string().trim().max(100).optional() }).strict()).default([]) }).strict(),
      fields: [{ key: 'allowed', type: 'rows', label: { zh: '能发起工作的 Jira 账号', en: 'Jira accounts that may originate work' },
        hint: { zh: '问题的经办人在名单里时，问题进入 JQL 才算请求。写 Atlassian accountId。', en: 'An issue entering the JQL is a request only when its assignee is on this list. Write the Atlassian accountId.' },
        columns: [{ key: 'id', type: 'text', label: { zh: 'accountId', en: 'accountId' } }, { key: 'name', type: 'text', label: { zh: '名字', en: 'Name' }, optional: true }] }],
      explicit: { zh: '问题进入 JQL，且经办人在名单里。', en: 'An issue enters the JQL with an assignee on the list.' },
    },
    environment: {
      variables: [
        { key: 'DSH_SUPERAGENT_JIRA_ISSUE', description: { zh: '接下工单的 Jira 问题键，例如 ABC-123；工单不是从 Jira 来的时为空', en: 'Key of the Jira issue that started the ticket, such as ABC-123; empty when the ticket did not start on Jira' } },
        { key: 'DSH_SUPERAGENT_JIRA_URL', description: { zh: '那个 Jira 问题的网址', en: 'The page of that Jira issue' } },
        { key: 'DSH_SUPERAGENT_JIRA_SITE', description: { zh: 'Jira 站点；Atlassian 工具的 cloudId 用它', en: 'The Jira site; use it as the cloudId of the Atlassian tools' } },
      ],
      values: ({ config: current, trigger }) => {
        const issueKey = trigger?.source === SOURCE ? String(trigger.meta.key ?? '') : ''
        return { DSH_SUPERAGENT_JIRA_ISSUE: issueKey, DSH_SUPERAGENT_JIRA_URL: issueKey ? issueUrl(current, issueKey) : '', DSH_SUPERAGENT_JIRA_SITE: siteOf(current) }
      },
    },
    facts: (): Record<string, Localized | string> => ({}),
  }
}

/** One poll: the issues matching the JQL now; each one that was not matching before becomes a Trigger. */
export async function pollJira(ctx: SourceContext, call: AtlassianCall, config: JiraConfig, signal?: AbortSignal,
  startDateFailed: (line: string) => void = () => {}): Promise<string> {
  const site = siteOf(config)
  if (!site) throw new Error('The Jira Source names no site')
  const issues: Issue[] = []
  let token: string | undefined
  do {
    const page = SearchSchema.parse(json(await call('searchJiraIssuesUsingJql', { cloudId: site, jql: config.jql, maxResults: 100,
      fields: ['summary', 'description', 'status', 'assignee', 'project', 'updated'], responseContentFormat: 'markdown', ...token ? { nextPageToken: token } : {} }, signal)))
    for (const item of page.issues) { const parsed = IssueSchema.safeParse(item); if (parsed.success) issues.push(parsed.data) }
    token = page.isLast === false && page.nextPageToken ? page.nextPageToken : undefined
  } while (token && issues.length < 1000 && !signal?.aborted)
  // A poll cut short by a stop changes nothing: the issues it did not read would count as no longer matching.
  if (signal?.aborted) return 'stopped'
  // Past the cap, the issues not read are not known to have stopped matching.
  const complete = token === undefined
  const before = ctx.state.get(MATCHING)
  const now = new Set(issues.map(issue => issue.key))
  if (!before) {
    // The first poll sets the baseline: issues already matching ask for nothing.
    ctx.state.set(MATCHING, Object.fromEntries(issues.map(issue => [issue.key, { entries: 0, present: true }])))
    return 'baseline of ' + issues.length + ' issues already matching; they start no work'
  }
  const matching = { ...before }
  let started = 0
  for (const issue of issues) {
    if (signal?.aborted) break
    const seen = matching[issue.key]
    if (seen?.present) continue
    const entry = (seen?.entries ?? 0) + 1
    const trigger = issueTrigger(issue, entry, config)
    await ctx.receive(trigger)
    // A Trigger the Engine already holds, after a restart, still gets its start date if none was attempted.
    const failure = await setStartDate(ctx, call, config, issue, trigger)
    if (failure) startDateFailed(failure)
    ctx.threads.describe(SOURCE + ':' + issue.key, { label: issue.key + ' ' + (issue.fields.summary ?? ''), url: issueUrl(config, issue.key) })
    matching[issue.key] = { entries: entry, present: true }
    ctx.state.set(MATCHING, matching)
    started += 1
  }
  if (signal?.aborted) return issues.length + ' issues matching; ' + started + ' new; stopped'
  if (complete) for (const [issueKey, seen] of Object.entries(matching)) if (seen.present && !now.has(issueKey)) matching[issueKey] = { ...seen, present: false }
  ctx.state.set(MATCHING, matching)
  return issues.length + ' issues matching; ' + started + ' new'
}

/**
 * When an issue entered the JQL in status In Progress, sets the start date field to the day of its Trigger in the configured
 * zone if the field is present and empty when read (an edit between the read and the write can be overwritten). Attempted once
 * per Trigger, marked after the attempt, success or failure.
 * @returns a line when it failed; it never throws.
 */
async function setStartDate(ctx: SourceContext, call: AtlassianCall, config: JiraConfig, issue: Issue, trigger: Trigger): Promise<string | undefined> {
  const field = config.startDateField
  if (!field || issue.fields.status?.name.toLowerCase() !== 'in progress' || ctx.state.get(START_DATE_DONE(trigger.id))) return undefined
  try {
    const cloudId = siteOf(config)
    const read = json(await call('getJiraIssue', { cloudId, issueIdOrKey: issue.key, fields: [field] })) as { fields?: Record<string, unknown> }
    if (!read.fields || !(field in read.fields)) throw new Error('the answer has no ' + field + ' field')
    const value = read.fields[field]
    if (value === null || value === '') {
      const day = new Date(trigger.at).toLocaleDateString('en-CA', { timeZone: config.startDateTimeZone })
      await call('editJiraIssue', { cloudId, issueIdOrKey: issue.key, fields: { [field]: day } })
    }
    return undefined
  } catch (error) { return 'start date of ' + issue.key + ' not set: ' + String(error) }
  finally { ctx.state.set(START_DATE_DONE(trigger.id), true) }
}

/** The comment GitLab's Jira integration posts when a commit or merge request names the issue; it posts as a user account. */
const GITLAB_MENTION = /^\s*\[[^\]]*\]\([^)]*\) mentioned this issue in \[(merge request|a commit|commit)/

/**
 * One poll of the comments on the issues tickets follow: each comment made after its thread was first tracked becomes a
 * Trigger, which the Engine stores once by its id.
 * @returns how many new comments it passed on.
 */
export async function pollComments(ctx: SourceContext, call: AtlassianCall, config: JiraConfig, signal?: AbortSignal): Promise<number> {
  const threads = new Map(ctx.threads.subscribed(SOURCE).filter(thread => thread.subscriptions.length).map(thread => [thread.ref.id, thread]))
  const keys = [...threads.keys()].filter(issueKey => /^[A-Z][A-Z0-9_]*-\d+$/.test(issueKey))
  if (!keys.length) return 0
  const own = new Set(ctx.state.keys(SENT).map(sent => ctx.state.get(sent)))
  let passed = 0
  // Jira refuses a whole `key in (…)` query when one key is gone or unreadable: a refused batch is read key by key, skipping
  // the keys refused alone. When every key is refused, the error is Jira's or the plugin's, not a key's: it is thrown.
  const read = async (batch: string[]): Promise<unknown[]> => {
    try { return await search(batch) } catch (error) {
      if (batch.length === 1 || signal?.aborted) throw error
      const issues: unknown[] = []
      let failed = 0
      for (const issueKey of batch) {
        if (signal?.aborted) break
        try { issues.push(...await search([issueKey])) } catch { failed += 1 }
      }
      if (failed === batch.length) throw error
      return issues
    }
  }
  const search = async (batch: string[]): Promise<unknown[]> => {
    const issues: unknown[] = []
    let token: string | undefined
    do {
      const page = SearchSchema.parse(json(await call('searchJiraIssuesUsingJql', { cloudId: siteOf(config), jql: 'key in (' + batch.join(',') + ')',
        maxResults: 100, fields: ['summary', 'status', 'project', 'updated', 'comment'], responseContentFormat: 'markdown', ...token ? { nextPageToken: token } : {} }, signal)))
      issues.push(...page.issues)
      token = page.isLast === false && page.nextPageToken ? page.nextPageToken : undefined
    } while (token && !signal?.aborted)
    return issues
  }
  for (let at = 0; at < keys.length && !signal?.aborted; at += KEYS_PER_QUERY) {
    for (const item of await read(keys.slice(at, at + KEYS_PER_QUERY))) {
      const parsed = IssueSchema.safeParse(item)
      const thread = parsed.success ? threads.get(parsed.data.key) : undefined
      if (!parsed.success || !thread) continue
      const since = Date.parse(thread.createdAt)
      for (const comment of parsed.data.fields.comment?.comments ?? []) {
        if (signal?.aborted) return passed
        if (!comment.created || !(Date.parse(comment.created) > since)) continue
        // A comment this Source posted (an acknowledgement, question or ready note) is already on the ticket: skip it.
        if (own.has(comment.id)) continue
        // A worker's comment is recorded when its call returns, possibly while this poll waited for Jira: look it up now.
        if (ctx.state.get(KV.jira.worker(siteOf(config), comment.id))) continue
        const human = !!comment.author && comment.author.accountType !== 'app' && !GITLAB_MENTION.test(textOf(comment.body))
        if (await ctx.receive(commentTrigger(parsed.data, comment, human, config)) === 'stored') passed += 1
      }
    }
  }
  return passed
}

async function watch(ctx: SourceContext, call: AtlassianCall, signal: AbortSignal, wake = new Wake(), webhook?: { sync(): Promise<string> }): Promise<void> {
  let failures = 0
  // Start date failures wait here for the next report, so an error later in the poll does not lose them.
  const lost: string[] = []
  await ctx.ready
  if (!ctx.configured()) { ctx.report('jira', health('paused', 'setupPending')); return }
  while (!signal.aborted) {
    const config = ctx.config<JiraConfig>(SOURCE)
    const hook = await webhook?.sync()
    try {
      if (config) {
        const detail = await pollJira(ctx, call, config, signal, line => lost.push(line))
        const comments = await pollComments(ctx, call, config, signal)
        await runAtlassianExport(ctx, call, config)
        ctx.report('jira', { state: 'ready', detail: detail + '; ' + comments + ' new comments' + lost.splice(0).map(line => '; ' + line).join('') + (hook ? '; ' + hook : ''), at: new Date().toISOString() })
      }
      else ctx.report('jira', health('paused', 'sourceOff'))
      failures = 0
    } catch (error) {
      failures += 1
      if (!signal.aborted && failures >= (config?.failuresBeforeError ?? 1)) ctx.report('jira', health('error', 'pollFailures', { count: String(failures), error: String(error) + lost.splice(0).map(line => '; ' + line).join('') }))
    }
    await wake.wait((ctx.config<JiraConfig>(SOURCE)?.pollSeconds ?? 60) * 1000, signal)
  }
}

export const name = 'dsh-superagent-jira'
export const inject = ['orchestrator', 'tools']
export function apply(ctx: Context): void {
  const call = atlassianCaller(ctx.tools as unknown as ToolRegistry)
  let source: SourceContext | undefined
  let wake: Wake | undefined
  const kind = jiraKind(call, () => source, () => { wake?.trigger() })
  ctx.effect(() => ctx.orchestrator.sources.register(kind), 'jira: source kind')
  ctx.effect(() => {
    source = sourceContext(ctx.orchestrator, kind)
    const controller = new AbortController()
    const current = wake = new Wake(), webhook = webhookManager(() => { current.trigger() })
    const running = watch(source, call, controller.signal, current, webhook)
      .catch((error: unknown) => { source?.report('jira', { state: 'error', detail: String(error) }) })
    return async () => { controller.abort(); wake = undefined; await running; await webhook.close() }
  })
}
