/**
 * GitLab merge request tracking. GitLab cannot push events here, so a poll lists the agent account's merge requests in each
 * project, binds each one whose source branch is a ticket's to that ticket, passes its new notes to the ticket as Triggers, and
 * reports its merge or close. A note the agent account wrote while the ticket's worker was at work is that worker's own reply,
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
 * The approvals seen on a merge request, by approver's user id: a random id given to the approval when it was first seen, which
 * names its Trigger, and whether that Trigger was handed over. The id is stored before the hand-over, so a crash in between
 * retries the same Trigger, which the engine drops as a duplicate. An approver who revoked is dropped, so approving again is a new approval.
 */
const APPROVED = family<Record<string, { id: string; sent: boolean }>, [mr: string]>('gitlab-mr-approved:')
/** Why a merge request's approvals could not be read, by Thread id, until they can be. */
const UNREAD = record<Record<string, string>>('gitlab-mr-approvals-unread')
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
const ApprovalsSchema = z.looseObject({ state: z.string().nullish(), approved_by: z.array(z.looseObject({ user: z.looseObject({ id: z.number(), username: z.string() }) })) })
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
/** The ticket a branch belongs to: an open one before an ended one, the newest first among each. */
export function ticketOf(ctx: Pick<SourceContext, 'tickets'>, branch: string): Ticket | undefined {
  const matching = ctx.tickets.list().filter(item => ticketBranch(item, branch))
  return matching.find(item => liveTicket(item)) ?? matching[0]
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
/** True while a ticket bound to the merge request's Thread can be woken: one a person did not stop. */
const wakeable = (ctx: SourceContext, thread: string): boolean =>
  ctx.threads.get(`${SOURCE}:${thread}`)?.subscriptions.some(id => { const ticket = ctx.tickets.get(id); return !!ticket && ticket.ended?.by !== 'human' }) ?? false
/** Forgets what is kept of a merge request's approvals. */
function forget(ctx: SourceContext, thread: string): void {
  ctx.state.set(APPROVED(thread), undefined)
  setUnread(ctx, thread, undefined)
}
function setUnread(ctx: SourceContext, thread: string, reason: string | undefined): void {
  const { [thread]: previous, ...rest } = ctx.state.get(UNREAD) ?? {}
  if (previous !== reason) ctx.state.set(UNREAD, reason === undefined ? rest : { ...rest, [thread]: reason })
}
/** The merge requests whose approvals cannot be read, with the reason; the Source reports them in its health. */
export const approvalProblems = (ctx: Pick<SourceContext, 'state'>): string[] =>
  Object.entries(ctx.state.get(UNREAD) ?? {}).map(([thread, reason]) => `${thread}: ${reason}`)

/**
 * Hands the tickets bound to an open merge request one human Trigger per approval not seen before, as a person's comment on it
 * is (an ended ticket resumes unless a person stopped it). The agent account's own approval is ignored; any other approver counts,
 * a review bot included, since the deployment configures none. The state comes from the approvals read when it has one, and from
 * the merge request otherwise, since the list that found it may be stale; a merged or closed one gets nothing. A failed read is
 * recorded for `approvalProblems` and left for the next poll or sweep, so it does not hold back the notes.
 */
async function wakeOnApprovals(ctx: SourceContext, gitlab: GitlabAccount, project: string, mr: Pick<MergeRequest, 'iid' | 'web_url' | 'state'>, signal?: AbortSignal): Promise<void> {
  const thread = mergeRequestThread(project, mr.iid)
  if (mr.state !== 'opened' || !wakeable(ctx, thread)) return forget(ctx, thread)
  const approved = new Map<number, string>()
  const next: Record<string, { id: string; sent: boolean }> = {}
  const seen = ctx.state.get(APPROVED(thread)) ?? {}
  try {
    const approvals = await json(ctx, ApprovalsSchema, `projects/${encode(project)}/merge_requests/${mr.iid}/approvals`, signal)
    for (const { user } of approvals.approved_by) if (user.username.toLowerCase() !== gitlab.login.toLowerCase()) approved.set(user.id, user.username)
    for (const id of approved.keys()) next[id] = seen[id] ?? { id: crypto.randomUUID(), sent: false }
    const state = Object.values(next).some(item => !item.sent)
      ? approvals.state ?? (await json(ctx, MergeRequestDetailSchema, `projects/${encode(project)}/merge_requests/${mr.iid}`, signal)).state : 'opened'
    if (state !== 'opened') return forget(ctx, thread)
  } catch (error) {
    if (!signal?.aborted) setUnread(ctx, thread, String(error).split('\n')[0]!.slice(0, 200))
    return
  }
  setUnread(ctx, thread, undefined)
  ctx.state.set(APPROVED(thread), next)
  for (const [id, username] of approved) {
    if (next[id]!.sent) continue
    await ctx.receive({ id: key('gitlab-approval', thread, String(id), next[id]!.id), source: SOURCE, threads: [{ source: SOURCE, id: thread }],
      actor: { source: SOURCE, id: username }, human: true, at: new Date().toISOString(), url: mr.web_url,
      text: `Merge request ${thread} (${mr.web_url}) was approved by @${username}.`, meta: { project, iid: mr.iid, kind: 'approval' } })
    next[id] = { ...next[id]!, sent: true }
    ctx.state.set(APPROVED(thread), next)
  }
}
/** Drops a merge request from the tracked open ones. */
function untrack(ctx: SourceContext, thread: string): void {
  const open = ctx.state.get(OPEN) ?? []
  if (open.includes(thread)) ctx.state.set(OPEN, open.filter(item => item !== thread))
}

/**
 * One poll of one project: the agent's merge requests updated since `since`. Each one on a ticket's branch binds to that ticket
 * (an ended ticket only subscribes), passes its new notes, and reports its merge or close. Notes are passed on from `since`,
 * which trails the previous poll, so none written before a merge request was first polled is lost; on the `first` poll,
 * which looks back a long way, from now, so history does not resume tickets.
 * @returns how many notes it passed on.
 */
export async function pollProject(ctx: SourceContext, gitlab: GitlabAccount, project: string, since: string, signal?: AbortSignal, first = false): Promise<number> {
  const mrs = await list(ctx, MergeRequestSchema, `projects/${encode(project)}/merge_requests?author_username=${encodeURIComponent(gitlab.login)}` +
    `&updated_after=${encodeURIComponent(since)}&order_by=updated_at`, signal)
  let passed = 0
  for (const mr of mrs) {
    if (signal?.aborted) break
    const ticket = ticketOf(ctx, mr.source_branch)
    if (!ticket) continue
    const thread = mergeRequestThread(project, mr.iid)
    // A person stopped the ticket: its merge request is no longer tracked, so polling can pause.
    // Another ticket bound to its Thread may still be woken by an approval.
    if (ticket.ended?.by === 'human') {
      if (!wakeable(ctx, thread)) untrack(ctx, thread)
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
    'request mergeable and report. Never merge, approve or enable auto-merge. If this merge request is not yours to fix, say why ' +
    'and do nothing.'
  return { id: key('gitlab-health', thread, problems.join('|'), mr.sha ?? ''), source: SOURCE,
    threads: [{ source: SOURCE, id: thread }], actor: { source: SOURCE, id: 'mr-watch' }, human: true, at, text, url: mr.web_url,
    meta: { project, iid: mr.iid, kind: 'health', problems } }
}
/**
 * Lists the agent's open merge requests in every project, at most every `HEALTH_EVERY_MS`, and hands a new problem state of
 * each one on a ticket's branch to that ticket. It lists them afresh rather than relying on the poll, which only sees merge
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
    for (const item of open) {
      if (signal?.aborted) break
      const ticket = ticketOf(ctx, item.source_branch)
      if (!ticket) continue
      const thread = mergeRequestThread(project, item.iid)
      const stopped = ticket.ended?.by === 'human'
      if (stopped && !wakeable(ctx, thread)) continue
      tracked.push(thread)
      const ref = { source: SOURCE, id: thread }
      if (!stopped && !ctx.threads.get(`${SOURCE}:${thread}`)?.subscriptions.includes(ticket.id)) ctx.tickets.bindThread(ticket.id, ref, true)
      await wakeOnApprovals(ctx, gitlab, project, item, signal)
      if (stopped) continue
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
    ctx.state.set(CHECKED, new Date(now).toISOString()); ctx.state.set(OPEN, tracked)
    // What is kept of approvals goes with the merge requests this sweep no longer tracks.
    for (const stored of ctx.state.keys(APPROVED)) { const thread = stored.slice(APPROVED.prefix.length); if (!tracked.includes(thread)) forget(ctx, thread) }
    for (const thread of Object.keys(ctx.state.get(UNREAD) ?? {})) if (!tracked.includes(thread)) setUnread(ctx, thread, undefined)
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
