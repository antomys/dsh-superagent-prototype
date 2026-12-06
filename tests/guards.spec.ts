import { describe, expect, it } from 'vitest'
import { foreignIssue, scheduleModel, scheduleDefaultModel, ticketIssues } from '../src/app/guards.ts'

const ticket = { channels: [{ source: 'jira', thread: 'jira:ABC-1', address: { key: 'ABC-1' } }, { source: 'gitlab', thread: 'gitlab:x', address: { key: 'x' } }],
  follows: [{ thread: 'jira:ABC-2', own: false }] }
const comment = (issueIdOrKey: unknown) => ({ name: 'mcp__atlassian__addCommentToJiraIssue', arguments: { issueIdOrKey, commentBody: 'hi' } })

describe('foreignIssue', () => {
  it('collects the ticket\'s own issues from channels and follows', () => {
    expect([...ticketIssues(ticket)].sort()).toEqual(['ABC-1', 'ABC-2'])
  })
  it('lets a worker comment on and move its own issue, in any letter case', () => {
    expect(foreignIssue(ticket, comment('ABC-1'))).toBeUndefined()
    expect(foreignIssue(ticket, comment('abc-2'))).toBeUndefined()
    expect(foreignIssue(ticket, { name: 'mcp__atlassian__transitionJiraIssue', arguments: { issueIdOrKey: 'ABC-1' } })).toBeUndefined()
  })
  it('lets a worker comment on and move another issue of its own project, in any letter case', () => {
    expect(foreignIssue(ticket, comment('ABC-99'))).toBeUndefined()
    expect(foreignIssue(ticket, comment('abc-7'))).toBeUndefined()
    expect(foreignIssue(ticket, { name: 'mcp__atlassian__transitionJiraIssue', arguments: { issueIdOrKey: 'ABC-99' } })).toBeUndefined()
  })
  it('rejects a comment or a move on an issue of another project', () => {
    expect(foreignIssue(ticket, comment('XYZ-9'))).toMatch(/refused: XYZ-9 is not in this ticket's project; a worker may act on issues in project ABC only/)
    expect(foreignIssue(ticket, { name: 'mcp__atlassian__transitionJiraIssue', arguments: { issueIdOrKey: 'XYZ-9' } })).toMatch(/refused/)
    expect(foreignIssue(ticket, comment('ABCD-1'))).toMatch(/refused/)
  })
  it('rejects an issue named by id, a missing issue, and any issue for a ticket not from Jira', () => {
    expect(foreignIssue(ticket, comment('10001'))).toMatch(/by its key/)
    expect(foreignIssue(ticket, { name: 'mcp__atlassian__addCommentToJiraIssue', arguments: {} })).toMatch(/by its key/)
    expect(foreignIssue({ channels: [], follows: [] }, comment('ABC-1'))).toMatch(/did not start on Jira/)
  })
  it('ignores every other tool', () => {
    expect(foreignIssue(ticket, { name: 'mcp__atlassian__getJiraIssue', arguments: { issueIdOrKey: 'XYZ-9' } })).toBeUndefined()
    expect(foreignIssue(ticket, { name: 'bash', arguments: {} })).toBeUndefined()
  })
})

describe('scheduleModel', () => {
  const defaults = { provider: 'p', model: 'cheap' }
  const create = (args: Record<string, unknown>) => ({ name: 'schedule_create', arguments: args })
  it('asks for a model when a schedule names none, and says which', () => {
    expect(scheduleModel(create({ target: 'new' }), defaults, true)).toContain('{"provider":"p","model":"cheap"}')
  })
  it('lets through a call with a model, a this_session target, another tool, no default, or no model parameter', () => {
    expect(scheduleModel(create({ target: 'new', model: { provider: 'a', model: 'b' } }), defaults, true)).toBeUndefined()
    expect(scheduleModel(create({ target: 'this_session' }), defaults, true)).toBeUndefined()
    expect(scheduleModel({ name: 'schedule_edit', arguments: {} }, defaults, true)).toBeUndefined()
    expect(scheduleModel(create({ target: 'new' }), undefined, true)).toBeUndefined()
    expect(scheduleModel(create({ target: 'new' }), defaults, false)).toBeUndefined()
  })
  it('reads the default from the file, and ignores a missing or invalid one', async () => {
    const { mkdtempSync, writeFileSync } = await import('node:fs'), { join } = await import('node:path'), { tmpdir } = await import('node:os')
    const dir = mkdtempSync(join(tmpdir(), 'sched-')), file = join(dir, 's.json')
    expect(scheduleDefaultModel(file)).toBeUndefined()
    writeFileSync(file, JSON.stringify({ defaultModel: { provider: 'p', model: 'm' } }))
    expect(scheduleDefaultModel(file)).toEqual({ provider: 'p', model: 'm' })
    writeFileSync(file, '{ nope')
    expect(scheduleDefaultModel(file)).toBeUndefined()
  })
})
