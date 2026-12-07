import { describe, expect, it } from 'vitest'
import { foreignIssue, postedComment, scheduleModel, scheduleDefaultModel, ticketIssues } from '../src/app/guards.ts'

const ticket = { channels: [{ source: 'jira', thread: 'jira:ABC-1', address: { key: 'ABC-1' } }, { source: 'gitlab', thread: 'gitlab:x', address: { key: 'x' } }],
  follows: [{ thread: 'jira:DEF-2', own: false }] }
const SITE = 'site-a.example.net'
const comment = (issueIdOrKey: unknown, cloudId: unknown = SITE) => ({ name: 'mcp__atlassian__addCommentToJiraIssue', arguments: { cloudId, issueIdOrKey, commentBody: 'hi' } })
const move = (issueIdOrKey: unknown, cloudId: unknown = SITE) => ({ name: 'mcp__atlassian__transitionJiraIssue', arguments: { cloudId, issueIdOrKey } })
const UUID = '0b6f2c1e-1111-4222-8333-444455556666'
const check = (call: { name: string; arguments: unknown }, site = SITE) => foreignIssue(ticket, call, site)

describe('foreignIssue', () => {
  it('collects the ticket\'s own issues from channels and follows', () => {
    expect([...ticketIssues(ticket)].sort()).toEqual(['ABC-1', 'DEF-2'])
  })
  it('lets a worker comment on and move its own issue, in any letter case', () => {
    expect(check(comment('ABC-1'))).toBeUndefined()
    expect(check(comment('def-2'))).toBeUndefined()
    expect(check(move('ABC-1'))).toBeUndefined()
  })
  it('lets a worker comment on and move another issue of a project of its own or followed issues, in any letter case', () => {
    expect(check(comment('ABC-99'))).toBeUndefined()
    expect(check(comment('abc-7'))).toBeUndefined()
    expect(check(comment(' DEF-50 '))).toBeUndefined()
    expect(check(move('ABC-99'))).toBeUndefined()
    expect(check(move('DEF-50'))).toBeUndefined()
  })
  it('rejects a comment or a move on an issue of another project', () => {
    expect(check(comment('XYZ-9'))).toMatch(/refused: XYZ-9 is not in this ticket's project; a worker may act on issues in project ABC, DEF only/)
    expect(check(move('XYZ-9'))).toMatch(/refused/)
    expect(check(comment('ABCD-1'))).toMatch(/refused/)
  })
  it('rejects the same project key on another Jira site, or a call that names no site', () => {
    expect(check(comment('ABC-1', 'site-b.example.net'))).toMatch(/refused.*site/)
    expect(check(move('ABC-99', 'site-b.example.net'))).toMatch(/refused.*site/)
    expect(check({ name: 'mcp__atlassian__addCommentToJiraIssue', arguments: { issueIdOrKey: 'ABC-1' } })).toMatch(/refused.*site/)
    expect(check(comment('ABC-1', 'SITE-A.example.net'))).toBeUndefined()
    expect(foreignIssue(ticket, comment('ABC-1', ''), '')).toMatch(/refused.*site/)
  })
  it('trusts the one site the Source reads with, normalized, and no other identifier of it', () => {
    expect(check(comment('ABC-1', UUID), UUID)).toBeUndefined()
    expect(check(comment('ABC-1', 'https://Site-A.example.net/'), SITE)).toBeUndefined()
    expect(check(comment('ABC-1', SITE), 'HTTPS://site-a.example.net/')).toBeUndefined()
    expect(check(comment('ABC-1', SITE), UUID)).toMatch(/refused.*site/)
    expect(check(comment('ABC-1', UUID), SITE)).toMatch(/refused.*site/)
    expect(check(comment('ABC-1', UUID.replace('0b6f', '1c7a')), UUID)).toMatch(/refused.*site/)
  })
  it('rejects an issue named by id, a missing issue, a non-ASCII key, and any issue for a ticket not from Jira', () => {
    expect(check(comment('10001'))).toMatch(/by its key/)
    expect(check({ name: 'mcp__atlassian__addCommentToJiraIssue', arguments: { cloudId: SITE } })).toMatch(/by its key/)
    expect(check(comment('ab\u017f-99'))).toMatch(/by its key/)
    expect(foreignIssue({ channels: [], follows: [] }, comment('ABC-1'), SITE)).toMatch(/did not start on Jira/)
  })
  it('ignores every other tool', () => {
    expect(check({ name: 'mcp__atlassian__getJiraIssue', arguments: { issueIdOrKey: 'XYZ-9' } })).toBeUndefined()
    expect(check({ name: 'bash', arguments: {} })).toBeUndefined()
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

describe('postedComment', () => {
  const text = (value: string, isError = false) => ({ isError, content: [{ type: 'text', text: value }] })
  it('names the Jira comment a successful addCommentToJiraIssue call posted, from the JSON in its answer', () => {
    expect(postedComment(comment('ABC-1'), text('{"id":"10042","author":{"accountId":"a"}}'))).toBe('10042')
    expect(postedComment(comment('ABC-1'), text('Comment added:\n{"id":10043}'))).toBe('10043')
  })
  it('reads the full MCP value when the text shown to the model was cut short', () => {
    const full = '{"id":"10044","body":"' + 'x'.repeat(60_000) + '"}'
    const shown = full.slice(0, 48_000) + '\n… (truncated)'
    const result = { isError: false, content: [{ type: 'text', text: shown }], value: { content: [{ type: 'text', text: full }] } }
    expect(postedComment(comment('ABC-1'), result)).toBe('10044')
    expect(postedComment(comment('ABC-1'), { isError: false, content: [], value: { content: [], structuredContent: { id: '10045' } } })).toBe('10045')
  })
  it('names nothing for another tool, a failed call or an answer without an id', () => {
    expect(postedComment(move('ABC-1'), text('{"id":"1"}'))).toBeUndefined()
    expect(postedComment(comment('ABC-1'), text('{"id":"1"}', true))).toBeUndefined()
    expect(postedComment(comment('ABC-1'), text('posted'))).toBeUndefined()
    expect(postedComment(comment('ABC-1'), text('{"ok":true}'))).toBeUndefined()
    expect(postedComment(comment('ABC-1'), { isError: false, content: [] })).toBeUndefined()
  })
  it('names nothing for an edit of an existing comment, which does not make it the worker\'s', () => {
    const edit = { name: 'mcp__atlassian__addCommentToJiraIssue', arguments: { cloudId: SITE, issueIdOrKey: 'ABC-1', commentBody: 'hi', commentId: '10042' } }
    expect(postedComment(edit, text('{"id":"10042"}'))).toBeUndefined()
  })
  it('reads the id from whichever text block holds the JSON, whatever the other blocks say', () => {
    const blocks = (...texts: string[]) => ({ isError: false, content: texts.map(text => ({ type: 'text', text })) })
    expect(postedComment(comment('ABC-1'), blocks('{"id":"1"}', 'Done.'))).toBe('1')
    expect(postedComment(comment('ABC-1'), blocks('Added {to ABC-1}', '{"id":"2"}'))).toBe('2')
  })
  it('treats only a non-empty commentId as an edit', () => {
    const call = (commentId: unknown) => ({ name: 'mcp__atlassian__addCommentToJiraIssue', arguments: { cloudId: SITE, issueIdOrKey: 'ABC-1', commentBody: 'hi', commentId } })
    expect(postedComment(call(''), text('{"id":"3"}'))).toBe('3')
    expect(postedComment(call(null), text('{"id":"4"}'))).toBe('4')
    expect(postedComment(call('9'), text('{"id":"9"}'))).toBeUndefined()
  })
  it('falls back past an empty structured id and never throws on an odd value', () => {
    const value = (v: unknown) => ({ isError: false, content: [{ type: 'text', text: '{"id":"5"}' }], value: v })
    expect(postedComment(comment('ABC-1'), value({ content: [], structuredContent: { id: '' } }))).toBe('5')
    expect(postedComment(comment('ABC-1'), value({ content: 'oops', structuredContent: 7 }))).toBe('5')
    expect(postedComment(comment('ABC-1'), { isError: false, content: 'oops' as never, value: 'text' })).toBeUndefined()
    expect(postedComment(comment('ABC-1'), value(null))).toBe('5')
  })
})
