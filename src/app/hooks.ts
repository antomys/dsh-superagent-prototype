/** The registry of plugin extension hooks (`OrchestratorHooks`, see src/plugin-api.ts) and how the Runtime runs them. */
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Ticket } from '../core/index.ts'
import type { AcceptOutcome, Dispose, FailureVerdict, OrchestratorHooks, PluginEvent, PluginTool, QuestionItem, TicketPlan } from '../plugin-api.ts'
import type { Trigger } from '../core/index.ts'

type Hook<F> = F extends (fn: infer H) => Dispose ? H : never
type Warn = (message: string, error: unknown) => void

/**
 * Holds the hooks plugins registered, in order, and runs them for the Runtime. A hook that throws is logged and skipped, so a
 * plugin never breaks the transaction or Executor path that runs it.
 */
export class PluginHooks implements OrchestratorHooks {
  private readonly events: Hook<OrchestratorHooks['onEvent']>[] = []
  private readonly plans: Hook<OrchestratorHooks['ticketPlan']>[] = []
  private readonly failures: Hook<OrchestratorHooks['workerFailure']>[] = []
  private readonly questions: Hook<OrchestratorHooks['questionItem']>[] = []
  private readonly toolSets: Hook<OrchestratorHooks['tools']>[] = []
  /** @param toolsChanged - called after a `tools` hook was added or removed. */
  constructor(private readonly warn: Warn = () => {}, private readonly toolsChanged: () => void = () => {}) {}
  onEvent(listener: Hook<OrchestratorHooks['onEvent']>): Dispose { return add(this.events, listener) }
  ticketPlan(fn: Hook<OrchestratorHooks['ticketPlan']>): Dispose { return add(this.plans, fn) }
  workerFailure(fn: Hook<OrchestratorHooks['workerFailure']>): Dispose { return add(this.failures, fn) }
  questionItem(fn: Hook<OrchestratorHooks['questionItem']>): Dispose { return add(this.questions, fn) }
  tools(fn: Hook<OrchestratorHooks['tools']>): Dispose {
    const dispose = add(this.toolSets, fn)
    this.toolsChanged()
    return () => { dispose(); this.toolsChanged() }
  }

  /** Tells every listener of a domain event. */
  emit(event: PluginEvent): void { for (const listener of [...this.events]) this.guard('onEvent', () => listener(event)) }
  /** The plans for a newly accepted ticket, merged field by field, later hooks winning. */
  plan(input: { ticket: Ticket; outcome: AcceptOutcome; trigger?: Trigger }): TicketPlan {
    return this.plans.reduce<TicketPlan>((plan, fn) => ({ ...plan, ...this.guard('ticketPlan', () => fn(input)) }), {})
  }
  /** The first verdict a hook gives on a failed worker turn or launch. */
  failure(input: { ticket: Ticket; assignmentId: string; error: unknown; tries: number }): FailureVerdict {
    for (const fn of [...this.failures]) {
      const verdict = this.guard('workerFailure', () => fn(input))
      if (verdict !== undefined) return verdict
    }
    return undefined
  }
  /** A question card item as every hook changed it in turn. */
  question(ticket: Ticket, item: QuestionItem): QuestionItem {
    return this.questions.reduce((current, fn) => this.guard('questionItem', () => fn(ticket, current)) ?? current, item)
  }
  /** The plugins' tools for a Session. */
  toolsFor(input: { role: 'orchestrator' | 'worker'; ticket?: Ticket; agent: Agent }): PluginTool[] {
    return this.toolSets.flatMap(fn => this.guard('tools', () => fn(input)) ?? [])
  }
  private guard<T>(hook: string, run: () => T): T | undefined {
    try { return run() } catch (error) { this.warn(`dsh-superagent: a plugin's ${hook} hook failed: %s`, error); return undefined }
  }
}
function add<T>(list: T[], item: T): Dispose {
  list.push(item)
  return () => { const at = list.indexOf(item); if (at >= 0) list.splice(at, 1) }
}
