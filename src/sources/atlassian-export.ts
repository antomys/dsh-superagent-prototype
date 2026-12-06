/**
 * Exports selected Jira and Confluence content to Markdown files, for a local search index.
 * What to export, where the files go and what to run afterwards come from a local JSON config file, read at each run.
 * No LLM is involved: the Jira Source's poll calls this every `EXPORT_EVERY_MS`, through the Atlassian tools it already calls.
 * It never throws; a failed run is logged and tried again at the next due time, and `since` only moves after a full success.
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { record } from '../kv.ts'
import type { SourceContext } from './host.ts'
import type { AtlassianCall } from './jira.ts'

/** How often the export runs; the Jira poll calls it more often, and it returns at once until this has passed. */
export const EXPORT_EVERY_MS = 15 * 60_000
/** The env var that overrides the config file's path. */
const CONFIG_ENV = 'DSH_SUPERAGENT_ATLASSIAN_EXPORT'
const AT = record<string>('atlassian-export-at')
const SINCE = record<string>('atlassian-export-since')
const HOUR_MS = 3600_000
const FIRST_JIRA_LOOKBACK_MS = 180 * 24 * HOUR_MS
const COMMENTS_KEPT = 20
const PAGE_SIZE = 100
const MAX_PAGES = 50
/** Credential-looking strings, replaced before a file is written. */
const SECRETS: RegExp[] = [
  /Bearer\s+[A-Za-z0-9._~+/=-]+/gi,
  /\b(?:password|token|secret)=["']?[^\s&"'`]+/gi,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\b[a-f0-9]{32,}\b/gi,
  /\b[A-Za-z0-9+/]{40,}={0,2}/g,
]

export type ExportStatus = 'not-due' | 'no-config' | 'ran' | 'failed'

/** The local config file. `~` at the start of a path means the home directory. */
export interface ExportConfig {
  dir: string
  jira?: { group: string; jql: string }[]
  confluence?: { group: string; roots: string[] }[]
  reindex?: { cwd: string; command: string[] }
}

const pad = (value: number): string => String(value).padStart(2, '0')
/** Local time as Jira's JQL reads it: `yyyy-MM-dd HH:mm`. */
const jiraTime = (date: Date): string => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
/** Local time as Confluence's CQL reads it: `yyyy/MM/dd HH:mm`. */
const cqlTime = (date: Date): string => jiraTime(date).replace(/-/g, '/')

/** The JSON object in a tool's text, as jira.ts reads it. */
const json = (text: string): Record<string, unknown> => {
  const start = text.indexOf('{')
  if (start === -1) throw new Error(text.trim() || 'The Atlassian tool returned nothing')
  return JSON.parse(text.slice(start)) as Record<string, unknown>
}
const text = (value: unknown): string => typeof value === 'string' ? value : value == null ? '' : JSON.stringify(value)
const str = (value: unknown): string => typeof value === 'string' ? value : ''
const obj = (value: unknown): Record<string, unknown> => value && typeof value === 'object' ? value as Record<string, unknown> : {}
const items = (value: unknown): Record<string, unknown>[] => Array.isArray(value) ? value.map(obj) : []
const isStrings = (value: unknown): value is string[] => Array.isArray(value) && value.every(item => typeof item === 'string')

/** Expands a leading `~` to the home directory. */
const expandHome = (path: string): string => path === '~' || path.startsWith('~/') ? join(homedir(), path.slice(1)) : path

/** Checks the parsed JSON against the config's shape; throws with the first problem found. */
function parseConfig(value: unknown): ExportConfig {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('the config must be a JSON object')
  const config = value as Record<string, unknown>
  if (typeof config.dir !== 'string' || !config.dir) throw new Error('"dir" must be a folder path')
  const jira = config.jira ?? []
  if (!Array.isArray(jira) || !jira.every(entry => typeof obj(entry).group === 'string' && typeof obj(entry).jql === 'string')) throw new Error('"jira" must list {group, jql} entries')
  const confluence = config.confluence ?? []
  if (!Array.isArray(confluence) || !confluence.every(entry => typeof obj(entry).group === 'string' && isStrings(obj(entry).roots))) throw new Error('"confluence" must list {group, roots} entries')
  const reindex = config.reindex
  if (reindex !== undefined && (typeof obj(reindex).cwd !== 'string' || !isStrings(obj(reindex).command) || !obj(reindex).command || (obj(reindex).command as string[]).length === 0)) throw new Error('"reindex" must have a cwd and a non-empty command')
  return {
    dir: config.dir,
    jira: jira as ExportConfig['jira'],
    confluence: confluence as ExportConfig['confluence'],
    reindex: reindex as ExportConfig['reindex'],
  }
}

/** The config as read now, paths expanded; undefined when the file is missing; throws when it is not valid. */
async function loadConfig(): Promise<ExportConfig | undefined> {
  const file = process.env[CONFIG_ENV] || join(homedir(), '.config', 'dsh-superagent', 'atlassian-export.json')
  let raw: string
  try { raw = await readFile(file, 'utf8') }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error }
  const config = parseConfig(JSON.parse(raw))
  return { ...config, dir: expandHome(config.dir), reindex: config.reindex && { ...config.reindex, cwd: expandHome(config.reindex.cwd) } }
}

/** Replaces credential-looking strings with `[redacted]`. */
export function redact(body: string): string {
  return SECRETS.reduce((out, pattern) => out.replace(pattern, '[redacted]'), body)
}

/** A Markdown file: YAML front matter, then the body. Values are JSON strings, which are valid YAML. */
export function document(meta: { source: string; group: string; keyOrId: string; title: string; url: string; updated: string }, body: string): string {
  return ['---',
    `source: ${JSON.stringify(meta.source)}`,
    `group: ${JSON.stringify(meta.group)}`,
    `key_or_id: ${JSON.stringify(meta.keyOrId)}`,
    `title: ${JSON.stringify(redact(meta.title))}`,
    `url: ${JSON.stringify(meta.url)}`,
    `updated: ${JSON.stringify(meta.updated)}`,
    '---', '', redact(body).trimEnd(), ''].join('\n')
}

/** Writes the file only when its text changed; returns whether it wrote. */
async function writeIfChanged(file: string, content: string): Promise<boolean> {
  const previous = await readFile(file, 'utf8').catch(() => undefined)
  if (previous === content) return false
  await writeFile(file, content)
  return true
}

/** Pages through a list tool, `next` being the token for the next page or undefined when there is none. */
async function pages<T>(read: (token: string | undefined) => Promise<{ rows: T[]; next?: string }>): Promise<T[]> {
  const rows: T[] = []
  let token: string | undefined
  for (let page = 0; page < MAX_PAGES; page++) {
    const batch = await read(token)
    rows.push(...batch.rows)
    token = batch.next
    if (!token) break
  }
  return rows
}

/** The Jira issues matching the base JQL and updated since `from`, every field the export keeps. */
async function jiraIssues(call: AtlassianCall, cloudId: string, base: string, from: Date): Promise<Record<string, unknown>[]> {
  const jql = `(${base}) AND updated >= "${jiraTime(from)}"`
  return pages(async token => {
    const page = json(await call('searchJiraIssuesUsingJql', { cloudId, jql, maxResults: PAGE_SIZE,
      fields: ['summary', 'issuetype', 'status', 'assignee', 'labels', 'description', 'comment', 'updated'], responseContentFormat: 'markdown',
      ...token ? { nextPageToken: token } : {} }))
    const next = page.isLast === false && typeof page.nextPageToken === 'string' ? page.nextPageToken : undefined
    return { rows: items(page.issues), next }
  })
}

/** The Markdown of one Jira issue: its fields, then its last comments with author and date. */
function jiraBody(issue: Record<string, unknown>): { title: string; updated: string; body: string } {
  const key = str(issue.key)
  const fields = obj(issue.fields)
  const title = `${key} ${str(fields.summary)}`.trim()
  const comments = items(obj(fields.comment).comments).slice(-COMMENTS_KEPT)
  const lines = [
    `# ${title}`, '',
    `- Type: ${str(obj(fields.issuetype).name)}`,
    `- Status: ${str(obj(fields.status).name)}`,
    `- Assignee: ${str(obj(fields.assignee).displayName)}`,
    `- Labels: ${(Array.isArray(fields.labels) ? fields.labels.map(String) : []).join(', ')}`,
    `- Updated: ${str(fields.updated)}`, '', '## Description', '', text(fields.description), '', '## Comments', '',
  ]
  for (const comment of comments) {
    const author = obj(comment.author)
    lines.push(`### ${str(author.displayName) || str(author.accountId)} (${str(comment.created)})`, '', text(comment.body), '')
  }
  return { title, updated: str(fields.updated), body: lines.join('\n') }
}

/** The CQL that finds the changed pages under the roots: each root and its descendants, OR-ed together. */
export function confluenceQuery(roots: string[], since?: Date): string {
  const scope = `(${roots.map(id => `id = ${id} OR ancestor = ${id}`).join(' OR ')})`
  return `${scope} AND type = page${since ? ` AND lastmodified > "${cqlTime(since)}"` : ''}`
}

/** Page IDs the CQL search finds, paginated by the `cursor` of the next link. */
async function confluenceIds(call: AtlassianCall, cloudId: string, cql: string): Promise<string[]> {
  const ids = await pages(async cursor => {
    const page = json(await call('searchConfluenceUsingCql', { cloudId, cql, limit: PAGE_SIZE, ...cursor ? { cursor } : {} }))
    const rows = items(page.results).map(row => str(obj(row.content).id) || str(row.id)).filter(id => /^\d+$/.test(id))
    const nextLink = str(obj(page._links).next)
    const next = nextLink ? new URL(nextLink, 'https://confluence.invalid').searchParams.get('cursor') ?? undefined : undefined
    return { rows, next: rows.length ? next : undefined }
  })
  return [...new Set(ids)]
}

/** Starts the configured reindex command detached, with a 30-minute timeout; never awaited, and never two at once. */
let indexing: ChildProcess | undefined
function reindex({ cwd, command }: NonNullable<ExportConfig['reindex']>): void {
  if (indexing || !existsSync(cwd)) return
  const [file, ...args] = command as [string, ...string[]]
  const child = spawn(file, args, { cwd, detached: true, stdio: 'ignore', timeout: 30 * 60_000 })
  indexing = child
  const done = () => { if (indexing === child) indexing = undefined }
  child.on('exit', done)
  child.on('error', error => { done(); console.warn('dsh-superagent: reindex command did not start: %s', String(error)) })
  child.unref()
}

/**
 * Runs the export if it is due. Deletions are not handled: a page or issue removed from Jira or
 * Confluence keeps its file until someone deletes it by hand.
 * @returns what happened; errors are logged, never thrown.
 */
export async function runAtlassianExport(ctx: Pick<SourceContext, 'state'>, call: AtlassianCall, config: { site: string; cloudId: string },
  now = Date.now()): Promise<ExportStatus> {
  const last = ctx.state.get(AT)
  if (last && now - Date.parse(last) < EXPORT_EVERY_MS) return 'not-due'
  let settings: ExportConfig | undefined
  try { settings = await loadConfig() }
  catch (error) {
    // Set the time so an invalid file is reported once per interval, not once per poll.
    ctx.state.set(AT, new Date(now).toISOString())
    console.warn('dsh-superagent: Atlassian export config is not valid: %s', String(error))
    return 'failed'
  }
  if (!settings) return 'no-config'
  try {
    ctx.state.set(AT, new Date(now).toISOString())
    const exportDir = settings.dir
    const previous = ctx.state.get(SINCE)
    // A day of overlap: Jira and Confluence read the query time in the profile's time zone, not this machine's.
    const since = previous ? new Date(Date.parse(previous) - 24 * HOUR_MS) : undefined
    const cloudId = config.cloudId || config.site
    const site = config.site
    await mkdir(join(exportDir, 'jira'), { recursive: true })
    await mkdir(join(exportDir, 'confluence'), { recursive: true })
    let changed = false

    for (const { group, jql } of settings.jira ?? []) {
      const issues = await jiraIssues(call, cloudId, jql, since ?? new Date(now - FIRST_JIRA_LOOKBACK_MS))
      for (const issue of issues) {
        const key = str(issue.key)
        if (!/^[A-Z][A-Z0-9_]*-\d+$/.test(key)) continue
        const page = jiraBody(issue)
        const content = document({ source: 'jira', group, keyOrId: key, title: page.title,
          url: site ? `https://${site}/browse/${key}` : '', updated: page.updated }, page.body)
        changed = await writeIfChanged(join(exportDir, 'jira', `${key}.md`), content) || changed
      }
    }

    for (const { group, roots } of settings.confluence ?? []) {
      const ids = await confluenceIds(call, cloudId, confluenceQuery(roots, since))
      for (const id of ids) {
        const page = json(await call('getConfluencePage', { cloudId, pageId: id, contentFormat: 'markdown' }))
        const links = obj(page._links)
        const base = str(links.base) || `https://${site}/wiki`
        const version = obj(page.version)
        const updated = str(version.createdAt) || str(version.when)
        const title = str(page.title)
        const content = document({ source: 'confluence', group, keyOrId: id, title, url: links.webui ? base + str(links.webui) : `${base}/pages/viewpage.action?pageId=${id}`, updated },
          `# ${title}\n\n${text(page.body)}`)
        changed = await writeIfChanged(join(exportDir, 'confluence', `${id}.md`), content) || changed
      }
    }

    ctx.state.set(SINCE, new Date(now).toISOString())
    if (changed && settings.reindex) reindex(settings.reindex)
    return 'ran'
  } catch (error) {
    console.warn('dsh-superagent: Atlassian export failed: %s', String(error))
    return 'failed'
  }
}
