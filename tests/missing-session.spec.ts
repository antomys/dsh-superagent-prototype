import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { feishu, startRuntime, type Host } from './fixtures/host.ts'

let h: Host
beforeEach(async () => { h = await startRuntime() })
afterEach(async () => { await h.stop() })

const remoteError = (code: string, message: string) => ({ error: Object.assign(new Error(message), { name: 'RemoteError', code }) })
/** A Workspace registry whose archive holds `ids` at first, with `unarchiveSession` as a spy. */
function archive(...ids: string[]) {
  const archived = new Set(ids)
  const registry = h.ctx.get('workspaceRegistry') as unknown as Record<string, unknown>
  registry.archivedSessionIds = { includes: (id: string) => archived.has(id) }
  const unarchive = vi.fn(async (id: string) => { archived.delete(id) })
  registry.unarchiveSession = unarchive
  return { archived, unarchive }
}
const ensurer = () => (h.runtime as unknown as { sessions: { ensure(...args: unknown[]): Promise<unknown> } }).sessions
/** The worker Session id of a ticket whose Session was then deleted. */
async function deletedWorker(n = '1') {
  const { sessionId } = await h.acceptedTicket(feishu(n, `@bot fix regression ${n}`))
  await h.runtime.idle()
  h.agents.delete(sessionId)
  h.controller.create.mockClear()
  return sessionId
}
const lastReport = (id: string) => h.runtime.store.tickets.get(id)!.assignments.at(-1)!.report

it('fails a launch and creates nothing when resolving answers anything but session/not-found, as a split DSH install does', async () => {
  h.controller.resolveAgent.mockImplementation(async (id: string) => h.agents.has(id) ? { agent: h.agents.get(id) }
    : remoteError('gateway/internal', `resume failed for session "${id}": SessionQueryError: session "${id}" not found`))
  const { ticket } = await h.acceptedTicket(feishu('1', '@bot fix the regression'))
  await h.runtime.idle()
  expect(h.controller.create).not.toHaveBeenCalledWith(expect.objectContaining({ sessionId: `worker-${ticket.id}` }))
  expect(lastReport(ticket.id)).toMatchObject({ state: 'failed', summary: expect.stringContaining('resume failed') })
})

it('unarchives a deleted worker Session\'s id once its new Session exists under that id', async () => {
  const id = await deletedWorker()
  const { archived, unarchive } = archive(id)
  await ensurer().ensure(id, h.directory, 't', 'worker')
  expect(h.agents.has(id)).toBe(true)
  expect(archived.has(id)).toBe(false)
  expect(unarchive.mock.invocationCallOrder[0]).toBeGreaterThan(h.controller.create.mock.invocationCallOrder.at(-1)!)
})

it('keeps an archive entry a person adds while the Session is being created', async () => {
  const id = await deletedWorker()
  const { archived, unarchive } = archive()
  h.controller.create.mockImplementationOnce(async (request: { sessionId: string }) => { archived.add(request.sessionId); return h.controller.create(request) })
  await ensurer().ensure(id, h.directory, 't', 'worker')
  expect(archived.has(id)).toBe(true)
  expect(unarchive).not.toHaveBeenCalled()
})

it('clears the stale archive entry on a later ensure when the first unarchive failed', async () => {
  const id = await deletedWorker()
  const { archived, unarchive } = archive(id)
  unarchive.mockRejectedValueOnce(new Error('registry busy'))
  await expect(ensurer().ensure(id, h.directory, 't', 'worker')).rejects.toThrow('registry busy')
  expect(archived.has(id)).toBe(true)
  // The Session exists now; the next launch or delivery clears the entry before using it.
  await ensurer().ensure(id, h.directory, 't', 'worker')
  expect(archived.has(id)).toBe(false)
  expect(h.controller.create).toHaveBeenCalledTimes(1)
})

it('delivers a queued input to a recreated worker only after its stale archive entry is cleared', async () => {
  const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot fix the regression'))
  await h.runtime.idle()
  h.agents.delete(sessionId)
  const { archived, unarchive } = archive(sessionId)
  unarchive.mockRejectedValueOnce(new Error('registry busy'))
  const note = (text: string) => h.runTool(h.runtime.masterId, 'orchestrator_ticket_note', { ticket_id: ticket.id, text })
  h.deliveries.mockClear()
  await note('First note.')
  await h.runtime.idle()
  // The first delivery recreated the Session but could not clear the entry: nothing reached the blocked worker.
  expect([h.agents.has(sessionId), archived.has(sessionId)]).toEqual([true, true])
  expect(h.deliveries.mock.calls.filter(([call]) => call.sessionId === sessionId)).toEqual([])
  await note('Second note.')
  await h.runtime.idle()
  expect(archived.has(sessionId)).toBe(false)
  const delivered = h.deliveries.mock.calls.filter(([call]) => call.sessionId === sessionId)
  expect(delivered.map(([call]) => call.text).join('\n')).toContain('Second note.')
  expect(h.deliveries.mock.invocationCallOrder[h.deliveries.mock.calls.findIndex(([call]) => call.sessionId === sessionId)])
    .toBeGreaterThan(unarchive.mock.invocationCallOrder.at(-1)!)
})

it('keeps the archive when the create fails or DSH creates another id', async () => {
  const { archived, unarchive } = archive('worker-a', 'worker-b')
  h.controller.create.mockRejectedValueOnce(new Error('disk full'))
  await expect(ensurer().ensure('worker-a', h.directory, 't', 'worker')).rejects.toThrow('disk full')
  h.controller.create.mockResolvedValueOnce({ sessionId: 'session-minted' })
  await expect(ensurer().ensure('worker-b', h.directory, 't', 'worker')).rejects.toThrow('session-minted')
  expect([archived.has('worker-a'), archived.has('worker-b'), unarchive.mock.calls]).toEqual([true, true, []])
})

it('leaves an archived worker Session that still exists archived', async () => {
  const { sessionId } = await h.acceptedTicket(feishu('1', '@bot fix the regression'))
  await h.runtime.idle()
  const { archived, unarchive } = archive(sessionId)
  await ensurer().ensure(sessionId, h.directory, 't', 'worker')
  expect(unarchive).not.toHaveBeenCalled()
  expect(archived.has(sessionId)).toBe(true)
})

it('creates a missing Session once when two callers ensure it at the same time', async () => {
  const { sessionId } = await h.acceptedTicket(feishu('1', '@bot fix the regression'))
  await h.runtime.idle()
  h.agents.delete(sessionId)
  h.controller.create.mockClear()
  await Promise.all([ensurer().ensure(sessionId, h.directory, 't', 'worker'), ensurer().ensure(sessionId, h.directory, 't', 'worker')])
  expect(h.controller.create).toHaveBeenCalledTimes(1)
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
