import { describe, expect, it } from 'vitest'
import { atlassianCaller, pollJira, issueTrigger, pollComments, setStartDates } from '../src/sources/jira.ts'
import type { SourceContext } from '../src/sources/host.ts'

const config = { site: 'acme.atlassian.net', cloudId: '', jql: 'assignee = currentUser()', pollSeconds: 60, failuresBeforeError: 3, startDateField: '', startDateTimeZone: 'UTC' }
const issue = (key: string) => ({ id: key, key, fields: { summary: 'Do ' + key, description: 'Details', updated: '2026-01-01T00:00:00.000+0000',
  assignee: { accountId: 'acc-1', displayName: 'Operator', accountType: 'atlassian' }, status: { name: 'In Progress' }, project: { key: 'PROJ' } } })
function fake() {
  const state = new Map<string, unknown>()
  const received: { id: string; text: string }[] = []
  const ctx = { state: { get: (k: string) => state.get(k), set: (k: string, v: unknown) => { if (v === undefined) state.delete(k); else state.set(k, v) }, keys: () => [] },
    receive: async (trigger: { id: string; text: string }) => { received.push(trigger); return {} }, threads: { describe: () => {} } } as unknown as SourceContext
  return { ctx, received }
}
const search = (keys: string[]) => async () => JSON.stringify({ issues: keys.map(issue), isLast: true })

describe('Jira Source', () => {
  it('takes the first poll as a baseline, then starts work for each issue that comes to match, again after it left', async () => {
    const { ctx, received } = fake()
    expect(await pollJira(ctx, search(['PROJ-1']), config)).toMatch(/baseline of 1/)
    expect(received).toHaveLength(0)
    await pollJira(ctx, search(['PROJ-1', 'PROJ-2']), config)
    expect(received.map(t => t.text.split(':')[0])).toEqual(['PROJ-2'])
    await pollJira(ctx, search(['PROJ-1']), config)
    await pollJira(ctx, search(['PROJ-1', 'PROJ-2']), config)
    expect(received).toHaveLength(2)
    expect(received[0]!.id).not.toBe(received[1]!.id)
  })
  it('makes the assignee an addressing human actor and links the issue', () => {
    const trigger = issueTrigger(issue('PROJ-7') as never, 1, config)
    expect(trigger).toMatchObject({ source: 'jira', threads: [{ source: 'jira', id: 'PROJ-7' }], actor: { source: 'jira', id: 'acc-1' },
      human: true, addressed: 'direct', url: 'https://acme.atlassian.net/browse/PROJ-7', channel: { address: { key: 'PROJ-7' } } })
  })
  it('passes comments made after a followed issue was tracked, once each, skipping its own and marking bots\' as not human', async () => {
    const received: { id: string; human: boolean; text: string; meta: Record<string, unknown> }[] = []
    const stored = new Set<string>()
    const ctx = { state: { get: (k: string) => k === 'jira-sent:m1' ? '102' : undefined, set: () => {}, keys: () => ['jira-sent:m1'] },
      receive: async (trigger: { id: string; human: boolean; text: string; meta: Record<string, unknown> }) => {
        if (stored.has(trigger.id)) return 'duplicate'
        stored.add(trigger.id); received.push(trigger); return 'stored'
      },
      threads: { subscribed: () => [{ ref: { source: 'jira', id: 'PROJ-7' }, createdAt: '2026-01-02T00:00:00.000Z', subscriptions: ['t1'] },
        { ref: { source: 'jira', id: 'PROJ-8' }, createdAt: '2026-01-02T00:00:00.000Z', subscriptions: [] }] } } as unknown as SourceContext
    const person = { accountId: 'acc-1', displayName: 'Operator', accountType: 'atlassian' }
    const comments = [
      { id: '101', author: person, body: 'Before tracking', created: '2026-01-01T12:00:00.000+0000' },
      { id: '102', author: person, body: 'Posted by this Source', created: '2026-01-03T12:00:00.000+0000' },
      { id: '103', author: { accountId: 'bot', accountType: 'app' }, body: 'Automation', created: '2026-01-03T13:00:00.000+0000' },
      { id: '104', author: person, body: 'Approved', created: '2026-01-03T14:00:00.000-0500' },
      { id: '105', author: { accountId: 'gitlab', accountType: 'atlassian' }, created: '2026-01-03T20:00:00.000+0000',
        body: '[Operator](https://gitlab.example/operator) mentioned this issue in [merge request !9](https://gitlab.example/mr/9) of [Example](https://gitlab.example/example)' },
    ]
    const jqls: string[] = []
    const call = async (_tool: string, args: Record<string, unknown>) => {
      jqls.push(String(args.jql))
      return JSON.stringify({ issues: [{ ...issue('PROJ-7'), fields: { ...issue('PROJ-7').fields, comment: { comments } } }], isLast: true })
    }
    expect(await pollComments(ctx, call, config)).toBe(3)
    expect(jqls).toEqual(['key in (PROJ-7)'])
    expect(received.map(t => [t.text, t.human])).toEqual([['Automation', false], ['Approved', true], [expect.stringContaining('mentioned this issue'), false]])
    expect(received[1]!.meta).toMatchObject({ key: 'PROJ-7', kind: 'comment', commentId: '104' })
    expect(await pollComments(ctx, call, config)).toBe(0)
  })
  it('changes nothing when a poll is stopped between pages, so the issues it did not read do not start work again', async () => {
    const { ctx, received } = fake()
    await pollJira(ctx, search(['PROJ-1', 'PROJ-2']), config)
    const controller = new AbortController()
    const paged = async (_tool: string, args: Record<string, unknown>) => {
      if (args.nextPageToken) throw new Error('the second page is not read once stopped')
      controller.abort()
      return JSON.stringify({ issues: [issue('PROJ-1')], isLast: false, nextPageToken: 'p2' })
    }
    expect(await pollJira(ctx, paged, config, controller.signal)).toBe('stopped')
    await pollJira(ctx, search(['PROJ-1', 'PROJ-2']), config)
    expect(received).toHaveLength(0)
  })
  it('keeps issues past the read cap as matching rather than as having left', async () => {
    const { ctx, received } = fake()
    const many = Array.from({ length: 1001 }, (_, i) => 'PROJ-' + (i + 1))
    await pollJira(ctx, search(many), config)
    // A capped poll: ten pages of 100, then more remain.
    const capped = async (_tool: string, args: Record<string, unknown>) => {
      const page = Number(args.nextPageToken ?? 0)
      return JSON.stringify({ issues: many.slice(page * 100, page * 100 + 100).map(issue), isLast: false, nextPageToken: String(page + 1) })
    }
    await pollJira(ctx, capped, config)
    await pollJira(ctx, search(many), config)
    expect(received).toHaveLength(0)
  })
  it('throws what an Atlassian tool reports instead of a JSON error', async () => {
    const tool = (value: unknown) => atlassianCaller({ get: () => ({ execute: async () => value }) })
    await expect(tool({ content: [{ type: 'text', text: 'Unauthorized' }], isError: true })('searchJiraIssuesUsingJql', {})).rejects.toThrow('searchJiraIssuesUsingJql failed: Unauthorized')
    const { ctx } = fake()
    await expect(pollJira(ctx, async () => 'Rate limit exceeded', config)).rejects.toThrow('Rate limit exceeded')
  })
  it('reads a refused batch of issues key by key, skipping a key Jira refuses, and throws when Jira refuses every key', async () => {
    const received: { meta: Record<string, unknown> }[] = []
    const ctx = { state: { get: () => undefined, keys: () => [] },
      receive: async (trigger: { meta: Record<string, unknown> }) => { received.push(trigger); return 'stored' },
      threads: { subscribed: () => ['PROJ-7', 'PROJ-9'].map(id => ({ ref: { source: 'jira', id }, createdAt: '2026-01-02T00:00:00.000Z', subscriptions: ['t1'] })) } } as unknown as SourceContext
    const comments = [{ id: '201', author: { accountId: 'acc-1', accountType: 'atlassian' }, body: 'Ping', created: '2026-01-03T12:00:00.000+0000' }]
    const jqls: string[] = []
    const call = async (_tool: string, args: Record<string, unknown>) => {
      const jql = String(args.jql)
      jqls.push(jql)
      if (jql.includes('PROJ-9')) throw new Error("An issue with key 'PROJ-9' does not exist")
      return JSON.stringify({ issues: [{ ...issue('PROJ-7'), fields: { ...issue('PROJ-7').fields, comment: { comments } } }], isLast: true })
    }
    expect(await pollComments(ctx, call, config)).toBe(1)
    expect(jqls).toEqual(['key in (PROJ-7,PROJ-9)', 'key in (PROJ-7)', 'key in (PROJ-9)'])
    expect(received[0]!.meta).toMatchObject({ key: 'PROJ-7', commentId: '201' })
    await expect(pollComments(ctx, async () => { throw new Error('Jira is down') }, config)).rejects.toThrow('Jira is down')
  })
  it('asks nothing when no ticket follows an issue', async () => {
    const ctx = { state: { keys: () => [] }, threads: { subscribed: () => [] } } as unknown as SourceContext
    expect(await pollComments(ctx, async () => { throw new Error('no call expected') }, config)).toBe(0)
  })

  describe('start date', () => {
    const on = { ...config, startDateField: 'customfield_10001', startDateTimeZone: 'America/Toronto' }
    const trig = (id: string, kind = 'issue') => ({ id, source: 'jira', meta: { key: 'PROJ-1', kind } }) as never
    function world(tickets: unknown[], triggers: Record<string, unknown>) {
      const state = new Map<string, unknown>()
      const ctx = { state: { get: (k: string) => state.get(k), set: (k: string, v: unknown) => { if (v === undefined) state.delete(k); else state.set(k, v) }, keys: () => [] },
        tickets: { list: () => tickets }, triggers: { get: (id: string) => triggers[id] } } as unknown as SourceContext
      return ctx
    }
    const ticket = (id: string, origin: string, inputs: unknown[] = []) => ({ id, origin: { triggerId: origin, triggerIds: [origin] }, inputs }) as never
    const jira = (value: unknown, calls: [string, Record<string, unknown>][], fail = false) => async (tool: string, args: Record<string, unknown>) => {
      calls.push([tool, args])
      if (fail && tool === 'editJiraIssue') throw new Error('Jira is down')
      return tool === 'getJiraIssue' ? JSON.stringify({ id: '1', key: 'PROJ-1', fields: { [on.startDateField]: value } }) : '{}'
    }
    const baseline = async (ctx: SourceContext) => { await setStartDates(ctx, async () => '{}', on); }

    it('sets today in the configured zone when empty, even where UTC is already tomorrow', async () => {
      const ctx = world([], {}); await baseline(ctx)
      const tickets = [ticket('t1', 'a')]; const ctx2 = Object.assign(ctx, { tickets: { list: () => tickets }, triggers: { get: () => trig('a') } })
      const calls: [string, Record<string, unknown>][] = []
      expect(await setStartDates(ctx2, jira(null, calls), on, new Date('2026-03-10T02:30:00Z'))).toEqual([])
      expect(calls.map(c => c[0])).toEqual(['getJiraIssue', 'editJiraIssue'])
      expect(calls[1]![1]).toMatchObject({ issueIdOrKey: 'PROJ-1', fields: { customfield_10001: '2026-03-09' } })
      const utc: [string, Record<string, unknown>][] = []
      const other = world([ticket('t2', 'a')], { a: trig('a') }); await baseline(other)
      ;(other.tickets as { list: () => unknown }).list = () => [ticket('t2', 'a'), ticket('t3', 'b')]
      ;(other.triggers as { get: (id: string) => unknown }).get = (id: string) => trig(id)
      await setStartDates(other, jira(null, utc), { ...on, startDateTimeZone: 'UTC' }, new Date('2026-03-10T02:30:00Z'))
      expect(utc[1]![1]).toMatchObject({ fields: { customfield_10001: '2026-03-10' } })
    })
    it('leaves an existing date, resumes by a status change, and does nothing again on later polls', async () => {
      const ctx = world([], {}); await baseline(ctx)
      const calls: [string, Record<string, unknown>][] = []
      const tickets = [ticket('t1', 'a', [{ id: 'i1', kind: 'resumed', triggerId: 'c' }, { id: 'i2', kind: 'resumed', triggerId: 'd' }])]
      const triggers: Record<string, unknown> = { a: trig('a'), c: trig('c', 'comment'), d: trig('d') }
      Object.assign(ctx, { tickets: { list: () => tickets }, triggers: { get: (id: string) => triggers[id] } })
      await setStartDates(ctx, jira('2026-01-05', calls), on)
      expect(calls.map(c => c[0])).toEqual(['getJiraIssue', 'getJiraIssue'])
      await setStartDates(ctx, jira(null, calls), on)
      expect(calls).toHaveLength(2)
    })
    it('does nothing when not configured, and ignores tickets that existed before it was configured', async () => {
      const calls: [string, Record<string, unknown>][] = []
      const old = world([ticket('t1', 'a')], { a: trig('a') })
      await setStartDates(old, jira(null, calls), config)
      await setStartDates(old, jira(null, calls), on)
      expect(calls).toHaveLength(0)
    })
    it('reports a failure without throwing and does not retry it', async () => {
      const ctx = world([], {}); await baseline(ctx)
      const calls: [string, Record<string, unknown>][] = []
      Object.assign(ctx, { tickets: { list: () => [ticket('t1', 'a')] }, triggers: { get: () => trig('a') } })
      const failures = await setStartDates(ctx, jira(null, calls, true), on)
      expect(failures).toEqual([expect.stringContaining('PROJ-1')])
      await setStartDates(ctx, jira(null, calls, true), on)
      expect(calls).toHaveLength(2)
    })
  })
})
