import { describe, expect, it } from 'vitest'
import { pollJira, issueTrigger, pollComments } from '../src/sources/jira.ts'
import type { SourceContext } from '../src/sources/host.ts'

const config = { site: 'acme.atlassian.net', cloudId: '', jql: 'assignee = currentUser()', pollSeconds: 60, failuresBeforeError: 3 }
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
  it('asks nothing when no ticket follows an issue', async () => {
    const ctx = { state: { keys: () => [] }, threads: { subscribed: () => [] } } as unknown as SourceContext
    expect(await pollComments(ctx, async () => { throw new Error('no call expected') }, config)).toBe(0)
  })
})
