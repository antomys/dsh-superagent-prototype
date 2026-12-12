/**
 * Shows the questions workers ask a person (`Ticket.attention`) in the main Session's chat, through the host's user-questions
 * service, so the operator answers them there: one question card per open question, asked at once, so each ticket's card waits
 * on its own. Each card names its question in one line and holds the full question as markdown, with the ticket, its links
 * (issue, followed merge or pull requests), its worker's context and its latest report, and the answers offered with what each
 * means. Nothing times a card out, and a worker that asked waits (hands off) until the answer comes: `ask` has no timer, and
 * only a card that could not be shown, such as while no answerer is there, is asked again after `RETRY_MS`. An answer reaches
 * its worker as the operator's own message (see `Engine.operatorMessage`), which wakes or resumes it. A question its worker
 * withdrew, replaced or ended with takes its card away; another ticket's new question adds a card and leaves the others, with
 * the operator's unsent choices, as they are. A question the operator answered or skipped stays off until a restart, while its
 * worker reads the answer; a new question from that worker is a new one.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { latestReport, optionLabel, type ChannelRef, type Thread, type Ticket } from '../core/index.ts'

/** One question of a card, as the host's user-questions service takes it; `detail` renders as markdown. */
export interface QuestionItem { id: string; question: string; header?: string; detail?: string; options?: { label: string; description?: string }[] }
/** The operator's answer to one question: the options chosen and any free text. */
export interface AnswerItem { id: string; selected: string[]; custom?: string }
interface UserQuestions {
  ask(request: { questions: QuestionItem[]; agent: Agent; signal?: AbortSignal }): Promise<{ answers: AnswerItem[] }>
}
/** What a card's text is made of besides the ticket: Thread labels and links, a Channel's link, and the plugins' changes (H4). */
export interface QuestionSources {
  readonly threads?: { get(key: string): Thread | undefined }
  /** The URL of a ticket's conversation, such as its issue, else undefined. */
  link?(channel: ChannelRef): string | undefined
  /** A plugin's change to a card's item (see `OrchestratorHooks.questionItem`). */
  decorate?(ticket: Ticket, item: QuestionItem): QuestionItem
}
export interface QuestionsHost extends QuestionSources {
  readonly context: Context
  readonly store: { tickets: { open(): Ticket[] } }
  readonly engine: { operatorMessage(ticketId: string, text: string): unknown }
  readonly masterId: string
}
/** How long a card that could not be shown, such as while no answerer is there, waits before it is asked again. */
const RETRY_MS = 30_000
/** The longest one-line summary of a question, and of a report summary in a card. */
const SUMMARY_CHARS = 120, REPORT_CHARS = 1500

/** The issue key a ticket replies on, such as `PROJ-12` of `tracker:PROJ-12`, else undefined. */
const issueKey = (ticket: Ticket): string | undefined =>
  ticket.channels.map(channel => /^[^:]+:([A-Za-z][A-Za-z0-9_]*-\d+)$/.exec(channel.thread)?.[1]).find(Boolean)
/** A question's first line, cut to its first sentence and `SUMMARY_CHARS`. */
export function summaryLine(text: string): string {
  const line = text.trim().split('\n')[0]!.trim()
  const sentence = /^(.+?[.!?。！？])(?:\s|$)/u.exec(line)?.[1] ?? line
  return sentence.length <= SUMMARY_CHARS ? sentence : `${sentence.slice(0, SUMMARY_CHARS - 1).trimEnd()}…`
}
const cut = (text: string, limit: number): string => text.length <= limit ? text : `${text.slice(0, limit).trimEnd()}…`
/** A web link a card may carry: http or https, with nothing that would end its `<…>` destination. */
const WEB_URL = /^https?:\/\/[^\s<>]+$/i
/** Markdown text of a link label, with the characters that would end it escaped. */
const label = (text: string): string => text.replace(/[[\]\\]/g, match => `\\${match}`)
/** The links of a ticket: its conversations (an issue by its key) and the Threads it follows, such as its merge requests. */
function ticketLinks(ticket: Ticket, sources: QuestionSources): string[] {
  const links = new Map<string, string>()
  for (const channel of ticket.channels) {
    const thread = sources.threads?.get(channel.thread)
    const url = (typeof thread?.meta.url === 'string' ? thread.meta.url : undefined) || sources.link?.(channel)
    const key = /^[^:]+:([A-Za-z][A-Za-z0-9_]*-\d+)$/.exec(channel.thread)?.[1]
    if (url) links.set(url, key ?? (typeof thread?.meta.label === 'string' ? thread.meta.label : channel.thread))
  }
  for (const follow of ticket.follows ?? []) {
    const meta = sources.threads?.get(follow.thread)?.meta
    if (typeof meta?.url === 'string' && meta.url) links.set(meta.url, typeof meta.label === 'string' ? meta.label : follow.thread)
  }
  return [...links].filter(([url]) => WEB_URL.test(url)).map(([url, text]) => `[${label(text)}](<${url}>)`)
}
/** The markdown body of a ticket's question: the ticket, the full question, its worker's context, its links and latest report. */
export function questionDetail(ticket: Ticket, sources: QuestionSources = {}): string {
  const attention = ticket.attention!
  const links = ticketLinks(ticket, sources)
  const report = latestReport(ticket)
  return [`**${ticket.title}** · ticket \`${ticket.id.slice(0, 12)}\``, attention.question, attention.context ?? '',
    links.length ? `**Links:** ${links.join(' · ')}` : '',
    report ? `**Latest report** (${report.state}): ${cut(report.summary, REPORT_CHARS)}` : ''].filter(Boolean).join('\n\n')
}
/** The questions to ask: each open ticket's open question, oldest ticket first, but those already `settled`. */
export function questionItems(tickets: Ticket[], settled: ReadonlySet<string> = new Set(), sources: QuestionSources = {}): QuestionItem[] {
  return tickets.filter(ticket => ticket.attention && !ticket.ended && !settled.has(ticket.attention.id))
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
    .map(ticket => {
      const attention = ticket.attention!
      const options = attention.options?.map(option => typeof option === 'string' || !option.description
        ? { label: optionLabel(option) } : { label: option.label, description: option.description })
      const item: QuestionItem = { id: attention.id, header: issueKey(ticket) ?? ticket.title.slice(0, 40), question: summaryLine(attention.question),
        detail: questionDetail(ticket, sources), ...options?.length ? { options } : {} }
      // A plugin's change keeps the question's id, which its answer is matched by.
      return sources.decorate ? { ...sources.decorate(ticket, item), id: item.id } : item
    })
}
/** The operator's answer as the text the worker gets, or undefined when the operator skipped the question. */
export function answerText(answer: AnswerItem): string | undefined {
  const custom = answer.custom?.trim()
  const parts = [...answer.selected, ...custom ? [custom] : []]
  return parts.length ? parts.join('\n') : undefined
}

/** Keeps one question card per open question in the main Session's chat; `sync` after a change, or on a timer. */
export class OperatorQuestions {
  /** The cards being asked, by question id. */
  private readonly shown = new Map<string, AbortController>()
  /** The questions the operator answered or skipped. */
  private readonly settled = new Set<string>()
  /** When a question whose card could not be shown is asked again, by question id. */
  private readonly retryAt = new Map<string, number>()
  constructor(private readonly host: QuestionsHost) {}
  sync(): void {
    const items = questionItems(this.host.store.tickets.open(), this.settled, this.host)
    const open = new Set(items.map(item => item.id))
    for (const [id, abort] of this.shown) if (!open.has(id)) { abort.abort(); this.shown.delete(id) }
    for (const id of this.retryAt.keys()) if (!open.has(id)) this.retryAt.delete(id)
    const now = Date.now()
    const fresh = items.filter(item => !this.shown.has(item.id) && (this.retryAt.get(item.id) ?? 0) <= now)
    if (!fresh.length) return
    const service = this.host.context.get('userQuestions' as never) as UserQuestions | undefined
    const agent = this.host.context.agents.get(this.host.masterId as SessionId)
    if (!service || !agent) return
    // The newest card takes the composer seat, so the oldest question is asked last and shows first.
    for (const item of fresh.reverse()) this.ask(service, agent, item)
  }
  private ask(service: UserQuestions, agent: Agent, item: QuestionItem): void {
    const abort = new AbortController()
    this.shown.set(item.id, abort)
    this.retryAt.delete(item.id)
    const current = () => this.shown.get(item.id) === abort
    service.ask({ questions: [item], agent, signal: abort.signal }).then(answer => {
      if (!current()) return
      this.shown.delete(item.id)
      this.answered(item, answer.answers)
      this.sync()
    }, () => {
      if (!current()) return
      this.shown.delete(item.id)
      this.retryAt.set(item.id, Date.now() + RETRY_MS)
    })
  }
  /** Hands the answer to its ticket's worker while the ticket still asks that question. */
  private answered(item: QuestionItem, answers: AnswerItem[]): void {
    const ticketId = this.host.store.tickets.open().find(ticket => ticket.attention?.id === item.id)?.id
    const answer = answers.find(each => each.id === item.id)
    const text = answer && answerText(answer)
    this.settled.add(item.id)
    if (text && ticketId) {
      try { this.host.engine.operatorMessage(ticketId, text) } catch { /* A ticket a person stopped meanwhile takes nothing. */ }
    }
  }
  dispose(): void { for (const abort of this.shown.values()) abort.abort(); this.shown.clear() }
}
