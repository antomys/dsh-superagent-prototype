import { describe, expect, it } from 'vitest'
import { pollJira, issueTrigger } from '../src/sources/jira.ts'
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
})
