import { describe, expect, it } from 'vitest'
import { answerText, OperatorQuestions, questionItems, type AnswerItem, type QuestionItem } from '../src/app/questions.ts'
import type { Ticket } from '../src/core/index.ts'

const ticket = (id: string, attention?: Ticket['attention'], extra: Partial<Ticket> = {}): Ticket => ({ id, title: `Title ${id}`,
  createdAt: `2026-01-0${id.length}T00:00:00.000Z`, channels: [{ source: 'tracker', thread: `tracker:PROJ-${id.length}`, address: {} }],
  ...attention ? { attention } : {}, ...extra } as unknown as Ticket)

function harness(tickets: Ticket[]) {
  const asks: { questions: QuestionItem[]; signal: AbortSignal; answer(answers: AnswerItem[]): void; fail(): void }[] = []
  const sent: [string, string][] = []
  const master = { id: 'master' }
  const context = {
    get: (name: string) => name === 'userQuestions' ? { ask: ({ questions, signal }: { questions: QuestionItem[]; signal: AbortSignal }) =>
      new Promise((resolve, reject) => { asks.push({ questions, signal, answer: answers => resolve({ answers }), fail: () => reject(new Error('NO_PROVIDER')) }) }) } : undefined,
    agents: { get: (id: string) => id === 'master' ? master : undefined },
  }
  const questions = new OperatorQuestions({ context: context as never, store: { tickets: { open: () => tickets.filter(item => !item.ended) } },
    engine: { operatorMessage: (id: string, text: string) => { sent.push([id, text]) } }, masterId: 'master' })
  return { questions, asks, sent, settle: () => new Promise(resolve => setTimeout(resolve, 0)) }
}

describe('operator question card', () => {
  it('lists every open question with its issue key, ticket and options, oldest ticket first', () => {
    const items = questionItems([ticket('bb', { id: 'q2', question: 'Desktop too?', options: ['Yes', 'No'] }), ticket('a', { id: 'q1', question: 'Which name?' }),
      ticket('ccc'), ticket('dddd', { id: 'q4', question: 'Stopped?' }, { ended: { by: 'human' } } as never)])
    expect(items).toEqual([
      { id: 'q1', header: 'PROJ-1', question: 'Which name?', detail: 'Ticket a: Title a' },
      { id: 'q2', header: 'PROJ-2', question: 'Desktop too?', detail: 'Ticket bb: Title bb', options: [{ label: 'Yes' }, { label: 'No' }] }])
  })
  it('turns an answer into the worker\'s text: the options chosen and the free text; nothing for a skip', () => {
    expect(answerText({ id: 'q', selected: ['Yes'] })).toBe('Yes')
    expect(answerText({ id: 'q', selected: ['Yes'], custom: ' and tablet ' })).toBe('Yes\nand tablet')
    expect(answerText({ id: 'q', selected: [], custom: '' })).toBeUndefined()
  })
  it('asks every open question on one card with no timeout and relays each answer as the operator\'s message', async () => {
    const tickets = [ticket('a', { id: 'q1', question: 'Which name?' }), ticket('bb', { id: 'q2', question: 'Desktop too?', options: ['Yes', 'No'] })]
    const h = harness(tickets)
    h.questions.sync(); h.questions.sync()
    expect(h.asks).toHaveLength(1)
    expect(h.asks[0]!.questions.map(item => item.id)).toEqual(['q1', 'q2'])
    // The worker of the second ticket answers its own question meanwhile: the card is asked again without it.
    delete tickets[1]!.attention
    h.questions.sync()
    expect(h.asks[0]!.signal.aborted).toBe(true)
    expect(h.asks[1]!.questions.map(item => item.id)).toEqual(['q1'])
    h.asks[1]!.answer([{ id: 'q1', selected: [], custom: 'Call it Reports.' }])
    await h.settle()
    expect(h.sent).toEqual([['a', 'Call it Reports.']])
  })
  it('keeps a skipped question off the card, and asks again later when the card could not be shown', async () => {
    const tickets = [ticket('a', { id: 'q1', question: 'Which name?' }), ticket('bb', { id: 'q2', question: 'Desktop too?' })]
    const h = harness(tickets)
    h.questions.sync()
    h.asks[0]!.answer([{ id: 'q1', selected: [] }, { id: 'q2', selected: ['Yes'] }])
    await h.settle()
    expect(h.sent).toEqual([['bb', 'Yes']])
    delete tickets[1]!.attention
    h.questions.sync()
    expect(h.asks).toHaveLength(1)
    tickets.push(ticket('ccc', { id: 'q3', question: 'Ship it?' }))
    h.questions.sync()
    expect(h.asks[1]!.questions.map(item => item.id)).toEqual(['q3'])
    h.asks[1]!.fail()
    await h.settle()
    h.questions.sync()
    expect(h.asks).toHaveLength(2)
  })
})
