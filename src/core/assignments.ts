/** What the Executor and its workers report about the Assignments that run tickets. */
import { key } from './ids.ts'
import { UserError } from './errors.ts'
import { busySinceReport, isMergeInput, latestAssignment, liveTicket, runningAssignment, tracksInputRead, unreadMergeIds, waitsForPerson } from './model.ts'
import { optionLabel } from './model.ts'
import type { AttentionOption, ReportState, Ticket } from './model.ts'
import { EnginePart, type EngineOptions } from './part.ts'
import type { Replies } from './replies.ts'
import { automatic, type Tickets } from './tickets.ts'

/** What an Assignment reports: a worker's report, or the Executor's own (`waiting` after an idle turn, `failed` after an error). */
export interface WorkerReport {
  state: ReportState
  summary: string
  /** Open question for a person: a string asks it, `null` clears an open one, and `undefined` keeps the current one. */
  question?: string | null
  /** The person's message whose request raised the question; routes the question to the channel where it was written. */
  askedBy?: string
  /** The person's question this report answers, which the worker thereby takes up; authorizes the main Session to send an answer reply. */
  answers?: string
  /** With a new `question`: the discrete answers it offers, besides a free-text one; each a label or a label with what it means. */
  options?: (string | AttentionOption)[]
  /** With a new `question`: markdown context for the person, such as findings and links. */
  context?: string
}
const RECOVERY_NOTE = 'The host restarted during this ticket. Inspect the current worktree, git history and GitHub state before continuing. Do not repeat an already completed external operation. Finish the original assignment and report its status.'

/**
 * Assignments records what the Executor and its workers report about the Assignments that run tickets: one started, Inputs
 * reached it or failed to, its worker's Session took Inputs into a step, a turn of its worker ended, a host restart
 * interrupted it, and a worker's report with its question for a person. It depends on
 * Tickets to restart or end a ticket and on Replies to withdraw a question a report replaced; the Engine routes the
 * Executor's lifecycle callbacks and its workers' reports here.
 */
export class Assignments extends EnginePart {
  constructor(options: EngineOptions, private readonly tickets: Tickets, private readonly replies: Replies) { super(options) }

  /** Marks a non-ended assignment running, queues delivery of waiting undelivered inputs on an open ticket, and emits `assignment.started`. */
  started(ticketId: string, assignmentId: string): void {
    const ticket = this.require(ticketId)
    const assignment = ticket.assignments.find(item => item.id === assignmentId)
    if (!assignment || assignment.state === 'ended') return
    assignment.state = 'running'; assignment.startedAt ??= this.now()
    ticket.updatedAt = this.now()
    this.repo.tickets.save(ticket)
    if (liveTicket(ticket) && ticket.undelivered.length) this.options.executor.deliver(ticket, assignment)
    this.emit('assignment.started', { ticketId, assignmentId })
  }
  /**
   * Marks `inputIds` delivered on the ticket's running assignment and clears any prior `delivery` failure; ignored if no
   * longer running. Its worker reads each once its Session takes it into a step (see `read`).
   */
  delivered(ticketId: string, assignmentId: string, inputIds: string[]): void {
    const ticket = this.running(ticketId, assignmentId)
    if (!ticket) return
    ticket.undelivered = ticket.undelivered.filter(id => !inputIds.includes(id)); ticket.updatedAt = this.now()
    // A merge sent before a block can finish flushing afterward. Its receipt is not a resumption of work.
    const heldMerge = waitsForPerson(ticket) && inputIds.every(id => isMergeInput(ticket.inputs.find(input => input.id === id)))
    if (!heldMerge) runningAssignment(ticket)!.deliveredAt = ticket.updatedAt
    for (const input of ticket.inputs) {
      if (tracksInputRead(input) && inputIds.includes(input.id)) { input.readAt ??= null; input.deliveredTo = assignmentId }
    }
    delete ticket.delivery
    this.repo.tickets.save(ticket)
  }
  /** Records a step taking tracked Inputs or a direct human request to the worker. */
  read(ticketId: string, inputIds: string[] | 'direct'): void {
    const ticket = this.require(ticketId)
    if (!liveTicket(ticket)) return
    let tookWork = inputIds === 'direct'
    if (inputIds !== 'direct') for (const input of ticket.inputs) {
      if (!tracksInputRead(input) || !inputIds.includes(input.id) || input.readAt) continue
      input.readAt = this.now()
      tookWork = true
    }
    const running = runningAssignment(ticket)
    if (running && tookWork) running.workingOnInput = true
    this.repo.tickets.save(ticket)
  }
  turnEnded(ticketId: string, assignmentId: string): void {
    const ticket = this.running(ticketId, assignmentId)
    if (!ticket) return
    const running = runningAssignment(ticket)!
    running.idleAt = this.now()
    delete running.workingOnInput
    this.repo.tickets.save(ticket)
  }
  deliveryFailed(ticketId: string, assignmentId: string, error: string): void {
    const ticket = this.running(ticketId, assignmentId)
    if (!ticket) return
    ticket.delivery = { error: error.slice(0, 300), at: this.now() }
    this.repo.tickets.save(ticket)
  }
  /**
   * Restarts busy or unreported work with a recovery note, including a runnable worker with an unread merge. A settled
   * worker that needs a person keeps its Assignment and its unread merge waits in the delivery queue.
   */
  interrupted(ticketId: string, assignmentId: string): void {
    const ticket = this.running(ticketId, assignmentId)
    const running = ticket && runningAssignment(ticket)
    if (!ticket || !running) return
    const report = running.report, unread = unreadMergeIds(ticket, running)
    const settled = !!report && ['waiting', 'ready', 'blocked', 'failed'].includes(report.state) && !busySinceReport(running)
    if (!settled || (unread.length && !waitsForPerson(ticket))) this.tickets.restart(ticket, running, 'hostRestarted', RECOVERY_NOTE)
    else {
      const missing = unread.filter(id => !ticket.undelivered.includes(id))
      if (missing.length) { ticket.undelivered.unshift(...missing); this.repo.tickets.save(ticket) }
      if (ticket.undelivered.length) this.options.executor.deliver(ticket, running)
    }
  }
  /**
   * Records a worker status report on an open ticket's current assignment, updating `attention`, `answers`, held automated
   * inputs, and ending the ticket when `dropped` or when `ready` with no unread merges or open followed work.
   * @throws UserError for an unknown or ended ticket, an ended assignment, a question combined with a ready result or answer,
   * or a question/answer referencing a non-human or unreached trigger.
   */
  report(ticketId: string, report: WorkerReport): Ticket {
    const ticket = this.require(ticketId)
    if (!liveTicket(ticket)) throw new UserError('ticketEnded')
    if (report.question && (report.state === 'ready' || report.answers)) throw new UserError('questionWithResult')
    if (report.askedBy && !report.question) throw new UserError('askerWithoutQuestion')
    const person = (id: string, channel: boolean) => {
      const trigger = this.repo.triggers.get(id)
      return !!trigger?.human && (!channel || !!trigger.channel) && this.reaches(ticket, trigger, false)
    }
    if (report.askedBy && !person(report.askedBy, true)) throw new UserError('notAsker')
    if (report.answers && !person(report.answers, false)) throw new UserError('notAnswerable')
    const running = runningAssignment(ticket), assignment = running ?? latestAssignment(ticket)
    if (!assignment) throw new UserError('unknownAssignment')
    if (assignment.state === 'ended') throw new UserError('assignmentEnded')
    const at = this.now(), wasWaiting = waitsForPerson(ticket)
    const previous = ticket.attention
    const ask = (question: string) => ({ id: key('attention', ticketId, question, at), question, ...(report.askedBy ? { triggerId: report.askedBy } : {}),
      ...(report.options?.length ? { options: report.options } : {}), ...(report.context ? { context: report.context } : {}) })
    // The same question asked again keeps its id, and so its card, and takes the options and context it comes with now.
    const again = report.question && previous && report.question === previous.question && (report.options?.length || report.context)
      ? { ...previous, ...report.options?.length ? { options: report.options } : {}, ...report.context ? { context: report.context } : {} } : previous
    const asked = report.question && report.question !== previous?.question ? ask(report.question) : again
    const attention = report.question === null || report.state === 'ready' ? undefined : asked
    if (attention) ticket.attention = attention
    else delete ticket.attention
    // A replaced or cleared attention question withdraws any pending unsent reply for the previous question from the outbox.
    if (previous && previous.id !== attention?.id) this.replies.withdrawAttention(previous.id)
    // A report written before the worker saw a merge is progress, not readiness for the newly queued work.
    const state = report.state === 'ready' && unreadMergeIds(ticket, running).length ? 'progress' : report.state
    assignment.report = { state, summary: report.summary, at }
    delete assignment.workingOnInput
    ticket.updatedAt = at
    if (report.answers && !ticket.answers?.includes(report.answers)) ticket.answers = [...ticket.answers ?? [], report.answers]
    if (report.answers) this.takeUp(ticketId, report.answers)
    if (state === 'blocked' || state === 'failed') {
      // Earlier acknowledgements can share this report's timestamp but cannot lift the new wait.
      delete assignment.deliveredAt
      ticket.undelivered = ticket.undelivered.filter(id => {
        const input = ticket.inputs.find(item => item.id === id)
        return !automatic(input) || isMergeInput(input)
      })
    }
    this.repo.tickets.save(ticket)
    const newQuestion = attention && attention !== previous ? { question: attention.question,
      ...attention.options?.length ? { options: attention.options.map(optionLabel) } : {} } : {}
    this.emit('assignment.reported', { ticketId, assignmentId: assignment.id, state, summary: report.summary, ...newQuestion })
    // A ticket that follows Threads ends with them: a ready report ends it only once followsDone holds, with that outcome.
    const ready = !ticket.follows?.length ? 'completed' : this.tickets.followsDone(ticket)?.outcome
    // A dropped report after a close the ticket deferred ends it as the close did, which its final notice tells.
    const outcome = state === 'dropped' ? this.tickets.followsDone(ticket)?.outcome ?? 'dropped' : state === 'ready' ? ready : undefined
    if (outcome) this.tickets.end(ticketId, 'executor', outcome, at)
    else if (wasWaiting && !waitsForPerson(ticket) && assignment.state === 'running'
      && ticket.inputs.some(input => isMergeInput(input) && ticket.undelivered.includes(input.id))) {
      this.options.executor.deliver(ticket, assignment)
    }
    return this.require(ticketId)
  }
  /** The ticket, while it is open and `assignmentId` runs it. */
  private running(ticketId: string, assignmentId: string): Ticket | undefined {
    const ticket = this.require(ticketId)
    return liveTicket(ticket) && runningAssignment(ticket)?.id === assignmentId ? ticket : undefined
  }
}
