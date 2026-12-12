/**
 * The plugin API of dsh-superagent (`dsh-superagent/plugin-api`): what a companion plugin reaches through the cordis service
 * `orchestrator` (`inject = ['orchestrator']`). The Runtime implements `OrchestratorPluginHost`: the Source host, extension
 * hooks, a typed set of Engine commands and a few Session helpers. Importing this module types `ctx.orchestrator` as it; the
 * package's main entry does not, so a plugin that declares its own structurally equal type of the service can import both.
 */
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { AssessmentOutcome, DomainEvent, Engine, Ticket, Trigger, WorkerModel } from './core/index.ts'
import type { SourceContext, SourceHost } from './sources/host.ts'

export type { DomainEvent, Ticket, Trigger, WorkerModel, AssessmentOutcome } from './core/index.ts'
export type { Health, SourceContext, SourceHost, ThreadDescription } from './sources/host.ts'
export type { SourceKind, FieldSpec, Localized, ThreadContext, SourcePolicyPart, SourceChannel } from './sources/kind.ts'
export type { Key, Family } from './kv.ts'
export { health, sourceContext } from './sources/host.ts'
export { record, family } from './kv.ts'

export type AcceptOutcome = Extract<AssessmentOutcome, { kind: 'accept' }>
/** What a Source accepts its own Trigger as (H6, `SourceContext.receive(trigger, accept)`); `kind` and a default reason are filled in. */
export type { AcceptPlan, AcceptResult } from './app/passes.ts'
/** One question of the operator's question card, as DSH's user-questions service takes it; `detail` renders as markdown. */
export interface QuestionItem { id: string; question: string; header?: string; detail?: string; options?: { label: string; description?: string }[] }
/** What a plugin may decide for a newly accepted ticket (H2). */
export interface TicketPlan {
  /** Ticket title, such as `RND-421 Aboba`. */
  title?: string
  /** Workspace directory leaf, path-safe (`[A-Za-z0-9._-]`, at most 64 characters); the Executor keeps it unique. */
  name?: string
  /** Title of the worker Session; the ticket's title when absent. */
  sessionTitle?: string
  /** Worker model of the ticket. */
  model?: WorkerModel
}
/** A tool a plugin adds to the main Session or to a worker Session (H5), registered on that agent's own scope. */
export interface PluginTool {
  name: string
  description: string
  /** A zod schema of the arguments. */
  schema: unknown
  execute(args: any, signal: AbortSignal): Promise<unknown>
}
/** What to do with a failed worker turn or launch (H3); `undefined` keeps dsh-superagent's own handling. */
export type FailureVerdict = 'retry' | 'fail' | { switchTo: WorkerModel } | undefined
/** Events a plugin follows (H1): the Engine's DomainEvents, `assignment.reported`, `ticket.retried` and `ticket.model` among them. */
export type PluginEvent = DomainEvent
export type Dispose = () => void

/** Extension hooks; each registration returns its disposer, and hooks run in registration order with their exceptions logged. */
export interface OrchestratorHooks {
  /** H1: called once the transaction of each domain event committed; a rolled-back change is never told. */
  onEvent(listener: (event: PluginEvent) => void): Dispose
  /** H2: called inside the accept transaction; synchronous. Later plans override earlier ones field by field. */
  ticketPlan(fn: (input: { ticket: Ticket; outcome: AcceptOutcome; trigger?: Trigger }) => TicketPlan | undefined): Dispose
  /** H3: the first verdict that is not `undefined` wins. */
  workerFailure(fn: (input: { ticket: Ticket; assignmentId: string; error: unknown; tries: number }) => FailureVerdict): Dispose
  /** H4: may return a changed item; runs for every item of the card. */
  questionItem(fn: (ticket: Ticket, item: QuestionItem) => QuestionItem): Dispose
  /**
   * H5: tools for a main (`orchestrator`) or worker Session, registered on its own scope after its tool limits, each refused
   * with a warning when its schema is not zod or its name is dsh-superagent's (`orchestrator_*`) or the profile's. Read when the
   * Session is decorated and again on every decorated Session whenever a `tools` hook is added or removed.
   */
  tools(fn: (input: { role: 'orchestrator' | 'worker'; ticket?: Ticket; agent: Agent }) => PluginTool[]): Dispose
}
/**
 * The Engine's commands as the service offers them: a worker model given to `retryTicket` or `setWorkerModel` is resolved with
 * its provider before it is stored, so those return a promise then (rejecting for an unknown model); `setWorkerModel` resolves
 * to whether the model changed.
 */
export type PluginEngine = Omit<Engine, 'retryTicket' | 'setWorkerModel'> & {
  retryTicket(ticketId: string, model?: WorkerModel): Ticket | Promise<Ticket>
  setWorkerModel(ticketId: string, model: WorkerModel, reason: string): Promise<boolean>
}
/** The `orchestrator` service as a plugin sees it (H0, H8). */
export interface OrchestratorPluginHost extends SourceHost {
  readonly hooks: OrchestratorHooks
  /** The main Session's id. */
  readonly masterId: string
  /** H8: the Engine commands a plugin may call; each throws (or rejects with) UserError on refusal. */
  readonly engine: Pick<PluginEngine, 'retryTicket' | 'stopTicket' | 'operatorMessage' | 'note' | 'requestStatus' | 'setWorkerModel'>
  /** Steers a message (JSON text) into the main Session's turn, once per id. */
  relay(id: string, text: string): void
  /** The worker Session id of a ticket. */
  workerSessionId(ticketId: string): string
  /** The ticket of a worker Session id, else undefined. */
  ticketOfSession(sessionId: string): string | undefined
}

declare module '@deepseek-ai/cordis' { interface Context { orchestrator: OrchestratorPluginHost } }
