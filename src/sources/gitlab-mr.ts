/**
 * GitLab merge request tracking. GitLab cannot push events here, so a poll lists the agent account's merge requests in each
 * project, with those an open ticket follows that another account opened (read one by one), binds each one that is a ticket's (by its branch, or as its worker reported it; see `ticketOf`) to that ticket,
 * passes its new notes to the ticket as Triggers, and reports its merge or close. A note the agent account wrote while the ticket's worker was at work is that worker's own reply,
 * so it reaches the ticket as context and resumes nothing.
 *
 * GitLab posts no note when a merge request starts to conflict, when a review leaves threads open or when its pipeline fails,
 * and a bot's note never resumes an ended ticket. So a slower sweep reads each tracked open merge request and, on the operator's
 * standing order, hands its ticket one Trigger per new problem state: conflicts, unresolved threads or a failed
 * pipeline. A draft, and a ticket a person stopped or put on hold, get nothing.
 *
 * An approval is no note either, so each read of a tracked open merge request also hands its tickets one Trigger per approval
 * not seen before, so a worker learns that the merge conditions it waits on have changed.
 */
import { z } from 'zod'
import { key, liveTicket, type Ticket, type Trigger } from '../core/index.ts'
import type { GitlabAccount } from '../deployment.ts'
import { CliError } from '../infra/commands.ts'
import { family, record } from '../kv.ts'
import type { SourceContext } from './host.ts'

export const SOURCE = 'gitlab'
/** Notes on a merge request are delivered from when it was first seen; earlier ones are history its worker can read. */
const SEEN = family<string, [mr: string]>('gitlab-mr-seen:')
/** The tracked merge requests still open, by Thread id: a ticket's, open or ended. */
const OPEN = record<string[]>('gitlab-mr-open')
/** When the open merge requests were last checked for problems. */
const CHECKED = record<string>('gitlab-mr-health-at')
/** The problem state last handed to a merge request's ticket, so one state is handed over once. */
const HEALTH = family<string, [mr: string]>('gitlab-mr-health:')
/**
 * The approvals of a merge request still to be handed over, written before the hand-over so a crash replays them even if the
 * approver revokes meanwhile. A Trigger's id names its approval, so the engine's record of Triggers is what keeps one from
 * being handed over twice; this holds nothing once they are handed over.
 */
const PENDING = family<{ user: number; username: string; approval: string }[], [mr: string]>('gitlab-mr-approved:')
/**
 * For approvals GitLab gives no time for: per approver, how many times a poll saw the approval revoked (`n`, which names the
 * approval) and whether it stands now, so only a revoke a poll saw makes the next approval a new one.
 */
const OCCURRENCE = family<Record<string, { n: number; here: boolean }>, [mr: string]>('gitlab-mr-occurrence:')
/** Why a merge request's approvals could not be read, and how many reads in a row failed, by Thread id, until they can be. */
const UNREAD = record<Record<string, { reason: string; count: number }>>('gitlab-mr-approvals-unread')
/** How often the open merge requests are checked for problems. */
export const HEALTH_EVERY_MS = 10 * 60_000
/** A worker's reply can land a little after its turn ended. */
const OWN_REPLY_GRACE_MS = 2 * 60_000
/** The first poll looks this far back for merge requests. */
const FIRST_LOOKBACK_MS = 30 * 24 * 3600_000
const TEXT_MAX = 30_000
/** GitLab's largest page; a list is read page by page up to `MAX_PAGES`. */
const PER_PAGE = 100
const MAX_PAGES = 50

const UserSchema = z.looseObject({ username: z.string(), name: z.string().nullish(), bot: z.boolean().nullish() })
const MergeRequestSchema = z.looseObject({
  iid: z.number(), title: z.string().nullish(), state: z.string(), web_url: z.string(), source_branch: z.string(),
  author: UserSchema, updated_at: z.string(), merged_at: z.string().nullish(), closed_at: z.string().nullish(),
})
export type MergeRequest = z.infer<typeof MergeRequestSchema>
const MergeRequestDetailSchema = z.looseObject({
  iid: z.number(), state: z.string(), web_url: z.string(), draft: z.boolean().nullish(), target_branch: z.string().nullish(),
  sha: z.string().nullish(), has_conflicts: z.boolean().nullish(), blocking_discussions_resolved: z.boolean().nullish(),
  head_pipeline: z.looseObject({ status: z.string(), web_url: z.string().nullish() }).nullish(),
})
export type MergeRequestDetail = z.infer<typeof MergeRequestDetailSchema>
const NoteSchema = z.looseObject({
  id: z.number(), body: z.string().nullish(), author: UserSchema, system: z.boolean().nullish(),
  created_at: z.string(), updated_at: z.string().nullish(),
  position: z.looseObject({ new_path: z.string().nullish(), old_path: z.string().nullish(), new_line: z.number().nullish(), old_line: z.number().nullish() }).nullish(),
})
const DiscussionSchema = z.looseObject({ id: z.string(), notes: z.array(NoteSchema).default([]) })
const ApprovalsSchema = z.looseObject({ state: z.string().nullish(), approved_by: z.array(z.looseObject({ approved_at: z.string().nullish(), user: z.looseObject({ id: z.number(), username: z.string() }) })) })
type Note = z.infer<typeof NoteSchema>

/** The Thread id of a merge request, such as `group/project!12`; its key is `gitlab:group/project!12`. */
export const mergeRequestThread = (project: string, iid: number): string => `${project}!${iid}`
const escape = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
/**
 * True when `branch` is the ticket's: its last path segment is the ticket's short name, or an issue key, a dash and the short
 * name, as the prepared branch is (`PROJ-12-<name>`, `feat/PROJ-12-<name>` or `agent/<name>`).
 */
export function ticketBranch(ticket: Pick<Ticket, 'execution'>, branch: string): boolean {
  const name = ticket.execution?.name
  if (!name) return false
  const leaf = branch.split('/').at(-1) ?? ''
  return leaf === name || new RegExp(`^[A-Za-z][A-Za-z0-9_]*-\\d+-${escape(name)}$`).test(leaf)
}
/** True when `text` names merge request `iid` of `project`: by its URL, or as `project!iid` or `<last path segment>!iid`. */
export function namesMergeRequest(text: string, project: string, iid: number): boolean {
  if (new RegExp(`/${escape(project)}/-/merge_requests/${iid}(?!\\d)`).test(text)) return true
  for (const [, path] of text.matchAll(new RegExp(`(?<![\\w./-])([\\w./-]+)!${iid}(?!\\d)`, 'g'))) {
    if (path === project || project.endsWith('/' + path)) return true
  }
  return false
}
/** The issue keys of the threads a ticket replies on, such as `PROJ-12` of `tracker:PROJ-12`. */
const issueKeys = (ticket: Ticket): string[] =>
  (ticket.channels ?? []).flatMap(channel => /^[^:]+:([A-Za-z][A-Za-z0-9_]*-\d+)$/.exec(channel.thread)?.[1]?.toUpperCase() ?? [])
const one = (tickets: Ticket[]): Ticket | undefined => tickets.length === 1 ? tickets[0] : undefined
/**
 * The ticket a merge request belongs to. A branch named after a ticket decides, an open ticket before an ended one, the newest
 * first among each. Without one, merge request `project!iid` is the ticket's that is already bound to it, else the single open
 * ticket whose issue key starts the branch's last segment, else the single open ticket whose worker named it in a report, as
 * workers do right after opening one.
 */
export function ticketOf(ctx: Pick<SourceContext, 'tickets'> & Partial<Pick<SourceContext, 'threads'>>, branch: string, project?: string, iid?: number): Ticket | undefined {
  const tickets = ctx.tickets.list()
  const matching = tickets.filter(item => ticketBranch(item, branch))
  if (matching.length || project === undefined || iid === undefined) return matching.find(item => liveTicket(item)) ?? matching[0]
  const thread = ctx.threads?.get(`${SOURCE}:${mergeRequestThread(project, iid)}`)
  const bound = tickets.filter(item => thread?.subscriptions.includes(item.id) && !thread.context?.includes(item.id))
  if (bound.length) return bound.find(item => liveTicket(item)) ?? bound[0]
  const live = tickets.filter(item => liveTicket(item))
  const leaf = (branch.split('/').at(-1) ?? '').toUpperCase()
  return one(live.filter(item => issueKeys(item).some(key => leaf === key || leaf.startsWith(key + '-'))))
    ?? one(live.filter(item => item.assignments.some(assignment => assignment.report && namesMergeRequest(assignment.report.summary, project, iid))))
}
/** Whether ISO time `a` is after `b`, whatever offsets they carry; an unreadable time counts as after. */
const isAfter = (a: string, b: string): boolean => { const x = Date.parse(a), y = Date.parse(b); return Number.isNaN(x) || Number.isNaN(y) || x > y }
/** True when the agent account wrote the note during one of the ticket's assignments, or shortly after it ended. */
export function ownReply(ticket: Ticket, note: Pick<Note, 'author' | 'created_at'>, login: string, now: number): boolean {
  if (note.author.username.toLowerCase() !== login.toLowerCase()) return false
  const at = Date.parse(note.created_at)
  return ticket.assignments.some(assignment => {
    const ends = [assignment.endedAt, assignment.report?.at, assignment.idleAt].flatMap(value => value ? [Date.parse(value)] : [])
    const end = assignment.state === 'pending' || assignment.state === 'running' ? now : Math.max(...ends, Date.parse(assignment.createdAt))
    return at >= Date.parse(assignment.createdAt) && at <= end + OWN_REPLY_GRACE_MS
  })
}
const cut = (text: string): string => text.length > TEXT_MAX ? text.slice(0, TEXT_MAX) + '\n… (cut; read the merge request for the rest)' : text

/** The Trigger of a note on a merge request; an edited note is a new Trigger. */
export function noteTrigger(project: string, mr: Pick<MergeRequest, 'iid' | 'web_url'>, discussion: string, note: Note, human: boolean): Trigger {
  const thread = mergeRequestThread(project, mr.iid)
  const path = note.position?.new_path ?? note.position?.old_path
  const line = note.position?.new_line ?? note.position?.old_line
  const place = path ? `${path}${line != null ? ':' + line : ''}\n\n` : ''
  return { id: key('gitlab-note', thread, String(note.id), note.updated_at ?? note.created_at), source: SOURCE,
    threads: [{ source: SOURCE, id: thread }], actor: { source: SOURCE, id: note.author.username }, human,
    at: note.updated_at ?? note.created_at, text: cut(place + (note.body ?? '')), url: `${mr.web_url}#note_${note.id}`,
    meta: { project, iid: mr.iid, noteId: note.id, discussionId: discussion, kind: 'note', ...path ? { path, line: line ?? null } : {} } }
}

const encode = (project: string): string => encodeURIComponent(project)
async function json<T>(ctx: SourceContext, schema: z.ZodType<T>, path: string, signal?: AbortSignal): Promise<T> {
  return schema.parse(JSON.parse(await ctx.commands.withSignal(signal).glab(['api', '--hostname', ctx.deployment.gitlab!.host, path])))
}
/** Every page of a GitLab list (`path` already has a query), up to `MAX_PAGES` of `PER_PAGE`. */
async function list<T>(ctx: SourceContext, schema: z.ZodType<T>, path: string, signal?: AbortSignal): Promise<T[]> {
  const items: T[] = []
  for (let page = 1; page <= MAX_PAGES && !signal?.aborted; page++) {
    const batch = await json(ctx, z.array(schema), `${path}&per_page=${PER_PAGE}&page=${page}`, signal)
    items.push(...batch)
    if (batch.length < PER_PAGE) break
  }
  return items
}
/**
 * True while a ticket bound to the merge request's Thread can decide an approval: one a person did not stop that does not follow
 * the Thread only for context. Without one, the engine would send the approval to Eval.
 */
const wakeable = (ctx: SourceContext, thread: string): boolean => {
  const bound = ctx.threads.get(`${SOURCE}:${thread}`)
  return bound?.subscriptions.some(id => { const ticket = ctx.tickets.get(id); return !!ticket && ticket.ended?.by !== 'human' && !bound.context?.includes(id) }) ?? false
}
/** Forgets what is kept of a merge request's approvals. */
function forget(ctx: SourceContext, thread: string): void {
  ctx.state.set(PENDING(thread), undefined)
  ctx.state.set(OCCURRENCE(thread), undefined)
  setUnread(ctx, thread, undefined)
}
/** Records a failed read of a merge request's approvals or state, unless the Source is shutting down. */
function noteUnread(ctx: SourceContext, thread: string, error: unknown, signal?: AbortSignal): void {
  if (!signal?.aborted) setUnread(ctx, thread, String(error).split('\n')[0]!.slice(0, 200))
}
function setUnread(ctx: SourceContext, thread: string, reason: string | undefined): void {
  const { [thread]: previous, ...rest } = ctx.state.get(UNREAD) ?? {}
  if (reason !== undefined) ctx.state.set(UNREAD, { ...rest, [thread]: { reason, count: (previous?.count ?? 0) + 1 } })
  else if (previous) ctx.state.set(UNREAD, rest)
}
/** The merge requests whose approvals could not be read in at least `failures` reads in a row, with the reason; the Source reports them in its health. */
export const approvalProblems = (ctx: Pick<SourceContext, 'state'>, failures = 1): string[] =>
  Object.entries(ctx.state.get(UNREAD) ?? {}).filter(([, unread]) => unread.count >= failures).map(([thread, unread]) => `${thread}: ${unread.reason}`)

/**
 * Hands the tickets bound to an open merge request one human Trigger per approval the engine has not received, as a person's
 * comment on it is (an ended ticket resumes unless a person stopped it). The agent account's own approval is ignored; any other
 * approver counts, a review bot included, since the deployment configures none. An approval is named by its `approved_at`, so one
 * given again is a new Trigger; GitLab versions that send no time name it by the approver and the revokes a poll saw, so one
 * revoked and given again between two polls goes unseen (shortcut: upgrade GitLab). The state comes from the approvals read when it has one, and from the merge request
 * otherwise, since the list that found it may be stale; a merged or closed one gets nothing. A failed read is recorded for
 * `approvalProblems` and left for the next poll or sweep, so it does not hold back the notes.
 */
async function wakeOnApprovals(ctx: SourceContext, gitlab: GitlabAccount, project: string, mr: Pick<MergeRequest, 'iid' | 'web_url' | 'state'>, signal?: AbortSignal): Promise<void> {
  const thread = mergeRequestThread(project, mr.iid)
  if (mr.state !== 'opened' || !wakeable(ctx, thread)) return forget(ctx, thread)
  const triggerId = (item: { user: number; approval: string }) => key('gitlab-approval', thread, String(item.user), item.approval)
  const pending = [...ctx.state.get(PENDING(thread)) ?? []]
  const before = ctx.state.get(OCCURRENCE(thread)) ?? {}
  const occurrence: Record<string, { n: number; here: boolean }> = {}
  let state: string | null | undefined, failure: unknown
  const unread = (error: unknown) => noteUnread(ctx, thread, error, signal)
  try {
    const approvals = await json(ctx, ApprovalsSchema, `projects/${encode(project)}/merge_requests/${mr.iid}/approvals`, signal)
    state = approvals.state
    for (const { user, approved_at } of approvals.approved_by) {
      if (!approved_at) occurrence[user.id] = { n: before[user.id]?.n ?? 0, here: true }
      const item = { user: user.id, username: user.username, approval: approved_at ?? `#${occurrence[user.id]!.n}` }
      if (user.username.toLowerCase() !== gitlab.login.toLowerCase() && !ctx.triggers.get(triggerId(item)) && !pending.some(other => triggerId(other) === triggerId(item))) pending.push(item)
    }
  } catch (error) { failure = error }
  // Wakes already kept are replayed even while the approvals cannot be read, once the merge request itself reads open.
  if (failure !== undefined && !pending.length) return unread(failure)
  // shortcut: one small entry stays per approver GitLab gave no time for, until the merge request's records go; only GitLab versions that send no time need it.
  if (failure === undefined) {
    for (const [id, was] of Object.entries(before)) if (!occurrence[id]) occurrence[id] = was.here ? { n: was.n + 1, here: false } : was
    // What was seen is kept before the merge request is confirmed open, so a reset of the approvals meanwhile cannot lose it.
    ctx.state.set(OCCURRENCE(thread), Object.keys(occurrence).length ? occurrence : undefined)
    ctx.state.set(PENDING(thread), pending.length ? pending : undefined)
  }
  try { if (pending.length && !state) state = (await json(ctx, MergeRequestDetailSchema, `projects/${encode(project)}/merge_requests/${mr.iid}`, signal)).state }
  catch (error) { return unread(error) }
  if (state && state !== 'opened') return forget(ctx, thread)
  if (failure !== undefined) unread(failure); else setUnread(ctx, thread, undefined)
  while (pending.length) {
    // Checked right before each hand-over: a ticket may have been stopped while the read or the previous one was awaited.
    if (!wakeable(ctx, thread)) return forget(ctx, thread)
    const item = pending[0]!
    await ctx.receive({ id: triggerId(item), source: SOURCE, threads: [{ source: SOURCE, id: thread }],
      actor: { source: SOURCE, id: item.username }, human: true, at: new Date().toISOString(), url: mr.web_url,
      text: `Merge request ${thread} (${mr.web_url}) was approved by @${item.username}.`, meta: { project, iid: mr.iid, kind: 'approval' } })
    pending.shift()
    ctx.state.set(PENDING(thread), pending.length ? pending : undefined)
  }
}
/**
 * The merge requests of `project` an open ticket follows that are not among `listed`, the agent's own: those another account
 * opened, such as one assigned to the operator that a plugin bound to its ticket, which the agent's lists never show. One list
 * request names them by iid, with `query` (such as `updated_after` or `state`); a failed one is recorded for
 * `approvalProblems` on each and left for the next poll.
 */
async function boundMergeRequests(ctx: SourceContext, project: string, listed: readonly MergeRequest[], query: string, signal?: AbortSignal): Promise<MergeRequest[]> {
  const prefix = `${SOURCE}:${mergeRequestThread(project, 0).slice(0, -1)}`
  const known = new Set(listed.map(mr => mr.iid))
  const iids = [...new Set(ctx.tickets.open().flatMap(ticket => (ticket.follows ?? []).flatMap(follow => {
    const iid = follow.thread.startsWith(prefix) && !follow.closed ? Number(follow.thread.slice(prefix.length)) : NaN
    return Number.isInteger(iid) && !known.has(iid) ? [iid] : []
  })))]
  if (!iids.length || signal?.aborted) return []
  try { return await list(ctx, MergeRequestSchema, `projects/${encode(project)}/merge_requests?${iids.map(iid => `iids[]=${iid}`).join('&')}${query}`, signal) }
  catch (error) { for (const iid of iids) noteUnread(ctx, mergeRequestThread(project, iid), error, signal); return [] }
}
/** True when a ticket follows the merge request's Thread as its own, such as one a plugin bound with `own`. */
const ownedByTicket = (ctx: SourceContext, thread: string): boolean => ctx.tickets.open()
  .some(ticket => ticket.follows?.some(follow => follow.thread === `${SOURCE}:${thread}` && follow.own && !follow.closed))
/** Drops a merge request from the tracked open ones. */
function untrack(ctx: SourceContext, thread: string): void {
  const open = ctx.state.get(OPEN) ?? []
  if (open.includes(thread)) ctx.state.set(OPEN, open.filter(item => item !== thread))
}

/**
 * One poll of one project: the agent's merge requests updated since `since`, and those an open ticket follows that the agent did
 * not author (see `boundMergeRequests`), when updated since then. Each one that is a ticket's binds to that ticket
 * (an ended ticket only subscribes), passes its new notes, and reports its merge or close. Notes are passed on from `since`,
 * which trails the previous poll, so none written before a merge request was first polled is lost; on the `first` poll,
 * which looks back a long way, from now, so history does not resume tickets.
 * @returns how many notes it passed on.
 */
export async function pollProject(ctx: SourceContext, gitlab: GitlabAccount, project: string, since: string, signal?: AbortSignal, first = false): Promise<number> {
  const mrs = await list(ctx, MergeRequestSchema, `projects/${encode(project)}/merge_requests?author_username=${encodeURIComponent(gitlab.login)}` +
    `&updated_after=${encodeURIComponent(since)}&order_by=updated_at`, signal)
  mrs.push(...await boundMergeRequests(ctx, project, mrs, `&updated_after=${encodeURIComponent(since)}`, signal))
  let passed = 0
  for (const mr of mrs) {
    if (signal?.aborted) break
    const ticket = ticketOf(ctx, mr.source_branch, project, mr.iid)
    if (!ticket) continue
    const thread = mergeRequestThread(project, mr.iid)
    // A person stopped the ticket: its merge request is no longer tracked, so polling can pause.
    // Another ticket bound to its Thread may still be woken by an approval.
    if (ticket.ended?.by === 'human') {
      if (mr.state === 'opened' && wakeable(ctx, thread)) ctx.state.set(OPEN, [...new Set([...ctx.state.get(OPEN) ?? [], thread])])
      else untrack(ctx, thread)
      await wakeOnApprovals(ctx, gitlab, project, mr, signal)
      continue
    }
    const ref = { source: SOURCE, id: thread }
    const threadKey = `${SOURCE}:${thread}`
    if (mr.state === 'opened' && !(liveTicket(ticket) ? ticket.follows?.some(item => item.thread === threadKey && !item.closed) : ctx.threads.get(threadKey)?.subscriptions.includes(ticket.id))) {
      ctx.tickets.bindThread(ticket.id, ref, true)
    }
    ctx.threads.describe(threadKey, { label: `${project}!${mr.iid} ${mr.title ?? ''}`.trim(), url: mr.web_url })
    let firstSeen = ctx.state.get(SEEN(thread))
    if (!firstSeen) { firstSeen = first ? new Date().toISOString() : since; ctx.state.set(SEEN(thread), firstSeen) }
    if (ctx.threads.get(threadKey)?.subscriptions.includes(ticket.id)) {
      const discussions = await list(ctx, DiscussionSchema, `projects/${encode(project)}/merge_requests/${mr.iid}/discussions?sort=asc`, signal)
      const now = Date.now()
      for (const discussion of discussions) for (const note of discussion.notes) {
        if (note.system || !isAfter(note.updated_at ?? note.created_at, firstSeen)) continue
        const current = ctx.tickets.get(ticket.id) ?? ticket
        const human = !note.author.bot && !ownReply(current, note, gitlab.login, now)
        if (await ctx.receive(noteTrigger(project, mr, discussion.id, note, human)) === 'stored') passed += 1
      }
    }
    await wakeOnApprovals(ctx, gitlab, project, mr, signal)
    const open = new Set(ctx.state.get(OPEN) ?? [])
    if (mr.state === 'opened') open.add(thread); else open.delete(thread)
    ctx.state.set(OPEN, [...open])
    if (mr.state === 'merged') ctx.tickets.threadClosed(ref, 'merged', mr.merged_at ?? mr.updated_at)
    else if (mr.state === 'closed') ctx.tickets.threadClosed(ref, 'closed', mr.closed_at ?? mr.updated_at)
  }
  return passed
}
/**
 * True while there is something to track: an open ticket, which may open a merge request, or a tracked merge request still
 * open, whose notes may resume its ticket. A ticket a person stopped counts for neither.
 */
export const tracking = (ctx: Pick<SourceContext, 'state' | 'tickets'>): boolean =>
  ctx.tickets.open().length > 0 || (ctx.state.get(OPEN) ?? []).length > 0

/** What keeps an open, non-draft merge request from being merged: conflicts, unresolved threads, a failed pipeline. */
export function mergeRequestProblems(mr: MergeRequestDetail): string[] {
  if (mr.state !== 'opened' || mr.draft) return []
  return [
    ...mr.has_conflicts ? [`it conflicts with ${mr.target_branch ?? 'its target branch'}`] : [],
    ...mr.blocking_discussions_resolved === false ? ['it has unresolved threads'] : [],
    ...mr.head_pipeline?.status === 'failed' ? [`its pipeline failed${mr.head_pipeline.web_url ? ` (${mr.head_pipeline.web_url})` : ''}`] : [],
  ]
}
/** The Trigger that hands a merge request's problems to its ticket, on the operator's standing order. */
export function healthTrigger(project: string, mr: MergeRequestDetail, problems: string[], at: string): Trigger {
  const thread = mergeRequestThread(project, mr.iid)
  const text = `Merge request ${project}!${mr.iid} can't be merged: ${problems.join('; ')}.\n\n` +
    'Standing order from the operator: fix what blocks your merge requests without waiting to be asked. Rebase onto the ' +
    'target branch and resolve conflicts; read every unresolved thread, fix what is actionable or reply with the reason, and ' +
    'resolve it; fix a failed pipeline, or rerun it when the failure is unrelated and say so. Then confirm GitLab shows the merge ' +
    'request mergeable and report. Merge only under your merge criteria; never approve. If this merge request is not yours to fix, say why ' +
    'and do nothing.'
  return { id: key('gitlab-health', thread, problems.join('|'), mr.sha ?? ''), source: SOURCE,
    threads: [{ source: SOURCE, id: thread }], actor: { source: SOURCE, id: 'mr-watch' }, human: true, at, text, url: mr.web_url,
    meta: { project, iid: mr.iid, kind: 'health', problems } }
}
/**
 * The merge requests to keep watching among those the sweep did not list, which it looks up one by one, since its list may be
 * cut short: those still read open that a ticket can be woken by, whose approvals it reads. A merge request outside the projects,
 * with no such ticket, gone (404), merged or closed is dropped with what is kept of its approvals; a read that fails keeps one
 * a ticket can be woken by.
 */
async function unlisted(ctx: SourceContext, gitlab: GitlabAccount, tracked: string[], signal?: AbortSignal): Promise<string[]> {
  const watched = (ctx.state.get(OPEN) ?? []).filter(thread => !tracked.includes(thread))
  const kept: string[] = []
  const known = new Set([...watched, ...ctx.state.keys(PENDING).map(stored => stored.slice(PENDING.prefix.length)),
    ...ctx.state.keys(OCCURRENCE).map(stored => stored.slice(OCCURRENCE.prefix.length)), ...Object.keys(ctx.state.get(UNREAD) ?? {})])
  for (const thread of known) {
    if (signal?.aborted) return watched
    if (tracked.includes(thread)) continue
    const at = thread.lastIndexOf('!'), project = thread.slice(0, at)
    if (!gitlab.repositories.some(item => item.path === project) || !wakeable(ctx, thread)) { forget(ctx, thread); continue }
    let read: unknown
    const mr = await json(ctx, MergeRequestDetailSchema, `projects/${encode(project)}/merge_requests/${thread.slice(at + 1)}`, signal)
      .catch((error: unknown) => { read = error; return error instanceof CliError && error.code === 404 ? null : undefined })
    if (mr === undefined) { noteUnread(ctx, thread, read, signal); kept.push(thread); continue }
    if (!mr || mr.state !== 'opened') { forget(ctx, thread); continue }
    kept.push(thread)
    await wakeOnApprovals(ctx, gitlab, project, mr, signal)
  }
  return kept
}
/**
 * Lists the agent's open merge requests in every project, with the open ones its open tickets follow (see `boundMergeRequests`),
 * at most every `HEALTH_EVERY_MS`, and hands a new problem state of each one that is a ticket's to that ticket, when it is the
 * agent's own or one the ticket follows as its own. It lists them afresh rather than relying on the poll, which only sees merge
 * requests updated since the last one, while a merge request starts to conflict without being updated. A complete sweep
 * also sets the tracked open merge requests to those it found, so one closed or stopped unseen does not keep polling going.
 * @returns how many merge requests it handed over.
 */
export async function checkMergeRequests(ctx: SourceContext, gitlab: GitlabAccount, signal?: AbortSignal, now = Date.now()): Promise<number> {
  const last = ctx.state.get(CHECKED)
  if (last && now - Date.parse(last) < HEALTH_EVERY_MS) return 0
  let handed = 0
  const tracked: string[] = []
  for (const { path: project } of gitlab.repositories) {
    if (signal?.aborted) break
    const open = await list(ctx, MergeRequestSchema, `projects/${encode(project)}/merge_requests?author_username=${encodeURIComponent(gitlab.login)}` +
      '&state=opened', signal)
    open.push(...await boundMergeRequests(ctx, project, open, '&state=opened', signal))
    for (const item of open) {
      if (signal?.aborted) break
      const ticket = ticketOf(ctx, item.source_branch, project, item.iid)
      if (!ticket) continue
      const thread = mergeRequestThread(project, item.iid)
      const stopped = ticket.ended?.by === 'human'
      if (stopped && !wakeable(ctx, thread)) continue
      tracked.push(thread)
      const ref = { source: SOURCE, id: thread }
      if (!stopped && !ctx.threads.get(`${SOURCE}:${thread}`)?.subscriptions.includes(ticket.id)) ctx.tickets.bindThread(ticket.id, ref, true)
      await wakeOnApprovals(ctx, gitlab, project, item, signal)
      // The standing order to fix what blocks a merge request is for the agent's own and those a ticket follows as its own.
      if (stopped || (item.author.username.toLowerCase() !== gitlab.login.toLowerCase() && !ownedByTicket(ctx, thread))) continue
      const mr = await json(ctx, MergeRequestDetailSchema, `projects/${encode(project)}/merge_requests/${item.iid}?with_merge_status_recheck=true`, signal)
      const problems = mergeRequestProblems(mr)
      if (!problems.length) { ctx.state.set(HEALTH(thread), ''); continue }
      const trigger = healthTrigger(project, mr, problems, new Date(now).toISOString())
      if (ctx.state.get(HEALTH(thread)) === trigger.id) continue
      await ctx.receive(trigger)
      ctx.state.set(HEALTH(thread), trigger.id)
      handed += 1
    }
  }
  if (!signal?.aborted) {
    const kept = await unlisted(ctx, gitlab, tracked, signal)
    // Noted as done only once the lookups finished, so an abort in them repeats the sweep after a restart.
    if (!signal?.aborted) { ctx.state.set(CHECKED, new Date(now).toISOString()); ctx.state.set(OPEN, [...new Set([...tracked, ...kept])]) }
  }
  return handed
}

/** Polls every project from `since`, which the caller moves on only after a poll succeeded. */
export async function pollMergeRequests(ctx: SourceContext, gitlab: GitlabAccount, since: string | undefined, signal?: AbortSignal): Promise<string> {
  const from = since ?? new Date(Date.now() - FIRST_LOOKBACK_MS).toISOString()
  let passed = 0
  for (const { path } of gitlab.repositories) passed += await pollProject(ctx, gitlab, path, from, signal, since === undefined)
  const handed = await checkMergeRequests(ctx, gitlab, signal)
  return `${gitlab.repositories.length} projects polled; ${passed} new notes` + (handed ? `; ${handed} merge requests handed back with problems` : '')
}
