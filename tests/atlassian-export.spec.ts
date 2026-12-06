import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { EXPORT_EVERY_MS, redact, runAtlassianExport, confluenceQuery } from '../src/sources/atlassian-export.ts'
import type { SourceContext } from '../src/sources/host.ts'

const config = { site: 'acme.atlassian.net', cloudId: '' }
const NOW = Date.parse('2026-06-01T12:00:00.000Z')
const issue = (key: string, extra: Record<string, unknown> = {}) => ({ id: key, key, fields: { summary: 'Do ' + key, issuetype: { name: 'Task' },
  status: { name: 'In Progress' }, assignee: { displayName: 'Operator' }, labels: ['a'], description: 'Details', updated: '2026-05-30T10:00:00.000+0000',
  comment: { comments: [] }, ...extra } })

/** A fake Atlassian caller that records each call and answers from the given handlers. */
function fakeCall(handlers: Record<string, (args: Record<string, unknown>) => unknown>) {
  const calls: { tool: string; args: Record<string, unknown> }[] = []
  const call = async (tool: string, args: Record<string, unknown>) => {
    calls.push({ tool, args })
    const handler = handlers[tool]
    if (!handler) throw new Error('no handler for ' + tool)
    return JSON.stringify(handler(args))
  }
  return { call, calls }
}
function fakeCtx(initial: Record<string, string> = {}) {
  const state = new Map<string, unknown>(Object.entries(initial))
  const ctx = { state: { get: (k: string) => state.get(k), set: (k: string, v: unknown) => { if (v === undefined) state.delete(k); else state.set(k, v) }, keys: () => [] } } as unknown as Pick<SourceContext, 'state'>
  return { ctx, state }
}

let root: string
let configFile: string
/** Writes the export config into the temp dir, the file the env var points at. */
function writeConfig(extra: Record<string, unknown> = {}) {
  writeFileSync(configFile, JSON.stringify({
    dir: join(root, 'export'),
    jira: [{ group: 'jira-main', jql: 'project = PRJ' }],
    confluence: [{ group: 'confluence-main', roots: ['100'] }, { group: 'confluence-team', roots: ['200'] }],
    ...extra,
  }))
}
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'atl-export-'))
  configFile = join(root, 'atlassian-export.json')
  process.env.DSH_SUPERAGENT_ATLASSIAN_EXPORT = configFile
  mkdirSync(join(root, 'export'))
  writeConfig()
})
afterEach(() => {
  delete process.env.DSH_SUPERAGENT_ATLASSIAN_EXPORT
  rmSync(root, { recursive: true, force: true })
  vi.restoreAllMocks()
})

const jiraOnly = () => fakeCall({
  searchJiraIssuesUsingJql: () => ({ issues: [issue('PRJ-1')], isLast: true }),
  searchConfluenceUsingCql: () => ({ results: [] }),
})

describe('Atlassian export', () => {
  it('is not due again until the interval has passed', async () => {
    const { ctx } = fakeCtx()
    const { call, calls } = jiraOnly()
    expect(await runAtlassianExport(ctx, call, config, NOW)).toBe('ran')
    expect(await runAtlassianExport(ctx, call, config, NOW + EXPORT_EVERY_MS - 1)).toBe('not-due')
    const before = calls.length
    expect(await runAtlassianExport(ctx, call, config, NOW + EXPORT_EVERY_MS)).toBe('ran')
    expect(calls.length).toBeGreaterThan(before)
  })

  it('does nothing when the config file is missing', async () => {
    const { ctx, state } = fakeCtx()
    const { call, calls } = jiraOnly()
    rmSync(configFile)
    expect(await runAtlassianExport(ctx, call, config, NOW)).toBe('no-config')
    expect(calls).toHaveLength(0)
    expect(state.has('atlassian-export-at')).toBe(false)
  })

  it('logs and returns failed when the config file is not valid, and waits an interval before trying again', async () => {
    const { ctx } = fakeCtx()
    const { call, calls } = jiraOnly()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    writeFileSync(configFile, '{ "dir": ')
    expect(await runAtlassianExport(ctx, call, config, NOW)).toBe('failed')
    expect(warn).toHaveBeenCalled()
    expect(calls).toHaveLength(0)
    expect(await runAtlassianExport(ctx, call, config, NOW + 1)).toBe('not-due')
  })

  it('reads 180 days of Jira and every Confluence page on the first run, then from one hour before the last success', async () => {
    const { ctx, state } = fakeCtx()
    const { call, calls } = jiraOnly()
    await runAtlassianExport(ctx, call, config, NOW)
    const jql = calls.find(c => c.tool === 'searchJiraIssuesUsingJql')!.args.jql as string
    expect(jql).toBe(`(project = PRJ) AND updated >= "${jqlLocal(NOW - 180 * 86_400_000)}"`)
    const cql = calls.filter(c => c.tool === 'searchConfluenceUsingCql').map(c => c.args.cql as string)
    expect(cql.every(q => !q.includes('lastmodified'))).toBe(true)
    expect(state.get('atlassian-export-since')).toBe(new Date(NOW).toISOString())

    calls.length = 0
    const later = NOW + 2 * EXPORT_EVERY_MS
    await runAtlassianExport(ctx, call, config, later)
    const again = calls.find(c => c.tool === 'searchJiraIssuesUsingJql')!.args.jql as string
    expect(again).toBe(`(project = PRJ) AND updated >= "${jqlLocal(NOW - 24 * 3600_000)}"`)
    const cqlAgain = calls.filter(c => c.tool === 'searchConfluenceUsingCql').map(c => c.args.cql as string)
    expect(cqlAgain.every(q => q.includes(`lastmodified > "${cqlLocal(NOW - 24 * 3600_000)}"`))).toBe(true)
  })

  it('runs one Jira query per configured entry, each issue file carrying its entry group', async () => {
    writeConfig({ jira: [{ group: 'jira-main', jql: 'project = PRJ' }, { group: 'jira-ops', jql: 'project = OPS' }] })
    const { ctx } = fakeCtx()
    const { call, calls } = fakeCall({
      searchJiraIssuesUsingJql: (args) => ({ issues: [issue(String(args.jql).includes('OPS') ? 'OPS-3' : 'PRJ-1')], isLast: true }),
      searchConfluenceUsingCql: () => ({ results: [] }),
    })
    await runAtlassianExport(ctx, call, config, NOW)
    expect(calls.filter(c => c.tool === 'searchJiraIssuesUsingJql')).toHaveLength(2)
    expect(readFileSync(join(root, 'export/jira/OPS-3.md'), 'utf8')).toContain('group: "jira-ops"')
    expect(readFileSync(join(root, 'export/jira/PRJ-1.md'), 'utf8')).toContain('group: "jira-main"')
  })

  it('leaves since where it was when a run fails, so the next run covers the same window', async () => {
    const { ctx, state } = fakeCtx({ 'atlassian-export-since': '2026-05-01T00:00:00.000Z' })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { call } = fakeCall({ searchJiraIssuesUsingJql: () => { throw new Error('boom') } })
    expect(await runAtlassianExport(ctx, call, config, NOW)).toBe('failed')
    expect(state.get('atlassian-export-since')).toBe('2026-05-01T00:00:00.000Z')
    expect(warn).toHaveBeenCalled()
  })

  it('writes Jira issues with front matter, keeping the last 20 comments with author and date', async () => {
    const { ctx } = fakeCtx()
    const comments = Array.from({ length: 22 }, (_, i) => ({ id: String(i), author: { displayName: 'Ann' + i }, body: 'c' + i, created: '2026-05-' + String(i + 1).padStart(2, '0') }))
    const { call } = fakeCall({
      searchJiraIssuesUsingJql: () => ({ issues: [issue('PRJ-7', { comment: { comments } })], isLast: true }),
      searchConfluenceUsingCql: () => ({ results: [] }),
    })
    await runAtlassianExport(ctx, call, config, NOW)
    const file = readFileSync(join(root, 'export/jira/PRJ-7.md'), 'utf8')
    expect(file.startsWith('---\nsource: "jira"\ngroup: "jira-main"\nkey_or_id: "PRJ-7"\ntitle: "PRJ-7 Do PRJ-7"\nurl: "https://acme.atlassian.net/browse/PRJ-7"\nupdated: "2026-05-30T10:00:00.000+0000"\n---\n')).toBe(true)
    expect(file).toContain('### Ann21 (2026-05-22)')
    expect(file).not.toContain('Ann0 ')
    expect(file).not.toContain('Ann1 ')
    expect(file).toContain('### Ann2 (2026-05-03)')
  })

  it('writes Confluence pages from every configured group with the base URL and webui link', async () => {
    const { ctx } = fakeCtx()
    const { call, calls } = fakeCall({
      searchJiraIssuesUsingJql: () => ({ issues: [], isLast: true }),
      searchConfluenceUsingCql: (args) => ({ results: String(args.cql).includes('200') ? [{ content: { id: '200' } }] : [{ content: { id: '100' } }] }),
      getConfluencePage: (args) => ({ id: args.pageId, title: 'Page ' + args.pageId, body: '# Body ' + args.pageId,
        _links: { base: 'https://acme.atlassian.net/wiki', webui: '/spaces/X/pages/' + args.pageId }, version: { createdAt: '2026-05-02T00:00:00.000Z' } }),
    })
    await runAtlassianExport(ctx, call, config, NOW)
    const page = readFileSync(join(root, 'export/confluence/100.md'), 'utf8')
    expect(page).toContain('group: "confluence-main"')
    expect(page).toContain('url: "https://acme.atlassian.net/wiki/spaces/X/pages/100"')
    expect(page).toContain('# Body 100')
    expect(readFileSync(join(root, 'export/confluence/200.md'), 'utf8')).toContain('group: "confluence-team"')
    expect(calls.some(c => c.tool === 'getConfluencePage' && c.args.contentFormat === 'markdown')).toBe(true)
  })

  it('links a page by its id when getConfluencePage returns no _links, as the live tool does', async () => {
    writeConfig({ confluence: [{ group: 'confluence-main', roots: ['100'] }] })
    const { ctx } = fakeCtx()
    const { call } = fakeCall({
      searchJiraIssuesUsingJql: () => ({ issues: [], isLast: true }),
      searchConfluenceUsingCql: (args) => ({ results: String(args.cql).includes('100') ? [{ content: { id: '150' } }] : [] }),
      getConfluencePage: (args) => ({ id: args.pageId, title: 'T', body: 'B', version: { number: 5, createdAt: '2026-01-31T19:51:28.455Z' } }),
    })
    await runAtlassianExport(ctx, call, config, NOW)
    const page = readFileSync(join(root, 'export/confluence/150.md'), 'utf8')
    expect(page).toContain('url: "https://acme.atlassian.net/wiki/pages/viewpage.action?pageId=150"')
    expect(page).toContain('updated: "2026-01-31T19:51:28.455Z"')
  })

  it('builds one CQL for the roots and drops lastmodified on the first run', () => {
    const q = confluenceQuery(['100', '200'])
    expect(q).toBe('(id = 100 OR ancestor = 100 OR id = 200 OR ancestor = 200) AND type = page')
    expect(confluenceQuery(['100'], new Date(NOW))).toMatch(/AND lastmodified > "\d{4}\/\d{2}\/\d{2} \d{2}:\d{2}"$/)
  })

  it('redacts bearer tokens, key-value secrets, AWS keys and long hex or base64 strings', () => {
    const out = redact('Bearer abc.def-123 and password=hunter2 token=xyz&x=1 secret="s3cr3t" AKIAABCDEFGHIJKLMNOP ' +
      'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVphYmNkZWZn end')
    expect(out).not.toMatch(/hunter2|xyz|s3cr3t|AKIA|deadbeef|QUJD|abc\.def/)
    expect(out).toContain('[redacted]')
    expect(out).toContain('end')
  })
})

/** Local `yyyy-MM-dd HH:mm`, as the export formats it for the JQL. */
function jqlLocal(ms: number): string {
  const d = new Date(ms), p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}
function cqlLocal(ms: number): string { return jqlLocal(ms).replace(/-/g, '/') }
