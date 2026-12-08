/**
 * An optional HTTP listener that makes the Jira Source poll at once, so a Jira automation rule can replace waiting for the next
 * interval. It is off until `~/.config/dsh-superagent/webhook.json` (or the file `DSH_SUPERAGENT_WEBHOOK` names) says
 * `"enabled": true`; it binds 127.0.0.1 unless told otherwise, so a tunnel is what makes it reachable from outside. A request
 * must carry the secret from `secretFile` in the `x-webhook-secret` header (or as a Bearer token); it only wakes the poll,
 * and nothing in its body is read or trusted.
 */
import { createHash, timingSafeEqual } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { z } from 'zod'
import { pause } from './poll.ts'
import { configPath, expandHome, readJson } from '../infra/local-config.ts'

export const WEBHOOK_PATH = '/webhook/jira'
const CONFIG_ENV = 'DSH_SUPERAGENT_WEBHOOK'
const BODY_MAX = 64 * 1024
const SECRET_MIN = 16

const WebhookConfigSchema = z.object({
  enabled: z.boolean().default(false),
  host: z.string().trim().min(1).default('127.0.0.1'),
  port: z.number().int().min(1).max(65535).default(3083),
  secretFile: z.string().trim().min(1),
  header: z.string().trim().min(1).default('x-webhook-secret'),
}).strict()
export type WebhookConfig = z.infer<typeof WebhookConfigSchema>
export interface WebhookSettings { config: WebhookConfig; secret: string }

/** Wakes a waiting poll loop. A wake that arrives while a poll runs is kept, so the next wait ends at once. */
export class Wake {
  private waiting: AbortController | undefined
  private pending = false
  /** Ends the current wait, or the next one when none is running. */
  trigger(): void { if (this.waiting) this.waiting.abort(); else this.pending = true }
  /** Waits `ms`, until `signal` aborts, or until a `trigger`, which may already have come. */
  async wait(ms: number, signal: AbortSignal): Promise<void> {
    const controller = new AbortController()
    if (this.pending) { this.pending = false; controller.abort() }
    this.waiting = controller
    try { await pause(ms, AbortSignal.any([signal, controller.signal])) } finally { this.waiting = undefined }
  }
}

const digest = (value: string): Buffer => createHash('sha256').update(value).digest()
/** Whether `given` is the secret, in constant time. */
export const secretMatches = (given: string | undefined, secret: string): boolean => given !== undefined && timingSafeEqual(digest(given), digest(secret))

/** The first header value, or the Bearer token of Authorization. */
function presented(request: IncomingMessage, header: string): string | undefined {
  const direct = request.headers[header.toLowerCase()]
  if (typeof direct === 'string') return direct
  const bearer = /^Bearer (.+)$/i.exec(request.headers.authorization ?? '')
  return bearer?.[1]
}

/**
 * Reads the webhook configuration.
 * @returns `undefined` when the file is missing or the webhook is disabled; throws when it is enabled and unusable: invalid
 * JSON or fields, an unreadable or short secret, or a secret file other users can read.
 */
export function readWebhook(path = configPath('webhook.json', CONFIG_ENV)): WebhookSettings | undefined {
  const raw = readJson(path)
  if (raw === undefined) return undefined
  const config = WebhookConfigSchema.parse(raw)
  if (!config.enabled) return undefined
  const file = expandHome(config.secretFile)
  if (statSync(file).mode & 0o077) throw new Error(`${file} is readable by other users: chmod 600 it`)
  const secret = readFileSync(file, 'utf8').trim()
  if (secret.length < SECRET_MIN) throw new Error(`${file} holds a secret shorter than ${SECRET_MIN} characters`)
  return { config, secret }
}

/** Answers one request: 401 without the secret, then 405 and 404 for the wrong method or path, else wakes the poll and answers 202. */
export function handle(settings: WebhookSettings, wake: () => void, request: IncomingMessage, response: ServerResponse): void {
  const reply = (status: number, body: Record<string, unknown>): void => {
    response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify(body))
  }
  if (!secretMatches(presented(request, settings.config.header), settings.secret)) { request.resume(); reply(401, { error: 'unauthorized' }); return }
  if (request.method !== 'POST') { request.resume(); reply(405, { error: 'POST only' }); return }
  if (new URL(request.url ?? '/', 'http://local').pathname !== WEBHOOK_PATH) { request.resume(); reply(404, { error: 'not found' }); return }
  let size = 0
  request.on('data', (chunk: Buffer) => {
    size += chunk.length
    if (size > BODY_MAX) { request.destroy(); }
  })
  request.on('end', () => { if (size <= BODY_MAX) { wake(); reply(202, { ok: true }) } })
  request.on('error', () => {})
}

/** Starts a listener for `settings`; the returned server is listening once the promise resolves. */
export function startWebhook(settings: WebhookSettings, wake: () => void): Promise<Server> {
  const server = createServer((request, response) => handle(settings, wake, request, response))
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(settings.config.port, settings.config.host, () => { server.off('error', reject); resolve(server) })
  })
}

/**
 * Keeps the listener in line with the configuration file: `sync` reads it and starts, restarts or stops the listener, and
 * describes the result for the Source's health line. It never throws.
 */
export function webhookManager(wake: () => void, read: () => WebhookSettings | undefined = readWebhook) {
  let running: { server: Server; key: string } | undefined
  const stop = async (): Promise<void> => {
    const current = running
    running = undefined
    if (current) await new Promise<void>(resolve => { current.server.close(() => { resolve() }); current.server.closeAllConnections() })
  }
  return {
    async sync(): Promise<string> {
      let settings: WebhookSettings | undefined
      try { settings = read() } catch (error) { await stop(); return `webhook off: ${String(error instanceof Error ? error.message : error)}` }
      if (!settings) { await stop(); return 'webhook off' }
      const key = JSON.stringify([settings.config, settings.secret])
      if (running?.key === key) return `webhook listening on ${settings.config.host}:${settings.config.port}`
      await stop()
      try { running = { server: await startWebhook(settings, wake), key } } catch (error) { return `webhook off: ${String(error)}` }
      return `webhook listening on ${settings.config.host}:${settings.config.port}`
    },
    close: stop,
  }
}
