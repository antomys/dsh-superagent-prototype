import { describe, expect, it } from 'vitest'
import { CliError } from '../src/infra/commands.ts'
import { approvalProblems, checkMergeRequests, HEALTH_EVERY_MS, mergeRequestProblems, ownReply, pollMergeRequests, pollProject, ticketBranch, ticketOf, tracking } from '../src/sources/gitlab-mr.ts'
import type { SourceContext } from '../src/sources/host.ts'
import type { Ticket } from '../src/core/index.ts'
import type { GitlabAccount } from '../src/deployment.ts'

const gitlab: GitlabAccount = { cli: 'glab', host: 'gitlab.example.com', login: 'operator', name: 'Operator', email: 'i@example.com',
  repositories: [{ path: 'dev/example-service', url: '', defaultBranch: 'main' }] }
const past = '2026-01-01T00:00:00.000Z'
const later = (ms: number) => new Date(Date.now() + ms).toISOString()
const ticket = (id: string, name: string, extra: Partial<Ticket> = {}): Ticket => ({ id, title: id, execution: { name }, assignments: [
  { id: 'a', state: 'ended', createdAt: past, endedAt: past }], ...extra } as unknown as Ticket)
const mr = (iid: number, branch: string, state = 'opened', extra: Record<string, unknown> = {}) => ({ iid, title: 'MR ' + iid, state,
  web_url: `https://gitlab.example.com/dev/example-service/-/merge_requests/${iid}`, source_branch: branch, author: { username: 'operator' }, updated_at: past, ...extra })
const note = (id: number, username: string, at: string, extra: Record<string, unknown> = {}) =>
  ({ id, body: 'Note ' + id, author: { username }, system: false, created_at: at, updated_at: at, ...extra })

/** `ids` stands for the engine's durable record of the Triggers it received; `state` for the plugin's store. */
function fake(tickets: Ticket[], state = new Map<string, unknown>(), ids = new Set<string>()) {
  const subscriptions = new Map<string, string[]>(), followed = new Map<string, string[]>()
  const bound: string[] = [], closed: string[] = [], received: { id: string; human: boolean; text: string; actor: { id: string } }[] = []
  let crash: false | 'before' | 'after' = false, mrs: unknown[] = [], discussions: Record<number, unknown[]> = {}, details: Record<number, unknown> = {}, approvers: Record<number, { id: number; username: string; approved_at?: string }[]> = {}, approvalFields: Record<number, unknown> = {}
  const reads: string[] = []
  const ctx = {
    deployment: { gitlab },
    commands: { withSignal: () => ({ glab: async (args: string[]) => {
      const path = args.at(-1)!
      reads.push(path)
      // A list answers one page, as GitLab does.
      const page = (items: unknown[]) => {
        const at = Number(/[?&]page=(\d+)/.exec(path)?.[1] ?? 1), size = Number(/per_page=(\d+)/.exec(path)?.[1] ?? 20)
        return JSON.stringify(items.slice((at - 1) * size, at * size))
      }
      const approvals = /merge_requests\/(\d+)\/approvals/.exec(path)
      if (approvals) return JSON.stringify({ ...approvalFields[Number(approvals[1])] as object, approved_by: (approvers[Number(approvals[1])] ?? []).map(({ approved_at, ...user }) => ({ ...approved_at ? { approved_at } : {}, user })) })
      const discussion = /merge_requests\/(\d+)\/discussions/.exec(path)
      if (discussion) return page(discussions[Number(discussion[1])] ?? [])
      const detail = /merge_requests\/(\d+)(\?|$)/.exec(path)
      if (detail) { const iid = Number(detail[1]); return JSON.stringify(details[iid] ?? (mrs as { iid: number }[]).find(item => item.iid === iid)) }
      // A list by iids answers the merge requests read one by one, as GitLab's `iids[]` filter does.
      const iids = [...path.matchAll(/iids\[\]=(\d+)/g)].map(match => Number(match[1]))
      const after = /updated_after=([^&]+)/.exec(path)?.[1]
      const listed = iids.length ? iids.flatMap(iid => details[iid] ? [details[iid] as { state: string; updated_at: string }] : [])
        .filter(item => !after || Date.parse(item.updated_at) > Date.parse(decodeURIComponent(after))) : mrs
      return page(path.includes('state=opened') ? (listed as { state: string }[]).filter(item => item.state === 'opened') : listed)
    } }) },
    state: { get: (k: string) => state.get(k), set: (k: string, v: unknown) => { if (v === undefined) state.delete(k); else state.set(k, v) }, keys: (family: { prefix: string }) => [...state.keys()].filter(item => item.startsWith(family.prefix)) },
    tickets: { list: () => tickets, open: () => tickets.filter(item => !item.ended), get: (id: string) => tickets.find(item => item.id === id),
      bindThread: (id: string, ref: { source: string; id: string }) => {
        const key = `${ref.source}:${ref.id}`
        bound.push(`${id} ${key}`); subscriptions.set(key, [...subscriptions.get(key) ?? [], id])
        // As the engine does, an open ticket also follows the thread.
        const bound_ = tickets.find(item => item.id === id)!
        if (!bound_.ended) bound_.follows = [...bound_.follows ?? [], { thread: key, own: true }]
      },
      threadClosed: (ref: { id: string }, outcome: string) => { closed.push(`${ref.id} ${outcome}`) } },
    threads: { get: (key: string) => subscriptions.has(key) ? { subscriptions: subscriptions.get(key), context: followed.get(key) } : undefined, describe: () => {} },
    triggers: { get: (id: string) => ids.has(id) ? { id } : undefined },
    receive: async (trigger: { id: string }) => {
      if (crash === 'before') throw new Error('crashed before the engine stored the Trigger')
      if (ids.has(trigger.id)) return 'duplicate'
      ids.add(trigger.id); received.push(trigger as never)
      if (crash === 'after') throw new Error('crashed after the engine stored the Trigger')
      return 'stored'
    },
  } as unknown as SourceContext
  return { ctx, bound, closed, received, reads, state, ids,
    crash: (value: typeof crash) => { crash = value },
    context: (thread: string, ...tickets: string[]) => { followed.set(thread, tickets) },
    subscribe: (thread: string, ...tickets: string[]) => { subscriptions.set(thread, tickets) },
    approvalFields: (iid: number, value: Record<string, unknown>) => { approvalFields[iid] = value },
    set: (list: unknown[], notes: Record<number, unknown[]> = {}) => { mrs = list; discussions = notes },
    detail: (iid: number, value: Record<string, unknown>) => { details[iid] = value },
    approve: (iid: number, ...users: { id: number; username: string; bot?: boolean; approved_at?: string }[]) => { approvers[iid] = users } }
}

describe('GitLab merge request tracking', () => {
  it('binds a ticket\'s merge request by branch and passes on only the notes written after it was first seen', async () => {
    const h = fake([ticket('t1', 'wait-units-abc')])
    h.set([mr(5, 'PROJ-1-wait-units-abc'), mr(6, 'someone-else')], { 5: [{ id: 'd0', notes: [note(1, 'alex', past)] }] })
    await pollMergeRequests(h.ctx, gitlab, undefined)
    expect(h.bound).toEqual(['t1 gitlab:dev/example-service!5'])
    expect(h.received).toEqual([])
    h.set([mr(5, 'PROJ-1-wait-units-abc')], { 5: [{ id: 'd0', notes: [note(1, 'alex', past)] }, { id: 'd1', notes: [
      note(2, 'alex', later(1000), { position: { new_path: 'src/a.ts', new_line: 12 } }), note(3, 'bot', later(1000), { system: true })] }] })
    await pollMergeRequests(h.ctx, gitlab, past)
    expect(h.bound).toHaveLength(1)
    expect(h.received).toMatchObject([{ human: true, actor: { id: 'alex' }, text: 'src/a.ts:12\n\nNote 2' }])
  })
  it('treats the agent account\'s note during a worker\'s turn as the worker\'s own reply, and a later one as the person\'s', () => {
    const running = ticket('t1', 'x', { assignments: [{ id: 'a', state: 'running', createdAt: past }] } as never)
    const ended = ticket('t2', 'y')
    const now = Date.now()
    expect(ownReply(running, { author: { username: 'OPERATOR' }, created_at: later(0) }, 'operator', now)).toBe(true)
    expect(ownReply(running, { author: { username: 'alex' }, created_at: later(0) }, 'operator', now)).toBe(false)
    expect(ownReply(ended, { author: { username: 'operator' }, created_at: later(0) }, 'operator', now)).toBe(false)
  })
  it('subscribes an ended ticket so a note resumes it, skips a ticket a person stopped, and reports a merge', async () => {
    const h = fake([ticket('t1', 'done-abc', { ended: { by: 'executor' } } as never), ticket('t2', 'stopped-def', { ended: { by: 'human' } } as never)])
    h.set([mr(7, 'PROJ-2-done-abc'), mr(8, 'PROJ-3-stopped-def')])
    await pollMergeRequests(h.ctx, gitlab, undefined)
    expect(h.bound).toEqual(['t1 gitlab:dev/example-service!7'])
    h.set([mr(7, 'PROJ-2-done-abc', 'merged', { merged_at: past })])
    await pollMergeRequests(h.ctx, gitlab, past)
    expect(h.closed).toEqual(['dev/example-service!7 merged'])
    expect(ticketBranch({ execution: { name: 'abc' } } as never, 'PROJ-1-xabc')).toBe(false)
  })
  it('tracks while a ticket is open or a ticket\'s merge request is open, and stops once neither is', async () => {
    const done = ticket('t1', 'done-abc', { ended: { by: 'executor' } } as never)
    const h = fake([done])
    expect(tracking(h.ctx)).toBe(false)
    h.set([mr(7, 'PROJ-2-done-abc')])
    await pollMergeRequests(h.ctx, gitlab, undefined)
    expect(tracking(h.ctx)).toBe(true)
    h.set([mr(7, 'PROJ-2-done-abc', 'merged', { merged_at: past })])
    await pollMergeRequests(h.ctx, gitlab, past)
    expect(tracking(h.ctx)).toBe(false)
    expect(tracking(fake([ticket('t2', 'live')]).ctx)).toBe(true)
  })

  it('compares note times as instants, whatever offset GitLab writes them with', async () => {
    const h = fake([ticket('t1', 'wait-units-abc')])
    h.set([mr(5, 'PROJ-1-wait-units-abc')])
    await pollMergeRequests(h.ctx, gitlab, undefined)
    // An hour from now, written at -05:00: as text it sorts before the UTC time the merge request was first seen.
    const at = new Date(Date.now() + 3600_000 - 5 * 3600_000).toISOString().replace('Z', '-05:00')
    h.set([mr(5, 'PROJ-1-wait-units-abc')], { 5: [{ id: 'd1', notes: [note(2, 'alex', at)] }] })
    await pollMergeRequests(h.ctx, gitlab, past)
    expect(h.received).toMatchObject([{ actor: { id: 'alex' } }])
  })
  it('passes notes written on a merge request before it was first polled, after the previous poll', async () => {
    const h = fake([ticket('t1', 'wait-units-abc')])
    h.set([])
    await pollMergeRequests(h.ctx, gitlab, undefined)
    const since = new Date(Date.now() - 60_000).toISOString()
    h.set([mr(5, 'PROJ-1-wait-units-abc')], { 5: [{ id: 'd0', notes: [note(1, 'alex', past)] }, { id: 'd1', notes: [note(2, 'alex', new Date(Date.now() - 30_000).toISOString())] }] })
    await pollMergeRequests(h.ctx, gitlab, since)
    expect(h.received.map(t => t.text)).toEqual(['Note 2'])
  })
  it('reads every page of merge requests and of a merge request\'s discussions', async () => {
    const h = fake([ticket('t1', 'wait-units-abc')])
    const others = Array.from({ length: 100 }, (_, i) => mr(100 + i, 'other-' + i))
    h.set([...others, mr(5, 'PROJ-1-wait-units-abc')])
    await pollMergeRequests(h.ctx, gitlab, undefined)
    expect(h.bound).toEqual(['t1 gitlab:dev/example-service!5'])
    const old = Array.from({ length: 100 }, (_, i) => ({ id: 'd' + i, notes: [note(1000 + i, 'alex', past)] }))
    h.set([mr(5, 'PROJ-1-wait-units-abc')], { 5: [...old, { id: 'last', notes: [note(2, 'alex', later(1000))] }] })
    await pollMergeRequests(h.ctx, gitlab, past)
    expect(h.received.map(t => t.text)).toEqual(['Note 2'])
  })
  it('stops tracking a merge request once a person stops its ticket, so polling can pause', async () => {
    const t = ticket('t1', 'done-abc', { ended: { by: 'executor' } } as never)
    const h = fake([t])
    h.set([mr(7, 'PROJ-2-done-abc')])
    await pollMergeRequests(h.ctx, gitlab, undefined)
    expect(tracking(h.ctx)).toBe(true)
    ;(t as { ended?: unknown }).ended = { by: 'human' }
    await pollMergeRequests(h.ctx, gitlab, past)
    expect(tracking(h.ctx)).toBe(false)
  })
  it('sets the tracked merge requests to the open ones a complete sweep finds', async () => {
    const h = fake([ticket('t1', 'done-abc', { ended: { by: 'executor' } } as never)])
    h.set([mr(7, 'PROJ-2-done-abc')])
    await pollMergeRequests(h.ctx, gitlab, undefined)
    expect(tracking(h.ctx)).toBe(true)
    // Closed without the poll seeing it: no longer among the open ones.
    h.set([])
    h.detail(7, { iid: 7, state: 'closed', web_url: 'x' })
    await checkMergeRequests(h.ctx, gitlab, undefined, Date.now() + HEALTH_EVERY_MS)
    expect(tracking(h.ctx)).toBe(false)
  })
  it('tracks a merge request another account opened once an open ticket follows it: its notes, its problems and its merge', async () => {
    const thread = 'gitlab:dev/example-service!9'
    const h = fake([ticket('t2', 'review-x', { follows: [{ thread, own: true }] })])
    h.subscribe(thread, 't2')
    const assigned = (state: string, extra: Record<string, unknown> = {}) => mr(9, 'feature/other', state, { author: { username: 'alex' }, updated_at: later(0), ...extra })
    // The agent's own list does not show it; it is read by its iid.
    h.set([], { 9: [{ id: 'd1', notes: [note(1, 'alex', later(-1000))] }] })
    h.detail(9, assigned('opened', { has_conflicts: true, target_branch: 'main' }))
    expect(await pollProject(h.ctx, gitlab, 'dev/example-service', past)).toBe(1)
    expect(h.reads.filter(path => path.includes('iids[]=9'))).toHaveLength(1)
    expect(await checkMergeRequests(h.ctx, gitlab, undefined, Date.now())).toBe(1)
    expect(h.received.at(-1)!.text).toContain('conflicts with main')
    h.detail(9, assigned('merged', { merged_at: later(0), updated_at: later(1000) }))
    await pollProject(h.ctx, gitlab, 'dev/example-service', past)
    expect(h.closed).toEqual(['dev/example-service!9 merged'])
    // One not updated since the last poll passes nothing, and one the ticket no longer follows is not read.
    h.reads.length = 0
    await pollProject(h.ctx, gitlab, 'dev/example-service', later(5000))
    expect(h.received).toHaveLength(2)
    h.state.clear(); (h.ctx.tickets.open()[0]!).follows = [{ thread, own: true, closed: { at: past, outcome: 'merged' } }]
    h.reads.length = 0
    await pollProject(h.ctx, gitlab, 'dev/example-service', past)
    expect(h.reads.filter(path => path.includes('iids[]'))).toEqual([])
  })
  it('hands problems of another account\'s merge request only to a ticket that follows it as its own', async () => {
    const thread = 'gitlab:dev/example-service!9'
    const h = fake([ticket('t2', 'review-x', { follows: [{ thread, own: false }] })])
    h.subscribe(thread, 't2')
    h.set([])
    h.detail(9, mr(9, 'feature/other', 'opened', { author: { username: 'alex' }, has_conflicts: true, target_branch: 'main' }))
    expect(await checkMergeRequests(h.ctx, gitlab, undefined, Date.now())).toBe(0)
    expect(h.reads.some(path => path.includes('with_merge_status_recheck'))).toBe(false)
  })
  it('matches a branch by its last segment, with or without an issue key, and prefers an open ticket', () => {
    const named = (name: string) => ({ execution: { name } }) as never
    expect(ticketBranch(named('fix-bug'), 'feat/fix-bug')).toBe(true)
    expect(ticketBranch(named('fix-bug'), 'feat/PROJ-12-fix-bug')).toBe(true)
    expect(ticketBranch(named('fix-bug'), 'proj-12-fix-bug')).toBe(true)
    expect(ticketBranch(named('fix'), 'PROJ-2-auth-fix')).toBe(false)
    expect(ticketBranch(named('a.b'), 'PROJ-2-axb')).toBe(false)
    const ended = ticket('t1', 'fix-bug', { ended: { by: 'executor' } } as never), open = ticket('t2', 'fix-bug')
    expect(ticketOf(fake([ended, open]).ctx, 'PROJ-3-fix-bug')?.id).toBe('t2')
    expect(ticketOf(fake([ended]).ctx, 'PROJ-3-fix-bug')?.id).toBe('t1')
  })

  describe('merge requests on a branch not named after the ticket', () => {
    const reported = (summary: string): Partial<Ticket> => ({ assignments: [{ id: 'a', state: 'running', createdAt: past,
      report: { state: 'progress', summary, at: past } }] } as never)
    const issue = (key: string): Partial<Ticket> => ({ channels: [{ source: 'tracker', thread: `tracker:${key}`, address: { key } }] } as never)
    const url = 'https://gitlab.example.com/dev/example-service/-/merge_requests/5'

    it('binds one the ticket\'s report names, as a Markdown link, a bare URL or a reference', async () => {
      for (const summary of [`MR opened: [example-service!5](${url})`, `MR opened: ${url}`, 'example-service!5 opened', 'dev/example-service!5 opened']) {
        const h = fake([ticket('t1', 'wait-units-abc', reported(summary))])
        h.set([mr(5, 'custom-branch')])
        await pollMergeRequests(h.ctx, gitlab, undefined)
        expect(h.bound, summary).toEqual(['t1 gitlab:dev/example-service!5'])
      }
    })
    it('does not bind one the report does not name, or names in another project or with another number', async () => {
      for (const summary of [`${url}0 opened`, 'example-service!50', 'other/example-service-ui!5', 'https://gitlab.example.com/dev/other/-/merge_requests/5', 'nothing yet']) {
        const h = fake([ticket('t1', 'wait-units-abc', reported(summary))])
        h.set([mr(5, 'custom-branch')])
        await pollMergeRequests(h.ctx, gitlab, undefined)
        expect(h.bound, summary).toEqual([])
      }
    })
    it('binds one an open merge request sweep finds, so a merge request missed before is bound after a restart', async () => {
      const h = fake([ticket('t1', 'wait-units-abc', reported(`[example-service!5](${url}) waits for review`))])
      // The poll since the restart does not list it: it was not updated since.
      h.set([mr(5, 'custom-branch')])
      await checkMergeRequests(h.ctx, gitlab, undefined, Date.now() + HEALTH_EVERY_MS)
      expect(h.bound).toEqual(['t1 gitlab:dev/example-service!5'])
    })
    it('binds one whose branch starts with the issue key of the single open ticket on that issue', async () => {
      const h = fake([ticket('t1', 'wait-units-abc', issue('PROJ-7'))])
      h.set([mr(5, 'PROJ-7-custom-name'), mr(6, 'PROJ-70-other'), mr(8, 'feat/proj-7-lower')])
      await pollMergeRequests(h.ctx, gitlab, undefined)
      expect(h.bound).toEqual(['t1 gitlab:dev/example-service!5', 't1 gitlab:dev/example-service!8'])
      const two = fake([ticket('t1', 'a-abc', issue('PROJ-7')), ticket('t2', 'b-def', issue('PROJ-7'))])
      two.set([mr(5, 'PROJ-7-custom-name')])
      await pollMergeRequests(two.ctx, gitlab, undefined)
      expect(two.bound).toEqual([])
    })
    it('keeps following one bound before once its ticket ended: reports its merge', async () => {
      const h = fake([ticket('t1', 'wait-units-abc', { ended: { by: 'executor' } } as never)])
      h.subscribe('gitlab:dev/example-service!5', 't1')
      h.set([mr(5, 'custom-branch', 'merged', { merged_at: past })])
      await pollMergeRequests(h.ctx, gitlab, undefined)
      expect(h.closed).toEqual(['dev/example-service!5 merged'])
    })
  })

  describe('approval wake', () => {
    const alice = { id: 11, username: 'alice' }, bob = { id: 12, username: 'bob' }
    const thread = 'gitlab:dev/example-service!5'
    const setup = (extra: Partial<Ticket> = {}) => {
      const h = fake([ticket('t1', 'wait-units-abc', extra)])
      h.set([mr(5, 'PROJ-1-wait-units-abc')])
      return h
    }
    it('hands the bound ticket one human Trigger for a new approval, naming the merge request, its link and the approver', async () => {
      const h = setup({ ended: { by: 'executor', reason: 'completed', at: past } } as never)
      await pollMergeRequests(h.ctx, gitlab, undefined)
      expect(h.received).toEqual([])
      h.approve(5, alice)
      await pollMergeRequests(h.ctx, gitlab, past)
      expect(h.received).toMatchObject([{ human: true, actor: { id: 'alice' }, threads: [{ source: 'gitlab', id: 'dev/example-service!5' }], meta: { kind: 'approval' } }])
      expect(h.received[0]!.text).toBe('Merge request dev/example-service!5 (https://gitlab.example.com/dev/example-service/-/merge_requests/5) was approved by @alice.')
      await pollMergeRequests(h.ctx, gitlab, past)
      await checkMergeRequests(h.ctx, gitlab, undefined, Date.now() + HEALTH_EVERY_MS)
      expect(h.received).toHaveLength(1)
    })
    it('wakes once per approver when it first sees a merge request that is already approved, and never again', async () => {
      const h = setup()
      h.approve(5, alice, bob)
      await pollMergeRequests(h.ctx, gitlab, undefined)
      await pollMergeRequests(h.ctx, gitlab, past)
      expect(h.received.map(t => t.actor.id)).toEqual(['alice', 'bob'])
    })
    it('does not wake again after a restart that keeps the store, and wakes for an approver it has not seen', async () => {
      const h = setup()
      h.approve(5, alice)
      await pollMergeRequests(h.ctx, gitlab, undefined)
      const restarted = fake([ticket('t1', 'wait-units-abc')], h.state, h.ids)
      restarted.set([mr(5, 'PROJ-1-wait-units-abc')])
      restarted.approve(5, alice)
      await pollMergeRequests(restarted.ctx, gitlab, past)
      expect(restarted.received).toEqual([])
      restarted.approve(5, alice, bob)
      await pollMergeRequests(restarted.ctx, gitlab, past)
      expect(restarted.received.map(t => t.actor.id)).toEqual(['bob'])
    })
    it('ignores the agent account\'s own approval, whatever its case', async () => {
      const h = setup()
      h.approve(5, { id: 1, username: 'Operator' })
      await pollMergeRequests(h.ctx, gitlab, undefined)
      await pollMergeRequests(h.ctx, gitlab, past)
      expect(h.received).toEqual([])
    })
    it('counts a review bot\'s approval like a person\'s', async () => {
      const h = setup()
      h.approve(5, { id: 20, username: 'review_bot', bot: true })
      await pollMergeRequests(h.ctx, gitlab, undefined)
      expect(h.received).toMatchObject([{ actor: { id: 'review_bot' }, human: true }])
    })
    it('wakes again for an approval given again after it was revoked, and not when the revoke leaves others in place', async () => {
      const h = setup()
      const at = (day: number) => `2026-01-0${day}T00:00:00.000Z`
      h.approve(5, { ...alice, approved_at: at(2) }, { ...bob, approved_at: at(2) })
      await pollMergeRequests(h.ctx, gitlab, undefined)
      h.approve(5, { ...bob, approved_at: at(2) })
      await pollMergeRequests(h.ctx, gitlab, past)
      expect(h.received).toHaveLength(2)
      h.approve(5, { ...alice, approved_at: at(3) }, { ...bob, approved_at: at(2) })
      await pollMergeRequests(h.ctx, gitlab, past)
      expect(h.received.map(t => t.actor.id)).toEqual(['alice', 'bob', 'alice'])
      expect(new Set(h.received.map(t => t.id)).size).toBe(3)
    })
    it('repeats a wake lost to a crash under the same id, even after another approver revoked, so the engine drops the second', async () => {
      const h = setup()
      h.approve(5, bob)
      await pollMergeRequests(h.ctx, gitlab, undefined)
      h.approve(5, alice, bob)
      h.crash('after')
      await expect(pollMergeRequests(h.ctx, gitlab, past)).rejects.toThrow('crashed')
      const restarted = fake([ticket('t1', 'wait-units-abc')], h.state, h.ids)
      restarted.set([mr(5, 'PROJ-1-wait-units-abc')])
      restarted.approve(5, alice)
      await pollMergeRequests(restarted.ctx, gitlab, past)
      expect(restarted.received).toEqual([])
      expect([...h.received, ...restarted.received].filter(t => t.actor.id === 'alice')).toHaveLength(1)
    })
    it('names an approval by its time: one given again between two polls wakes again, and one unchanged across a close and reopen does not', async () => {
      const h = setup()
      h.approve(5, { ...alice, approved_at: '2026-01-02T00:00:00.000Z' })
      await pollMergeRequests(h.ctx, gitlab, undefined)
      await pollMergeRequests(h.ctx, gitlab, past)
      expect(h.received).toHaveLength(1)
      h.set([mr(5, 'PROJ-1-wait-units-abc', 'closed', { closed_at: past })])
      await pollMergeRequests(h.ctx, gitlab, past)
      h.set([mr(5, 'PROJ-1-wait-units-abc')])
      await pollMergeRequests(h.ctx, gitlab, past)
      expect(h.received).toHaveLength(1)
      h.approve(5, { ...alice, approved_at: '2026-01-03T00:00:00.000Z' })
      await pollMergeRequests(h.ctx, gitlab, past)
      expect(h.received.map(t => t.actor.id)).toEqual(['alice', 'alice'])
      expect(new Set(h.received.map(t => t.id)).size).toBe(2)
    })
    it('keeps quiet about an approval GitLab gives no time for across a close and reopen, and wakes again for one given again after a poll saw it revoked', async () => {
      const h = setup()
      h.approve(5, alice)
      await pollMergeRequests(h.ctx, gitlab, undefined)
      h.set([mr(5, 'PROJ-1-wait-units-abc', 'closed', { closed_at: past })])
      await pollMergeRequests(h.ctx, gitlab, past)
      h.set([mr(5, 'PROJ-1-wait-units-abc')])
      await pollMergeRequests(h.ctx, gitlab, past)
      await pollMergeRequests(h.ctx, gitlab, past)
      expect(h.received.map(t => t.actor.id)).toEqual(['alice'])
      h.approve(5)
      await pollMergeRequests(h.ctx, gitlab, past)
      h.approve(5, alice)
      await pollMergeRequests(h.ctx, gitlab, past)
      await pollMergeRequests(h.ctx, gitlab, past)
      expect(h.received.map(t => t.actor.id)).toEqual(['alice', 'alice'])
      expect(new Set(h.received.map(t => t.id)).size).toBe(2)
    })
    it('replays a wake lost before the engine stored it, even when the approver revoked while the service was down', async () => {
      const h = setup()
      h.approve(5, alice)
      h.crash('before')
      await expect(pollMergeRequests(h.ctx, gitlab, undefined)).rejects.toThrow('crashed')
      const restarted = fake([ticket('t1', 'wait-units-abc')], h.state, h.ids)
      restarted.set([mr(5, 'PROJ-1-wait-units-abc')])
      await pollMergeRequests(restarted.ctx, gitlab, past)
      expect(restarted.received).toMatchObject([{ actor: { id: 'alice' }, text: expect.stringContaining('@alice') }])
      await pollMergeRequests(restarted.ctx, gitlab, past)
      expect(restarted.received).toHaveLength(1)
    })
    it('hands nothing to a Thread only followed for context, or whose last wakeable ticket was stopped while the approvals were read', async () => {
      const owner = ticket('t1', 'wait-units-abc', { ended: { by: 'human', reason: 'stop', at: past } } as never)
      const followed = fake([owner, ticket('t2', 'other-def')])
      followed.set([mr(5, 'PROJ-1-wait-units-abc')])
      followed.subscribe(thread, 't1', 't2')
      followed.context(thread, 't2')
      followed.approve(5, alice)
      await pollMergeRequests(followed.ctx, gitlab, undefined)
      expect(followed.received).toEqual([])
      const live = ticket('t3', 'wait-units-abc')
      const racing = fake([live])
      racing.set([mr(5, 'PROJ-1-wait-units-abc')])
      racing.approve(5, alice)
      const read = racing.ctx.commands.withSignal
      racing.ctx.commands.withSignal = () => ({ glab: async (args: string[]) => {
        const answer = await read().glab(args)
        if (args.at(-1)!.includes('/approvals')) (live as { ended?: unknown }).ended = { by: 'human', reason: 'stop', at: past }
        return answer
      } }) as never
      await pollMergeRequests(racing.ctx, gitlab, undefined)
      expect(racing.received).toEqual([])
    })
    it('hands a ticket a person stopped nothing', async () => {
      const stopped = setup({ ended: { by: 'human', reason: 'stop', at: past } } as never)
      stopped.approve(5, alice)
      await pollMergeRequests(stopped.ctx, gitlab, undefined)
      await checkMergeRequests(stopped.ctx, gitlab, undefined, Date.now() + HEALTH_EVERY_MS)
      expect(stopped.received).toEqual([])
    })
    it('still hands the approval to another ticket bound to the merge request while the one that owns its branch is stopped', async () => {
      for (const sweep of [false, true]) {
        const h = fake([ticket('t1', 'wait-units-abc', { ended: { by: 'human', reason: 'stop', at: past } } as never), ticket('t2', 'other-def')])
        h.set([mr(5, 'PROJ-1-wait-units-abc')])
        h.subscribe(thread, 't1', 't2')
        h.approve(5, alice)
        if (sweep) await checkMergeRequests(h.ctx, gitlab, undefined, Date.now() + HEALTH_EVERY_MS)
        else await pollMergeRequests(h.ctx, gitlab, undefined)
        expect(h.received.map(t => t.actor.id)).toEqual(['alice'])
        expect(tracking(h.ctx)).toBe(true)
      }
    })
    it('hands nothing for a merge request that merged after the list read it as open, whichever read shows it', async () => {
      const detailMerged = setup()
      detailMerged.detail(5, { iid: 5, state: 'merged', web_url: 'x' })
      detailMerged.approve(5, alice)
      await pollMergeRequests(detailMerged.ctx, gitlab, undefined)
      const approvalsMerged = setup()
      approvalsMerged.approvalFields(5, { state: 'merged' })
      approvalsMerged.approve(5, alice)
      await pollMergeRequests(approvalsMerged.ctx, gitlab, undefined)
      const closed = setup()
      closed.set([mr(5, 'PROJ-1-wait-units-abc', 'merged', { merged_at: past })])
      closed.approve(5, alice)
      await pollMergeRequests(closed.ctx, gitlab, undefined)
      expect([detailMerged, approvalsMerged, closed].map(h => h.received)).toEqual([[], [], []])
    })
    it('keeps an approval it saw while it could not confirm the merge request is open, and hands it over once it can, even after the approvals were reset', async () => {
      const h = setup()
      const read = h.ctx.commands.withSignal
      let fail = true
      h.ctx.commands.withSignal = () => ({ glab: async (args: string[]) => {
        if (fail && args.at(-1)!.endsWith('merge_requests/5')) throw new Error('502 Bad Gateway')
        return read().glab(args)
      } }) as never
      h.approve(5, { ...alice, approved_at: '2026-01-02T00:00:00.000Z' })
      await pollMergeRequests(h.ctx, gitlab, undefined)
      expect(h.received).toEqual([])
      expect(approvalProblems(h.ctx)).toHaveLength(1)
      // A push resets the approvals, and the detail can be read again.
      h.approve(5)
      fail = false
      await pollMergeRequests(h.ctx, gitlab, past)
      await pollMergeRequests(h.ctx, gitlab, past)
      expect(h.received.map(t => t.actor.id)).toEqual(['alice'])
      expect(approvalProblems(h.ctx)).toEqual([])
    })
    it('replays a wake kept before a crash while the approvals cannot be read, once the merge request reads open, and goes on reporting the failure', async () => {
      const h = setup()
      h.approve(5, alice)
      h.crash('before')
      await expect(pollMergeRequests(h.ctx, gitlab, undefined)).rejects.toThrow('crashed')
      for (const merged of [false, true]) {
        const restarted = fake([ticket('t1', 'wait-units-abc')], new Map(h.state), new Set(h.ids))
        restarted.set([mr(5, 'PROJ-1-wait-units-abc')])
        restarted.detail(5, { iid: 5, state: merged ? 'merged' : 'opened', web_url: 'https://gitlab.example.com/dev/example-service/-/merge_requests/5' })
        const read = restarted.ctx.commands.withSignal
        restarted.ctx.commands.withSignal = () => ({ glab: async (args: string[]) => {
          if (args.at(-1)!.includes('/approvals')) throw new Error('403 Forbidden')
          return read().glab(args)
        } }) as never
        await pollProject(restarted.ctx, gitlab, 'dev/example-service', past)
        expect(restarted.received.map(t => t.actor.id)).toEqual(merged ? [] : ['alice'])
        expect(approvalProblems(restarted.ctx)).toHaveLength(merged ? 0 : 1)
      }
    })
    it('discards an approval it kept when the merge request is then read as closed', async () => {
      const h = setup()
      const read = h.ctx.commands.withSignal
      let state = 'fail'
      h.ctx.commands.withSignal = () => ({ glab: async (args: string[]) => {
        if (args.at(-1)!.endsWith('merge_requests/5')) { if (state === 'fail') throw new Error('502'); return JSON.stringify({ iid: 5, state, web_url: 'x' }) }
        return read().glab(args)
      } }) as never
      h.approve(5, { ...alice, approved_at: '2026-01-02T00:00:00.000Z' })
      await pollMergeRequests(h.ctx, gitlab, undefined)
      state = 'merged'
      await pollMergeRequests(h.ctx, gitlab, past)
      expect(h.received).toEqual([])
      expect([...h.state.keys()].some(item => item.startsWith('gitlab-mr-approved:'))).toBe(false)
    })
    it('finds an approval the poll did not see because the merge request was not updated, at the next sweep', async () => {
      const h = setup()
      await pollMergeRequests(h.ctx, gitlab, undefined)
      h.approve(5, alice)
      await checkMergeRequests(h.ctx, gitlab, undefined, Date.now() + HEALTH_EVERY_MS)
      expect(h.received.map(t => t.actor.id)).toEqual(['alice'])
    })
    it('reports an approvals read that fails, with the merge request and the reason, keeps passing notes, and clears the report once it reads', async () => {
      const h = setup()
      await pollMergeRequests(h.ctx, gitlab, undefined)
      const read = h.ctx.commands.withSignal
      h.ctx.commands.withSignal = () => ({ glab: async (args: string[]) => { if (args.at(-1)!.includes('/approvals')) throw new Error('403 Forbidden'); return read().glab(args) } }) as never
      h.set([mr(5, 'PROJ-1-wait-units-abc')], { 5: [{ id: 'd1', notes: [note(2, 'alex', later(1000))] }] })
      await pollMergeRequests(h.ctx, gitlab, past)
      expect(h.received.map(t => t.text)).toEqual(['Note 2'])
      expect(approvalProblems(h.ctx)).toEqual(['dev/example-service!5: Error: 403 Forbidden'])
      h.ctx.commands.withSignal = read
      h.approve(5, alice)
      await pollMergeRequests(h.ctx, gitlab, past)
      expect(approvalProblems(h.ctx)).toEqual([])
      expect(h.received.map(t => t.actor.id)).toEqual(['alex', 'alice'])
    })
    it('counts consecutive failed approvals reads per merge request, so the Source reports an error only from the third, and a read that works starts the count again', async () => {
      const h = setup()
      await pollProject(h.ctx, gitlab, 'dev/example-service', past)
      const read = h.ctx.commands.withSignal
      let fail = true
      h.ctx.commands.withSignal = () => ({ glab: async (args: string[]) => {
        if (fail && args.at(-1)!.includes('/approvals')) throw new Error('403 Forbidden')
        return read().glab(args)
      } }) as never
      const poll = () => pollProject(h.ctx, gitlab, 'dev/example-service', past)
      await poll()
      await poll()
      expect([approvalProblems(h.ctx).length, approvalProblems(h.ctx, 3).length]).toEqual([1, 0])
      await poll()
      expect(approvalProblems(h.ctx, 3)).toEqual(['dev/example-service!5: Error: 403 Forbidden'])
      fail = false
      await poll()
      expect(approvalProblems(h.ctx)).toEqual([])
      fail = true
      await poll()
      expect([approvalProblems(h.ctx).length, approvalProblems(h.ctx, 3).length]).toEqual([1, 0])
    })
    it('reports an approvals answer it cannot read', async () => {
      const h = setup()
      h.approvalFields(5, {})
      const read = h.ctx.commands.withSignal
      h.ctx.commands.withSignal = () => ({ glab: async (args: string[]) => args.at(-1)!.includes('/approvals') ? '{"approved_by": 3}' : read().glab(args) }) as never
      await pollMergeRequests(h.ctx, gitlab, undefined)
      expect(approvalProblems(h.ctx)).toHaveLength(1)
      expect(approvalProblems(h.ctx)[0]).toContain('dev/example-service!5')
    })
    it('drops a wake it kept for replay when no ticket can be woken any more', async () => {
      const h = setup()
      h.approve(5, alice)
      h.crash('before')
      await expect(pollMergeRequests(h.ctx, gitlab, undefined)).rejects.toThrow('crashed')
      expect([...h.state.keys()].some(item => item.startsWith('gitlab-mr-approved:'))).toBe(true)
      const restarted = fake([ticket('t1', 'wait-units-abc', { ended: { by: 'human', reason: 'stop', at: past } } as never)], h.state, h.ids)
      restarted.set([mr(5, 'PROJ-1-wait-units-abc')])
      await pollMergeRequests(restarted.ctx, gitlab, past)
      expect(restarted.received).toEqual([])
      expect([...h.state.keys()].some(item => item.startsWith('gitlab-mr-approved:'))).toBe(false)
    })
    it('watches a merge request whose branch ticket a person stopped while another bound ticket can be woken, and stops once it is no longer open', async () => {
      const h = fake([ticket('t1', 'wait-units-abc', { ended: { by: 'human', reason: 'stop', at: past } } as never), ticket('t2', 'other-def', { ended: { by: 'executor' } } as never)])
      h.set([mr(5, 'PROJ-1-wait-units-abc')])
      h.subscribe(thread, 't1', 't2')
      await pollProject(h.ctx, gitlab, 'dev/example-service', past)
      expect(h.state.get('gitlab-mr-open')).toEqual(['dev/example-service!5'])
      expect(tracking(h.ctx)).toBe(true)
      h.set([mr(5, 'PROJ-1-wait-units-abc', 'merged', { merged_at: past })])
      await pollProject(h.ctx, gitlab, 'dev/example-service', past)
      expect(h.state.get('gitlab-mr-open')).toEqual([])
      expect(tracking(h.ctx)).toBe(false)
    })
    describe('a sweep', () => {
      const open = (h: ReturnType<typeof fake>) => h.state.get('gitlab-mr-open') as string[]
      const after = (n: number) => Date.now() + n * HEALTH_EVERY_MS
      it('keeps watching a bound merge request its list omits while it still reads open, reads its approvals, and stops once it does not', async () => {
        const h = fake([ticket('t1', 'done-abc', { ended: { by: 'executor' } } as never)])
        h.set([mr(7, 'PROJ-2-done-abc')])
        await pollMergeRequests(h.ctx, gitlab, undefined)
        h.set([])
        h.detail(7, { iid: 7, state: 'opened', web_url: 'https://gitlab.example.com/dev/example-service/-/merge_requests/7' })
        h.approve(7, alice)
        await checkMergeRequests(h.ctx, gitlab, undefined, after(1))
        expect(tracking(h.ctx)).toBe(true)
        expect(h.received.map(t => t.actor.id)).toEqual(['alice'])
        h.detail(7, { iid: 7, state: 'merged', web_url: 'x' })
        await checkMergeRequests(h.ctx, gitlab, undefined, after(2))
        expect(tracking(h.ctx)).toBe(false)
      })
      it('adds the merge requests it finds to the tracked ones, and still reads one its list may have cut off, when its list may be cut short', async () => {
        const h = fake([ticket('t1', 'done-abc', { ended: { by: 'executor' } } as never), ticket('t2', 'other-def', { ended: { by: 'executor' } } as never)])
        h.set([mr(7, 'PROJ-2-done-abc')])
        await pollMergeRequests(h.ctx, gitlab, undefined)
        // 50 full pages are all the sweep reads; the merge request it knows is beyond them.
        h.set([mr(8, 'PROJ-3-other-def'), ...Array.from({ length: 5000 }, (_, i) => mr(1000 + i, 'someone-' + i)), mr(7, 'PROJ-2-done-abc')])
        h.approve(7, alice)
        await checkMergeRequests(h.ctx, gitlab, undefined, after(1))
        expect(open(h).sort()).toEqual(['dev/example-service!7', 'dev/example-service!8'])
        expect(h.received.map(t => t.actor.id)).toEqual(['alice'])
      })
      it('stops watching what is outside its projects, gone (404) or has no ticket to wake, and keeps what it could not read for a ticket that can be woken', async () => {
        const h = fake([ticket('t1', 'done-abc', { ended: { by: 'executor' } } as never)])
        h.state.set('gitlab-mr-open', ['gone/project!1', 'dev/example-service!2', 'dev/example-service!3', 'dev/example-service!4'])
        h.subscribe('gitlab:dev/example-service!2', 't1')
        h.subscribe('gitlab:dev/example-service!3', 't1')
        const read = h.ctx.commands.withSignal
        h.ctx.commands.withSignal = () => ({ glab: async (args: string[]) => {
          const path = args.at(-1)!
          if (path.endsWith('merge_requests/2')) throw new CliError('404 Not Found', 404)
          if (path.endsWith('merge_requests/3')) throw new CliError('502 Bad Gateway', 502)
          if (path.endsWith('merge_requests/4')) throw new Error('read although no ticket can be woken')
          return read().glab(args)
        } }) as never
        h.set([])
        await checkMergeRequests(h.ctx, gitlab, undefined, after(1))
        expect(open(h)).toEqual(['dev/example-service!3'])
        // The read that failed is reported, not dropped.
        expect(approvalProblems(h.ctx)).toEqual([expect.stringContaining('dev/example-service!3: ')])
        expect(approvalProblems(h.ctx)[0]).toContain('502 Bad Gateway')
      })
      it('does not note the sweep as done when it was aborted while looking up unlisted merge requests', async () => {
        const h = fake([ticket('t1', 'done-abc', { ended: { by: 'executor' } } as never)])
        const watched = ['dev/example-service!2', 'dev/example-service!3']
        h.state.set('gitlab-mr-open', watched)
        h.subscribe('gitlab:dev/example-service!2', 't1')
        h.subscribe('gitlab:dev/example-service!3', 't1')
        const controller = new AbortController()
        const read = h.ctx.commands.withSignal
        h.ctx.commands.withSignal = () => ({ glab: async (args: string[]) => {
          if (args.at(-1)!.endsWith('merge_requests/2')) controller.abort()
          return args.at(-1)!.endsWith('merge_requests/2') || args.at(-1)!.endsWith('merge_requests/3')
            ? JSON.stringify({ iid: 2, state: 'opened', web_url: 'x' }) : read().glab(args)
        } }) as never
        h.set([])
        await checkMergeRequests(h.ctx, gitlab, controller.signal, after(1))
        expect(h.state.has('gitlab-mr-health-at')).toBe(false)
        expect(open(h)).toEqual(watched)
      })
    })
  })

  describe('merge request problems', () => {
    const detail = (extra: Record<string, unknown> = {}) => ({ iid: 5, state: 'opened', web_url: 'https://gitlab.example.com/dev/example-service/-/merge_requests/5',
      draft: false, target_branch: 'main', sha: 'aaa', has_conflicts: false, blocking_discussions_resolved: true, head_pipeline: { status: 'success' }, ...extra })
    it('names conflicts, unresolved threads and a failed pipeline, and nothing for a draft or a closed one', () => {
      expect(mergeRequestProblems(detail())).toEqual([])
      expect(mergeRequestProblems(detail({ has_conflicts: true, blocking_discussions_resolved: false, head_pipeline: { status: 'failed' } })))
        .toEqual(['it conflicts with main', 'it has unresolved threads', 'its pipeline failed'])
      expect(mergeRequestProblems(detail({ has_conflicts: true, draft: true }))).toEqual([])
      expect(mergeRequestProblems(detail({ has_conflicts: true, state: 'merged' }))).toEqual([])
    })
    it('hands a new problem state to the ticket once, as a human Trigger, and again only when it changes', async () => {
      const h = fake([ticket('t1', 'wait-units-abc', { ended: { by: 'executor', reason: 'completed', at: past } } as never)])
      h.set([mr(5, 'PROJ-1-wait-units-abc')])
      await pollMergeRequests(h.ctx, gitlab, undefined)
      expect(h.received).toEqual([])
      h.detail(5, detail({ has_conflicts: true }))
      const t0 = Date.now() + HEALTH_EVERY_MS
      expect(await checkMergeRequests(h.ctx, gitlab, undefined, t0)).toBe(1)
      expect(h.received).toMatchObject([{ human: true, actor: { id: 'mr-watch' }, meta: { kind: 'health', problems: ['it conflicts with main'] } }])
      expect(h.received[0]!.text).toContain('Merge only under your merge criteria; never approve.')
      expect(h.received[0]!.text).not.toContain('Never merge')
      expect(await checkMergeRequests(h.ctx, gitlab, undefined, t0 + 1)).toBe(0)
      expect(await checkMergeRequests(h.ctx, gitlab, undefined, t0 + HEALTH_EVERY_MS)).toBe(0)
      h.detail(5, detail({ has_conflicts: true, sha: 'bbb' }))
      expect(await checkMergeRequests(h.ctx, gitlab, undefined, t0 + 2 * HEALTH_EVERY_MS)).toBe(1)
      h.detail(5, detail())
      expect(await checkMergeRequests(h.ctx, gitlab, undefined, t0 + 3 * HEALTH_EVERY_MS)).toBe(0)
      h.detail(5, detail({ has_conflicts: true, sha: 'bbb' }))
      expect(await checkMergeRequests(h.ctx, gitlab, undefined, t0 + 4 * HEALTH_EVERY_MS)).toBe(1)
    })
    it('leaves alone a merge request whose ticket a person stopped', async () => {
      const t = ticket('t1', 'wait-units-abc')
      const h = fake([t])
      h.set([mr(5, 'PROJ-1-wait-units-abc')])
      await pollMergeRequests(h.ctx, gitlab, undefined)
      ;(t as { ended?: unknown }).ended = { by: 'human', reason: 'stop', at: past }
      h.detail(5, detail({ has_conflicts: true }))
      expect(await checkMergeRequests(h.ctx, gitlab, undefined, Date.now() + HEALTH_EVERY_MS)).toBe(0)
      expect(h.received).toEqual([])
    })
  })
})
