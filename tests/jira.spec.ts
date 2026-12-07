import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Store } from '../src/app/store.ts'
import { KV } from '../src/kv.ts'
import { jiraKind, atlassianCaller, pollJira, issueTrigger, pollComments } from '../src/sources/jira.ts'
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

let directory: string | undefined
afterEach(() => { if (directory) rmSync(directory, { recursive: true, force: true }); directory = undefined })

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
  it('does not read a comment a worker posted, on its own issue or another, as the person\'s message, across a restart, while the person\'s own still is', async () => {
    directory = mkdtempSync(join(tmpdir(), 'jira-self-'))
    const path = join(directory, 'state.sqlite')
    const person = { accountId: 'acc-1', displayName: 'Operator', accountType: 'atlassian' }
    const at = '2026-01-03T12:00:00.000+0000'
    const comments: Record<string, { id: string; author: typeof person; body: string; created: string }[]> = {
      'PROJ-7': [{ id: '601', author: person, body: 'Worker note on its own issue', created: at }, { id: '603', author: person, body: 'Please also handle X', created: at }],
      'PROJ-8': [{ id: '602', author: person, body: 'Test-check verdict from another ticket\'s worker', created: at }],
    }
    const call = async (_tool: string, args: Record<string, unknown>) => JSON.stringify({ isLast: true, issues: Object.keys(comments).filter(key => String(args.jql).includes(key))
      .map(key => ({ ...issue(key), fields: { ...issue(key).fields, comment: { comments: comments[key] } } })) })
    const poll = async (store: Store, during?: () => void) => {
      const received: { id: string; human: boolean; text: string }[] = []
      const ctx = { state: { get: (k: string) => store.get(k), set: () => {}, keys: (family: { prefix: string }) => store.keys(family.prefix) },
        receive: async (trigger: { id: string; human: boolean; text: string }) => { received.push(trigger); return 'stored' },
        threads: { subscribed: () => ['PROJ-7', 'PROJ-8'].map(id => ({ ref: { source: 'jira', id }, createdAt: '2026-01-02T00:00:00.000Z', subscriptions: ['t1'] })) } } as unknown as SourceContext
      await pollComments(ctx, async (tool, args) => { const text = await call(tool, args); during?.(); return text }, config)
      return received
    }
    let store = new Store(path)
    // The worker's comment ids are recorded (see `tests/runtime.spec.ts`), then the process restarts before the Source polls.
    for (const id of ['601', '602']) store.set(KV.jira.worker(config.site, id), true)
    store.close()
    store = new Store(path)
    expect((await poll(store)).map(trigger => [trigger.text, trigger.human])).toEqual([['Please also handle X', true]])
    store.close()
    // A worker posts and the call returns while a poll is waiting for Jira's answer.
    store = new Store(path)
    comments['PROJ-7']!.push({ id: '604', author: person, body: 'Worker note posted during a poll', created: at })
    expect((await poll(store, () => { store.set(KV.jira.worker(config.site, '604'), true) })).map(trigger => trigger.text)).toEqual(['Please also handle X'])
    // A marker for another Jira site does not hide a comment with the same id here.
    comments['PROJ-7']!.push({ id: '605', author: person, body: 'Person on this site', created: at })
    store.set(KV.jira.worker('other.atlassian.net', '605'), true)
    expect((await poll(store)).map(trigger => trigger.text)).toEqual(['Please also handle X', 'Person on this site'])
    store.close()
  })

  describe('start date', () => {
    const on = { ...config, startDateField: 'customfield_10001', startDateTimeZone: 'America/Toronto' }
    type Calls = [string, Record<string, unknown>][]
    const entering = (updated: string, status = 'In Progress') => ({ ...issue('PROJ-2'), fields: { ...issue('PROJ-2').fields, updated, status: { name: status } } })
    /** A Jira whose search shows `issues` and whose getJiraIssue answers `fields`. */
    const jira = (calls: Calls, fields: Record<string, unknown>, issues: unknown[] = []) => async (tool: string, args: Record<string, unknown>) => {
      calls.push([tool, args])
      if (tool === 'searchJiraIssuesUsingJql') return JSON.stringify({ issues, isLast: true })
      return tool === 'getJiraIssue' ? JSON.stringify({ id: '1', key: 'PROJ-2', fields }) : '{}'
    }
    const writes = (calls: Calls) => calls.filter(c => c[0] === 'editJiraIssue').map(c => c[1])
    async function enter(configured: typeof on, fields: Record<string, unknown>, updated = '2026-03-10T03:59:00Z', status = 'In Progress') {
      const w = fake(); const calls: Calls = []; const failures: string[] = []
      await pollJira(w.ctx, jira(calls, fields), configured)
      await pollJira(w.ctx, jira(calls, fields, [entering(updated, status)]), configured, undefined, line => failures.push(line))
      return { ...w, calls, failures }
    }

    it('sets the day the issue entered In Progress in the configured zone when the field is empty', async () => {
      const { calls } = await enter(on, { customfield_10001: null })
      expect(writes(calls)).toEqual([expect.objectContaining({ issueIdOrKey: 'PROJ-2', fields: { customfield_10001: '2026-03-09' } })])
      expect(calls.find(c => c[0] === 'getJiraIssue')![1]).toMatchObject({ fields: ['customfield_10001'] })
      expect(writes((await enter({ ...on, startDateTimeZone: 'UTC' }, { customfield_10001: null })).calls)[0]).toMatchObject({ fields: { customfield_10001: '2026-03-10' } })
    })
    it('keeps an existing date, writes nothing for another status, and reports an answer without the field', async () => {
      expect(writes((await enter(on, { customfield_10001: '2026-01-05' })).calls)).toEqual([])
      expect(writes((await enter(on, { customfield_10001: null }, undefined, 'To Do')).calls)).toEqual([])
      const missing = await enter(on, {})
      expect(writes(missing.calls)).toEqual([])
      expect(missing.failures).toEqual([expect.stringMatching(/start date of PROJ-2 not set/)])
    })
    it('does nothing unless configured', async () => {
      const { calls, received } = await enter(config, { customfield_10001: null })
      expect(received).toHaveLength(1)
      expect(calls.map(c => c[0])).not.toContain('getJiraIssue')
    })
    it('retries after a restart only when the attempt was not made, and never repeats', async () => {
      const w = fake(); const calls: Calls = []
      await pollJira(w.ctx, jira(calls, {}), on)
      // A restart between the Trigger and the write: the Engine already has the Trigger, and no marker was written.
      const stored = { ...w.ctx, receive: async () => 'duplicate' } as unknown as typeof w.ctx
      const found = jira(calls, { customfield_10001: null }, [entering('2026-03-10T15:00:00Z')])
      await pollJira(stored, found, on)
      expect(writes(calls)).toHaveLength(1)
      // Another restart, this time after the write: the matching record is lost again, the marker is not.
      ;(w.ctx.state as { set(k: string, v: unknown): void }).set('jira-matching', {})
      await pollJira(stored, found, on)
      expect(writes(calls)).toHaveLength(1)
    })
    it('logs a failed write, does not block the Trigger and does not retry it', async () => {
      const w = fake(); const calls: Calls = []
      const failing = (issues: unknown[]) => async (tool: string, args: Record<string, unknown>) => {
        if (tool === 'editJiraIssue') { calls.push([tool, args]); throw new Error('Jira is down') }
        return jira(calls, { customfield_10001: null }, issues)(tool, args)
      }
      await pollJira(w.ctx, failing([]), on)
      const failures: string[] = []
      await pollJira(w.ctx, failing([entering('2026-03-10T15:00:00Z')]), on, undefined, line => failures.push(line))
      expect(failures).toEqual([expect.stringMatching(/start date of PROJ-2 not set: .*Jira is down/)])
      expect(w.received).toHaveLength(1)
      await pollJira(w.ctx, failing([]), on)
      await pollJira(w.ctx, failing([entering('2026-03-10T15:00:00Z')]), on)
      expect(writes(calls)).toHaveLength(2)
    })
    it('reports a failure when it happens, so a later error in the same poll does not lose it', async () => {
      const w = fake(); const calls: Calls = []; const failures: string[] = []
      await pollJira(w.ctx, jira(calls, {}), on)
      const found = [entering('2026-03-10T15:00:00Z'), { ...entering('2026-03-10T15:00:00Z'), id: 'PROJ-3', key: 'PROJ-3' }]
      const broken = async (tool: string, args: Record<string, unknown>) => {
        if (tool === 'editJiraIssue') throw new Error('Jira is down')
        return jira(calls, { customfield_10001: null }, found)(tool, args)
      }
      const ctx = { ...w.ctx, receive: async (t: { meta: { key: string } }) => { if (t.meta.key === 'PROJ-3') throw new Error('store is full'); return {} } } as unknown as typeof w.ctx
      await expect(pollJira(ctx, broken, on, undefined, line => failures.push(line))).rejects.toThrow('store is full')
      expect(failures).toEqual([expect.stringMatching(/start date of PROJ-2 not set/)])
    })
    it('accepts only a custom field id, or nothing, as the start date field', () => {
      const { schema } = jiraKind(atlassianCaller({ get: () => undefined }), () => undefined)
      expect(schema.safeParse({ startDateField: 'customfield_10001' }).success).toBe(true)
      expect(schema.safeParse({ startDateField: 'startdate' }).success).toBe(false)
      expect(schema.safeParse({ startDateTimeZone: 'Not/AZone' }).success).toBe(false)
    })
  })
})
