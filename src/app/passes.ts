/** Coordinates periodic and on-demand orchestration passes that drive due effects and Engine evaluations. */
import { UserError, type AssessmentOutcome, type Engine, type ReceiveResult, type Trigger } from '../core/index.ts'
import type { HealthEntry } from '../infra/health.ts'
import type { Effects } from './effects.ts'

export interface PassesHost {
  readonly engine: Pick<Engine, 'receive' | 'evaluateDue' | 'decide' | 'setAside'>
  readonly effects: Pick<Effects, 'kick' | 'idle'>
  readonly health: HealthEntry
  readonly lifetime: AbortSignal
  configured(): boolean
  closing(): boolean
  /** Logs an accept a Source asked for that the Engine refused. */
  warn?(error: unknown): void
}
/**
 * What a Source accepts its own Trigger as, at once and without an Eval (see `Passes.receive`); `fallback` says what becomes
 * of a Trigger whose accept the Engine refuses: `eval` (the default) leaves it to the usual Eval, `drop` sets it aside.
 */
export type AcceptPlan = Omit<Extract<AssessmentOutcome, { kind: 'accept' }>, 'kind' | 'reason' | 'rules' | 'audit'>
  & { reason?: string; fallback?: 'eval' | 'drop' }
/** What came of a Source's accept: what the Engine did with the Trigger, the ticket it started, or why it refused. */
export interface AcceptResult { received: ReceiveResult; ticketId?: string; refused?: string }

const now = (): string => new Date().toISOString()

/**
 * Schedules and serializes orchestration passes that kick due `Effects` and advance `Engine` evaluations.
 * `Runtime` manages its lifecycle, while sources, tools, `Settings`, and HTTP routes trigger immediate passes when new work arrives or state changes.
 * Updates the runtime `HealthEntry` when a pass fails and clears the error once a subsequent pass succeeds.
 */
export class Passes {
  private timer?: ReturnType<typeof setInterval>
  private stopped = false
  private pumping?: Promise<void>
  private pumpAgain?: Promise<void>
  constructor(private readonly host: PassesHost) {}
  start(): void { if (!this.stopped) this.timer = setInterval(() => { this.request() }, 2000) }
  stop(): Promise<unknown> {
    this.stopped = true
    clearInterval(this.timer)
    return Promise.allSettled([this.pumping, this.pumpAgain])
  }
  /**
   * Store a Trigger and schedule a pass. With `accept`, a newly stored Trigger is accepted at once as a ticket through a direct
   * Eval, before the pass could start an Eval of it, so no assessment ever runs for it; the gate still applies. An accept the
   * Engine refuses, such as for a sender the Policy does not admit, is logged and, by `fallback`, leaves the Trigger to the
   * usual Eval or sets it aside with an `ignore` Decision.
   */
  receive(trigger: Trigger): ReceiveResult
  receive(trigger: Trigger, accept: AcceptPlan): AcceptResult
  receive(trigger: Trigger, accept?: AcceptPlan): ReceiveResult | AcceptResult
  receive(trigger: Trigger, accept?: AcceptPlan): ReceiveResult | AcceptResult {
    if (this.host.closing()) throw new Error('Orchestrator is stopping')
    const received = this.host.engine.receive(trigger)
    let outcome: AcceptResult = { received }
    if (received === 'stored' && accept) {
      const { reason = `Accepted by its ${trigger.source} Source`, fallback = 'eval', ...plan } = accept
      try {
        const decision = this.host.engine.decide(trigger.id, { kind: 'accept', reason, ...plan })
        outcome = { received, ...decision.ticketId ? { ticketId: decision.ticketId } : {} }
      } catch (error) {
        const refused = error instanceof UserError ? error.code : String(error)
        this.host.warn?.(error)
        outcome = { received, refused }
        if (fallback === 'drop') {
          const text = error instanceof Error ? error.message : String(error)
          try { this.host.engine.setAside(trigger.id, { code: 'acceptRefused', values: { text } }) } catch (failure) { this.host.warn?.(failure) }
        }
      }
    }
    if (received === 'stored') this.request()
    return accept ? outcome : received
  }
  request(): void {
    const { health } = this.host
    this.pump().then(() => {
      if (health.get()?.state !== 'error' || this.host.lifetime.aborted) return
      health.set({ state: 'ready', detail: 'Orchestrator is ready', at: now() })
    }, (error: unknown) => { health.set({ state: 'error', detail: `A pass failed: ${String(error)}`, at: now() }) })
  }
  /** Wait until no pass or effect that can start now is running. */
  async idle(): Promise<void> {
    for (;;) {
      await Promise.allSettled([this.pumping, this.pumpAgain])
      await this.host.effects.idle()
      if (!this.pumping && !this.pumpAgain) return
    }
  }
  /** Run one pass, coalescing concurrent callers into a single follow-up pass. */
  async pump(): Promise<void> {
    // Do not assess, dispatch, or send while waiting for setup; queued work waits for the restart that completes setup.
    if (!this.host.configured() || this.host.closing()) return
    if (!this.pumping) return this.pumping = this.pumpOnce().finally(() => { this.pumping = undefined })
    const next = () => { this.pumpAgain = undefined; return this.pump() }
    return this.pumpAgain ??= this.pumping.then(next, next)
  }
  private async pumpOnce(): Promise<void> {
    this.host.effects.kick()
    if (this.host.closing()) return
    // While processing is paused, the Engine only records the pause on active Evals so they do not expire.
    this.host.engine.evaluateDue()
  }
}
