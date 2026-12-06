import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { feishu, startRuntime, type Host } from './fixtures/host.ts'

let h: Host
beforeEach(async () => { h = await startRuntime() })
afterEach(async () => { await h.stop() })

/** What a DSH whose Session controller cannot tell its own query error answers for a Session that does not exist. */
const remoteError = (code: string, message: string) => ({ error: Object.assign(new Error(message), { name: 'RemoteError', code }) })
const resumeFailed = (id: string) => remoteError('gateway/internal', `resume failed for session "${id}": SessionQueryError: session "${id}" not found`)

it('creates a worker Session that DSH reports missing as a failed resume', async () => {
  h.controller.resolveAgent.mockImplementation(async (id: string) => h.agents.has(id) ? { agent: h.agents.get(id) } : resumeFailed(id))
  const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot fix the regression'))
  await h.runtime.idle()
  expect(h.controller.create).toHaveBeenCalledWith(expect.objectContaining({ sessionId }))
  expect(h.deliveries.mock.calls.some(([call]) => call.sessionId === sessionId)).toBe(true)
  expect(h.runtime.store.tickets.get(ticket.id)!.assignments.at(-1)!.report?.state).not.toBe('failed')
})

it('still fails a launch on another resume error, and creates nothing', async () => {
  h.controller.resolveAgent.mockImplementation(async (id: string) => h.agents.has(id) ? { agent: h.agents.get(id) }
    : remoteError('gateway/internal', `resume failed for session "${id}": Error: disk on fire`))
  const { ticket } = await h.acceptedTicket(feishu('1', '@bot fix the regression'))
  await h.runtime.idle()
  expect(h.controller.create).not.toHaveBeenCalledWith(expect.objectContaining({ sessionId: `worker-${ticket.id}` }))
  expect(h.runtime.store.tickets.get(ticket.id)!.assignments.at(-1)!.report).toMatchObject({ state: 'failed', summary: expect.stringContaining('disk on fire') })
})

it('takes a deleted worker Session\'s id out of the archive before creating it again, so its turns are not blocked', async () => {
  const unarchived = new Set<string>()
  const registry = h.ctx.get('workspaceRegistry') as unknown as Record<string, unknown>
  // Every worker id starts archived, as one whose Session was archived and then deleted.
  registry.archivedSessionIds = { includes: (id: string) => id.startsWith('worker-') && !unarchived.has(id) }
  registry.unarchiveSession = vi.fn(async (id: string) => { unarchived.add(id) })
  const { sessionId } = await h.acceptedTicket(feishu('1', '@bot fix the regression'))
  await h.runtime.idle()
  expect(registry.unarchiveSession).toHaveBeenCalledWith(sessionId)
  const unarchivedAt = vi.mocked(registry.unarchiveSession as () => void).mock.invocationCallOrder[0]!
  expect(unarchivedAt).toBeLessThan(h.controller.create.mock.invocationCallOrder.at(-1)!)
})

it('reads a worker transcript through the session query on a DSH whose Session controller has no inspect', async () => {
  const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot fix the regression'))
  delete (h.controller as Partial<typeof h.controller>).inspect
  const readSession = vi.fn(async () => ({ session: { id: sessionId }, events: [{ type: 'assistant/message',
    data: { message: { role: 'assistant', content: [{ type: 'text', text: 'I fixed the margin.' }] } } }] }))
  h.ctx.reflect.provide('sessionQuery', { readSession })
  const page = await h.runTool(h.runtime.masterId, 'orchestrator_read', { resource: `ticket/${ticket.id}/transcript` }) as { text: string }
  expect(readSession).toHaveBeenCalledWith(sessionId)
  expect(JSON.parse(page.text)).toMatchObject({ preview: 'I fixed the margin.', read: `ticket/${ticket.id}/message/0` })
})
