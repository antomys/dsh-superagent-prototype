/** The plugin API (src/plugin-api.ts): the `orchestrator` service's hooks H1–H6, Engine commands, and the model switch fix (H7, H10). */
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { latestAssignment, threadKey, type DomainEvent } from '../src/core/index.ts'
import { feishuKind } from '../src/sources/feishu.ts'
import { ticketBranch as gitlabBranch } from '../src/sources/gitlab-mr.ts'
import { ticketBranch as githubBranch } from '../src/sources/github-pull.ts'
import { ticketExecution } from '../src/executor/dsh.ts'
import { feishu, startRuntime, type Host } from './fixtures/host.ts'

let h: Host
beforeEach(async () => { h = await startRuntime() })
afterEach(async () => { await h.stop() })
const MODEL = { provider: 'claude-code-oauth', model: 'claude-haiku-5-5', reasoningEffort: 'low' }
type Agent = { session: { append: ReturnType<typeof vi.fn>; requestHeader: () => unknown }; model?: { current(): unknown; select: ReturnType<typeof vi.fn> } }
const agent = (sessionId: string) => h.agents.get(sessionId) as unknown as Agent

it('provides the orchestrator service with its hooks, Engine commands and Session helpers', () => {
  const host = h.ctx.get('orchestrator')!
  expect(host.masterId).toBe(h.runtime.masterId)
  expect(host.workerSessionId('t1')).toBe('worker-t1')
  expect(host.ticketOfSession('worker-t1')).toBe('t1')
  expect(host.ticketOfSession(host.masterId)).toBeUndefined()
  expect(typeof host.engine.setWorkerModel).toBe('function')
})

it('accepts a Source\'s own Trigger at once under its plan, with no Eval or candidate, and keeps planned names unique', async () => {
  const source = h.runtime.context(feishuKind)
  const events: string[] = []
  h.runtime.hooks.onEvent(event => { events.push(event.type) })
  const first = feishu('1', '@bot RND-421 Aboba')
  const result = source.receive(first, { title: 'RND-421 Aboba', scope: 'Fix Aboba', name: 'RND-421-Aboba' })
  await h.runtime.idle()
  expect(h.candidates()).toEqual([])
  const thread = h.runtime.store.threads.get(threadKey(first.threads[0]!))!
  expect(thread.evaluating).toBeUndefined()
  expect(thread.pending).toEqual([])
  const [ticket] = h.runtime.store.tickets.list()
  expect(result).toEqual({ received: 'stored', ticketId: ticket!.id })
  expect(ticket).toMatchObject({ title: 'RND-421 Aboba', execution: { name: 'RND-421-Aboba' } })
  expect(h.runtime.store.decisions.get(ticket!.decisionId)).toMatchObject({ kind: 'accept' })
  expect(events).not.toContain('eval.started')
  expect(events).toContain('ticket.created')
  // A second ticket of that name, in any case, takes its id suffix; the branch matchers find each by its own name.
  source.receive(feishu('2', '@bot RND-421 Aboba again', { root_id: 'om_x' }), { title: 'RND-421 Aboba', scope: 'Again', name: 'rnd-421-aboba' })
  await h.runtime.idle()
  const second = h.runtime.store.tickets.list().find(item => item.id !== ticket!.id)!
  expect(second.execution!.name).toBe(`rnd-421-aboba-${second.id.slice(0, 12)}`)
  expect(gitlabBranch(ticket!, 'agent/RND-421-Aboba') && githubBranch(ticket!, 'agent/RND-421-Aboba')).toBe(true)
  expect(gitlabBranch(second, 'agent/rnd-421-aboba') || githubBranch(second, 'agent/rnd-421-aboba')).toBe(false)
  expect(gitlabBranch(second, `feat/${second.execution!.name}`) && githubBranch(second, `agent/${second.execution!.name}`)).toBe(true)
  // A Source accepts only Triggers of its own kind.
  expect(() => source.receive({ ...feishu('3', '@bot x'), source: 'github' }, { title: 'x', scope: 'x' })).toThrow('cannot accept')
})

it('says why the Policy refused a Source\'s accept, and leaves the Trigger to Eval or, with fallback drop, sets it aside', async () => {
  const source = h.runtime.context(feishuKind)
  const guest = (id: string) => feishu(id, '@bot do it', { sender_id: 'ou_guest', root_id: `om_root${id}` })
  const dropped = guest('4')
  expect(source.receive(dropped, { title: 'x', scope: 'x', fallback: 'drop' })).toEqual({ received: 'stored', refused: 'notAdmissible' })
  const thread = h.runtime.store.threads.get(threadKey(dropped.threads[0]!))!
  expect(thread.pending).toEqual([])
  const decision = h.runtime.store.decisions.get(h.runtime.store.triggers.disposition(dropped.id)!.decisionId!)!
  expect(decision).toMatchObject({ kind: 'ignore', reason: [{ code: 'acceptRefused' }] })
  const kept = guest('5')
  expect(source.receive(kept, { title: 'x', scope: 'x' })).toEqual({ received: 'stored', refused: 'notAdmissible' })
  expect(h.runtime.store.triggers.disposition(kept.id)?.decisionId).toBeUndefined()
  expect(h.runtime.store.tickets.list()).toEqual([])
})

it('names a workspace from the first valid name, and never fails an accept on one', () => {
  const ticket = { id: 'abcdef0123456789', origin: { triggerId: 't' }, mandate: { strength: 'explicit', basis: {} } } as never
  const settings = { executor: { directory: '/work' }, policy: { rules: [] } } as never
  const name = (outcome: string | undefined, plan?: string, taken = false) =>
    ticketExecution(ticket, { kind: 'accept', title: 'x', scope: 'x', reason: 'x', ...outcome ? { name: outcome } : {} }, settings, '/state',
      plan ? { name: plan } : {}, () => taken).name
  expect(name('fix-bug', 'RND-1-Fix')).toBe('RND-1-Fix')
  expect(name('fix-bug', 'RND-1-Fix', true)).toBe('RND-1-Fix-abcdef012345')
  expect(name('fix-bug', '../etc')).toBe('fix-bug-abcdef012345')
  expect(name('RND-2-Fix', 'bad name')).toBe('RND-2-Fix')
  expect(name('no such name!', 'x.lock')).toBe('ticket-abcdef012345')
  expect(name(undefined)).toBe('ticket-abcdef012345')
})

it('lets a plan name the ticket, its workspace, its worker Session and its model, and adds plugin tools to the worker', async () => {
  h.runtime.hooks.ticketPlan(({ trigger }) => trigger ? { title: 'RND-421 Aboba', name: 'RND-421-Aboba', sessionTitle: 'RND-421 Aboba-work', model: MODEL } : undefined)
  h.runtime.hooks.ticketPlan(() => { throw new Error('a broken plugin') })
  const execute = vi.fn(async (args: { text: string }) => ({ echoed: args.text }))
  h.runtime.hooks.tools(({ role, ticket }) => role === 'worker' ? [{ name: 'plus_echo', description: `Echo for ${ticket!.id}`, schema: z.object({ text: z.string() }), execute }] : [])
  const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  expect(ticket).toMatchObject({ title: 'RND-421 Aboba', model: MODEL, execution: { name: 'RND-421-Aboba', sessionTitle: 'RND-421 Aboba-work' } })
  expect(h.controller.rename).toHaveBeenCalledWith({ sessionId, title: 'RND-421 Aboba-work' })
  expect(await h.runTool(sessionId, 'plus_echo', { text: 'hi' })).toEqual({ echoed: 'hi' })
})

it('refuses plugin tools that would take dsh-superagent\'s names or have no zod schema, and adds and removes them on live Sessions', async () => {
  const { sessionId } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  const tool = (name: string, schema: unknown = z.object({})) => ({ name, description: name, schema, execute: async () => ({ name }) })
  const report = h.tools.get(sessionId)!.get('orchestrator_report')
  const dispose = h.runtime.hooks.tools(({ role }) => role === 'worker'
    ? [tool('orchestrator_report'), tool('orchestrator_new'), tool('plus_bad', { type: 'object' }), tool('plus_ok')] : [tool('plus_main')])
  const own = h.tools.get(sessionId)!
  expect([...own.keys()].filter(name => name.startsWith('plus_'))).toEqual(['plus_ok'])
  expect(own.get('orchestrator_report')).toBe(report)
  expect(own.has('orchestrator_new')).toBe(false)
  expect(h.tools.get(h.runtime.masterId)!.has('plus_main')).toBe(true)
  dispose()
  expect(own.has('plus_ok') || h.tools.get(h.runtime.masterId)!.has('plus_main')).toBe(false)
  expect(own.get('orchestrator_report')).toBe(report)
})

it('checks a model a plugin hands the Engine, and a planned model no provider takes gives way to the default', async () => {
  const llm = h.ctx.get('llm' as never) as unknown as { resolveCallConfig: ReturnType<typeof vi.fn> }
  llm.resolveCallConfig.mockImplementation(async (value: { provider: string }) => {
    if (value.provider === 'bogus') throw new Error('unknown provider')
    return value
  })
  h.runtime.hooks.ticketPlan(() => ({ model: { provider: 'bogus', model: 'x' } }))
  const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  expect(latestAssignment(h.runtime.store.tickets.get(ticket.id)!)!.state).toBe('running')
  expect(agent(sessionId).session.append).not.toHaveBeenCalledWith('model/selection', { provider: 'bogus', model: 'x' })
  await expect(h.runtime.engine.setWorkerModel(ticket.id, { provider: 'bogus', model: 'y' }, 'x')).rejects.toThrow('unknown provider')
  await expect(h.runtime.engine.retryTicket(ticket.id, { provider: 'bogus', model: 'y' })).rejects.toThrow('unknown provider')
  expect(h.runtime.store.tickets.get(ticket.id)!.model).toEqual({ provider: 'bogus', model: 'x' })
})

it('tells plugins of reports, retries and model changes, retries on a model over HTTP, and switches the existing Session', async () => {
  const events: DomainEvent[] = []
  h.runtime.hooks.onEvent(event => { events.push(event) })
  const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  await h.runTool(sessionId, 'orchestrator_report', { state: 'progress', summary: 'Two ways.', human_action: 'Which way?',
    options: ['A', { label: 'B', description: 'Slower' }], context: 'See [the MR](https://example.com/1).' })
  expect(h.runtime.store.tickets.get(ticket.id)!.attention).toMatchObject({ options: ['A', { label: 'B', description: 'Slower' }], context: 'See [the MR](https://example.com/1).' })
  expect(events.find(event => event.type === 'assignment.reported')!.data).toMatchObject({ ticketId: ticket.id, state: 'progress', question: 'Which way?', options: ['A', 'B'] })
  await h.runTool(sessionId, 'orchestrator_report', { state: 'failed', summary: 'Limit reached.' })
  // The worker Session ran before: the retry's model reaches it through its own model choice, never DSH's default.
  const worker = agent(sessionId)
  worker.session.requestHeader = () => ({ config: { provider: 'old', model: 'one' } })
  worker.model = { current: () => ({ provider: 'old', model: 'one' }), select: vi.fn() }
  const llm = h.ctx.get('llm' as never) as unknown as { resolveCallConfig: ReturnType<typeof vi.fn> }
  llm.resolveCallConfig.mockRejectedValueOnce(new Error('unknown provider'))
  expect((await h.api('POST', `tickets/${ticket.id}/retry`, { model: { provider: 'nope', model: 'x' } })).status).not.toBe(200)
  expect(h.runtime.store.tickets.get(ticket.id)!.assignments).toHaveLength(1)
  expect(await h.api('POST', `tickets/${ticket.id}/retry`, { model: MODEL })).toEqual({ status: 200, body: { retried: true } })
  await h.runtime.idle()
  expect(h.runtime.store.tickets.get(ticket.id)!.model).toEqual(MODEL)
  await vi.waitFor(() => expect(worker.model!.select).toHaveBeenCalledWith(MODEL))
  expect(h.controller.selectModel).not.toHaveBeenCalled()
  const retried = latestAssignment(h.runtime.store.tickets.get(ticket.id)!)!.id
  expect(events.filter(event => event.type === 'ticket.model' || event.type === 'ticket.retried').map(event => event.data)).toEqual([
    { ticketId: ticket.id, model: MODEL, reason: 'retried' }, { ticketId: ticket.id, assignmentId: retried, model: MODEL }])
  // The panel's bare retry keeps working.
  await h.runTool(sessionId, 'orchestrator_report', { state: 'failed', summary: 'Again.' })
  expect(await h.api('POST', `tickets/${ticket.id}/retry`)).toEqual({ status: 200, body: { retried: true } })
})

it('sets a running worker\'s model without a new Assignment, and its Session takes it at its next step', async () => {
  const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  const worker = agent(sessionId)
  worker.model = { current: () => ({ provider: 'old', model: 'one' }), select: vi.fn() }
  expect(await h.runtime.engine.setWorkerModel(ticket.id, MODEL, 'harder than it looked')).toBe(true)
  expect(await h.runtime.engine.setWorkerModel(ticket.id, MODEL, 'again')).toBe(false)
  await vi.waitFor(() => expect(worker.model!.select).toHaveBeenCalledWith(MODEL))
  expect(h.runtime.store.tickets.get(ticket.id)).toMatchObject({ model: MODEL, assignments: [{ state: 'running' }] })
  // A Session without DSH's agent.model gets the same durable selection event.
  delete worker.model
  await h.runtime.engine.setWorkerModel(ticket.id, { provider: 'google', model: 'gemini' }, 'cheaper')
  await vi.waitFor(() => expect(worker.session.append).toHaveBeenCalledWith('model/selection', { provider: 'google', model: 'gemini' }))
})

it('lets a plugin switch a failing worker to another model, each switch going on afresh, at most three times', async () => {
  const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  const fail = (error: unknown) => { h.ctx.emit('agent/error', { agent: h.agents.get(sessionId), turn: 1, step: 1, error } as never) }
  const A = MODEL, B = { provider: 'google', model: 'gemini' }
  const verdicts = [A, A, B, A, B]
  const dispose = h.runtime.hooks.workerFailure(() => ({ switchTo: verdicts.shift()! }))
  const resumed = () => h.deliveries.mock.calls.filter(([call]) => call.sessionId === sessionId && call.text.includes('Your last turn failed'))
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    // Not a passing failure, and still the worker goes on, on the new model.
    fail(new Error('insufficient_quota'))
    expect(h.runtime.store.tickets.get(ticket.id)!.model).toEqual(A)
    await vi.advanceTimersByTimeAsync(60_000)
    // A switch to the model it has is no verdict: a passing failure goes on as such.
    for (const _ of [1, 2, 3, 4]) { fail(Object.assign(new Error('Service Unavailable'), { status: 503 })); await vi.advanceTimersByTimeAsync(60_000) }
    // Each went on with its own message, the last after the third switch, as a passing failure.
    expect(resumed()).toHaveLength(5)
    expect(h.runtime.store.tickets.get(ticket.id)!.model).toEqual(A)
  } finally { vi.useRealTimers() }
  expect(latestAssignment(h.runtime.store.tickets.get(ticket.id)!)!.report).toBeUndefined()
  dispose()
  h.runtime.hooks.workerFailure(() => 'fail')
  fail(Object.assign(new Error('Service Unavailable'), { status: 503 }))
  await vi.waitFor(() => expect(latestAssignment(h.runtime.store.tickets.get(ticket.id)!)!.report).toMatchObject({ state: 'failed' }))
})
