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
const ticketId = (trigger: string) => h.runtime.store.tickets.list().find(ticket => ticket.origin.triggerId === trigger)?.id
const ensurer = () => (h.runtime as unknown as { sessions: { ensure(...args: unknown[]): Promise<unknown> } }).sessions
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
  const trigger = feishu('1', '@bot fix the regression')
  const { archived, unarchive } = archive()
  // The id is archived from before; the ticket id is known once the trigger is accepted, before the launch creates it.
  h.controller.create.mockImplementationOnce(async (request: { sessionId: string }) => { archived.add(request.sessionId); return h.controller.create(request) })
  const { sessionId } = await h.acceptedTicket(trigger)
  await h.runtime.idle()
  expect(unarchive).toHaveBeenCalledWith(sessionId)
  expect(archived.has(sessionId)).toBe(false)
  expect(h.deliveries.mock.calls.some(([call]) => call.sessionId === sessionId)).toBe(true)
})

it('keeps the archive when the create fails or DSH creates another id, and fails the launch', async () => {
  const { archived, unarchive } = archive()
  h.controller.create.mockImplementationOnce(async ({ sessionId }: { sessionId: string }) => { archived.add(sessionId); throw new Error('disk full') })
  const first = await h.acceptedTicket(feishu('1', '@bot fix the regression'))
  await h.runtime.idle()
  expect(lastReport(first.ticket.id)).toMatchObject({ state: 'failed', summary: expect.stringContaining('disk full') })
  expect(archived.has(first.sessionId)).toBe(true)

  h.controller.create.mockImplementationOnce(async ({ sessionId }: { sessionId: string }) => { archived.add(sessionId); return { sessionId: 'session-minted' } })
  const second = await h.acceptedTicket(feishu('2', '@bot fix the other one'))
  await h.runtime.idle()
  expect(lastReport(second.ticket.id)).toMatchObject({ state: 'failed', summary: expect.stringContaining('session-minted') })
  expect(archived.has(second.sessionId)).toBe(true)
  expect(unarchive).not.toHaveBeenCalled()
  expect(ticketId(first.trigger.id)).toBe(first.ticket.id)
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
