/**
 * Shows the questions workers ask a person (`Ticket.attention`) as one question card in the main Session's chat, through the
 * host's user-questions service, so the operator answers them there. The card holds every open question, one per ticket, and
 * waits for as long as it takes: nothing times it out. An answer reaches its worker as the operator's own message (see
 * `Engine.operatorMessage`), which wakes or resumes it; a question its worker withdrew, replaced or ended with leaves the card,
 * which is asked again with the questions still open. A question the operator answered or skipped stays off the card until a
 * restart, while its worker reads the answer; a new question from that worker is a new one.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { Ticket } from '../core/index.ts'

/** One question of a card, as the host's user-questions service takes it. */
export interface QuestionItem { id: string; question: string; header?: string; detail?: string; options?: { label: string }[] }
/** The operator's answer to one question: the options chosen and any free text. */
export interface AnswerItem { id: string; selected: string[]; custom?: string }
interface UserQuestions {
  ask(request: { questions: QuestionItem[]; agent: Agent; signal?: AbortSignal }): Promise<{ answers: AnswerItem[] }>
}
export interface QuestionsHost {
  readonly context: Context
  readonly store: { tickets: { open(): Ticket[] } }
  readonly engine: { operatorMessage(ticketId: string, text: string): unknown }
  readonly masterId: string
}
/** How long a card that could not be shown, such as while no answerer is there, waits before it is asked again. */
const RETRY_MS = 30_000

/** The issue key a ticket replies on, such as `PROJ-12` of `tracker:PROJ-12`, else undefined. */
const issueKey = (ticket: Ticket): string | undefined =>
  ticket.channels.map(channel => /^[^:]+:([A-Za-z][A-Za-z0-9_]*-\d+)$/.exec(channel.thread)?.[1]).find(Boolean)
/** The card's questions: each open ticket's open question, oldest ticket first, but those already `settled`. */
export function questionItems(tickets: Ticket[], settled: ReadonlySet<string> = new Set()): QuestionItem[] {
  return tickets.filter(ticket => ticket.attention && !ticket.ended && !settled.has(ticket.attention.id))
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
    .map(ticket => {
      const attention = ticket.attention!
      return { id: attention.id, header: issueKey(ticket) ?? ticket.title.slice(0, 40), question: attention.question,
        detail: `Ticket ${ticket.id.slice(0, 12)}: ${ticket.title}`,
        ...attention.options?.length ? { options: attention.options.map(label => ({ label })) } : {} }
    })
}
/** The operator's answer as the text the worker gets, or undefined when the operator skipped the question. */
export function answerText(answer: AnswerItem): string | undefined {
  const custom = answer.custom?.trim()
  const parts = [...answer.selected, ...custom ? [custom] : []]
  return parts.length ? parts.join('\n') : undefined
}

/** Keeps the main Session's question card in step with the workers' open questions; `sync` after a change, or on a timer. */
export class OperatorQuestions {
  private current?: { key: string; abort: AbortController }
  /** The questions the operator answered or skipped. */
  private readonly settled = new Set<string>()
  private retryAt = 0
  constructor(private readonly host: QuestionsHost) {}
  sync(): void {
    const items = questionItems(this.host.store.tickets.open(), this.settled)
    const shown = items.map(item => item.id).join('|')
    if (this.current?.key === shown) return
    this.current?.abort.abort()
    this.current = undefined
    if (!items.length || Date.now() < this.retryAt) return
    const service = this.host.context.get('userQuestions' as never) as UserQuestions | undefined
    const agent = this.host.context.agents.get(this.host.masterId as SessionId)
    if (!service || !agent) return
    const abort = new AbortController()
    const current = this.current = { key: shown, abort }
    service.ask({ questions: items, agent, signal: abort.signal }).then(answer => {
      if (this.current !== current) return
      this.current = undefined
      this.answered(items, answer.answers)
      this.sync()
    }, () => {
      if (this.current !== current) return
      this.current = undefined
      this.retryAt = Date.now() + RETRY_MS
    })
  }
  /** Hands each answer to its ticket's worker while the ticket still asks that question. */
  private answered(items: QuestionItem[], answers: AnswerItem[]): void {
    const open = new Map(this.host.store.tickets.open().flatMap(ticket => ticket.attention ? [[ticket.attention.id, ticket.id]] : []))
    for (const item of items) {
      const answer = answers.find(each => each.id === item.id)
      const text = answer && answerText(answer)
      const ticketId = open.get(item.id)
      this.settled.add(item.id)
      if (text && ticketId) {
        try { this.host.engine.operatorMessage(ticketId, text) } catch { /* A ticket a person stopped meanwhile takes nothing. */ }
      }
    }
  }
  dispose(): void { this.current?.abort.abort(); this.current = undefined }
}
