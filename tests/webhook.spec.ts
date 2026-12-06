import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { readWebhook, startWebhook, Wake, webhookManager, WEBHOOK_PATH, type WebhookSettings } from '../src/sources/webhook.ts'

const SECRET = 'a-long-enough-secret-value'
const settings = (over: Partial<WebhookSettings['config']> = {}): WebhookSettings => ({ secret: SECRET,
  config: { enabled: true, host: '127.0.0.1', port: 0, secretFile: '/unused', header: 'x-webhook-secret', ...over } })
const servers: Server[] = []
afterEach(async () => { await Promise.all(servers.splice(0).map(server => new Promise(resolve => { server.close(resolve); server.closeAllConnections() }))) })
async function listen(wakes: { count: number }): Promise<string> {
  const server = await startWebhook(settings(), () => { wakes.count += 1 })
  servers.push(server)
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}
const post = (url: string, headers: Record<string, string> = {}, method = 'POST') => fetch(url, { method, headers, ...method === 'POST' ? { body: '{}' } : {} })

describe('webhook listener', () => {
  it('answers 401 without the secret or with a wrong one, and does not wake the poll', async () => {
    const wakes = { count: 0 }, base = await listen(wakes)
    expect((await post(base + WEBHOOK_PATH)).status).toBe(401)
    expect((await post(base + WEBHOOK_PATH, { 'x-webhook-secret': 'wrong' })).status).toBe(401)
    expect((await post(base + '/other')).status).toBe(401)
    expect(wakes.count).toBe(0)
  })
  it('wakes the poll once per request with the secret, as a header or a Bearer token', async () => {
    const wakes = { count: 0 }, base = await listen(wakes)
    expect((await post(base + WEBHOOK_PATH, { 'x-webhook-secret': SECRET })).status).toBe(202)
    expect((await post(base + WEBHOOK_PATH, { authorization: 'Bearer ' + SECRET })).status).toBe(202)
    expect(wakes.count).toBe(2)
  })
  it('refuses other methods and paths, with the secret', async () => {
    const wakes = { count: 0 }, base = await listen(wakes)
    expect((await post(base + WEBHOOK_PATH, { 'x-webhook-secret': SECRET }, 'GET')).status).toBe(405)
    expect((await post(base + '/other', { 'x-webhook-secret': SECRET })).status).toBe(404)
    expect(wakes.count).toBe(0)
  })
})

describe('readWebhook', () => {
  const write = (config: unknown, secret = SECRET, mode = 0o600) => {
    const dir = mkdtempSync(join(tmpdir(), 'hook-')), file = join(dir, 'secret'), path = join(dir, 'webhook.json')
    writeFileSync(file, secret + '\n'); chmodSync(file, mode)
    writeFileSync(path, JSON.stringify({ secretFile: file, ...config as object }))
    return path
  }
  it('is off when the file is missing or says disabled', () => {
    expect(readWebhook(join(tmpdir(), 'no-such-webhook.json'))).toBeUndefined()
    expect(readWebhook(write({ enabled: false }))).toBeUndefined()
  })
  it('reads the secret and applies defaults when enabled', () => {
    const read = readWebhook(write({ enabled: true }))
    expect(read?.secret).toBe(SECRET)
    expect(read?.config).toMatchObject({ host: '127.0.0.1', port: 3083 })
  })
  it('refuses a short secret, a secret others can read, and unknown keys', () => {
    expect(() => readWebhook(write({ enabled: true }, 'short'))).toThrow(/shorter/)
    expect(() => readWebhook(write({ enabled: true }, SECRET, 0o644))).toThrow(/chmod 600/)
    expect(() => readWebhook(write({ enabled: true, extra: 1 }))).toThrow()
  })
})

describe('webhookManager', () => {
  it('starts, restarts on a changed config, stops when disabled, and never throws', async () => {
    let current: WebhookSettings | undefined = settings(), fail = false
    const manager = webhookManager(() => {}, () => { if (fail) throw new Error('broken'); return current })
    expect(await manager.sync()).toMatch(/listening/)
    expect(await manager.sync()).toMatch(/listening/)
    current = undefined
    expect(await manager.sync()).toBe('webhook off')
    current = settings(); fail = true
    expect(await manager.sync()).toBe('webhook off: broken')
    await manager.close()
  })
})

describe('Wake', () => {
  it('ends a wait, and keeps a wake that came while no one waited', async () => {
    const wake = new Wake(), never = new AbortController().signal
    const waiting = wake.wait(60_000, never)
    wake.trigger()
    await waiting
    wake.trigger()
    await wake.wait(60_000, never)
    const started = Date.now()
    await Promise.race([wake.wait(100, never), new Promise(resolve => setTimeout(resolve, 5000))])
    expect(Date.now() - started).toBeGreaterThanOrEqual(90)
  })
})
