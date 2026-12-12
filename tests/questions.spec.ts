import { describe, expect, it } from 'vitest'
import { answerText, OperatorQuestions, questionItems, summaryLine, type AnswerItem, type QuestionItem, type QuestionSources } from '../src/app/questions.ts'
import type { Ticket } from '../src/core/index.ts'

const ticket = (id: string, attention?: Ticket['attention'], extra: Partial<Ticket> = {}): Ticket => ({ id, title: `Title ${id}`,
  createdAt: `2026-01-0${id.length}T00:00:00.000Z`, channels: [{ source: 'tracker', thread: `tracker:PROJ-${id.length}`, address: {} }],
  assignments: [], ...attention ? { attention } : {}, ...extra } as unknown as Ticket)

function harness(tickets: Ticket[], sources: QuestionSources = {}) {
  const asks: { questions: QuestionItem[]; signal: AbortSignal; answer(answers: AnswerItem[]): void; fail(): void }[] = []
  const sent: [string, string][] = []
  const master = { id: 'master' }
  const context = {
    get: (name: string) => name === 'userQuestions' ? { ask: ({ questions, signal }: { questions: QuestionItem[]; signal: AbortSignal }) =>
      new Promise((resolve, reject) => { asks.push({ questions, signal, answer: answers => resolve({ answers }), fail: () => reject(new Error('NO_PROVIDER')) }) }) } : undefined,
    agents: { get: (id: string) => id === 'master' ? master : undefined },
  }
  const questions = new OperatorQuestions({ context: context as never, store: { tickets: { open: () => tickets.filter(item => !item.ended) } },
    engine: { operatorMessage: (id: string, text: string) => { sent.push([id, text]) } }, masterId: 'master', ...sources })
  const card = (id: string) => asks.find(ask => ask.questions[0]!.id === id && !ask.signal.aborted)
  return { questions, asks, sent, card, settle: () => new Promise(resolve => setTimeout(resolve, 0)) }
}

describe('operator question card', () => {
  it('names each open question in one line with its issue key, and holds the full question, ticket and options in markdown', () => {
    const items = questionItems([ticket('bb', { id: 'q2', question: 'Desktop too?', options: ['Yes', { label: 'No', description: 'Mobile only' }] }),
      ticket('a', { id: 'q1', question: 'Which name? Reports or Insights.\nThe old one is gone.' }),
      ticket('ccc'), ticket('dddd', { id: 'q4', question: 'Stopped?' }, { ended: { by: 'human' } } as never)])
    expect(items).toEqual([
      { id: 'q1', header: 'PROJ-1', question: 'Which name?', detail: '**Title a** · ticket `a`\n\nWhich name? Reports or Insights.\nThe old one is gone.' },
      { id: 'q2', header: 'PROJ-2', question: 'Desktop too?', detail: '**Title bb** · ticket `bb`\n\nDesktop too?',
        options: [{ label: 'Yes' }, { label: 'No', description: 'Mobile only' }] }])
  })
  it('cuts a long one-line question to 120 characters', () => {
    expect(summaryLine('x'.repeat(200))).toHaveLength(120)
    expect(summaryLine('  Ship it today?  We can.')).toBe('Ship it today?')
  })
  it('links the issue, the followed merge requests, the worker\'s context and its latest report, and lets plugins change the item', () => {
    const asked = ticket('a', { id: 'q1', question: 'Merge it?', context: 'CI is **green**.' }, {
      follows: [{ thread: 'gitlab:dev/svc!7', own: true }, { thread: 'gitlab:x!1', own: false }],
      assignments: [{ id: 'x', state: 'running', createdAt: '2026-01-01T00:00:00.000Z', report: { state: 'progress', summary: 'Opened the MR.', at: '2026-01-01T00:00:00.000Z' } }] } as never)
    const threads = new Map([['tracker:PROJ-1', { meta: { url: 'https://jira.example/browse/PROJ-1' } }], ['gitlab:x!1', { meta: { url: 'javascript:alert(1)' } }],
      ['gitlab:dev/svc!7', { meta: { label: 'dev/svc!7 Fix [x]', url: 'https://gitlab.example/dev/svc/-/merge_requests/7' } }]])
    const [item] = questionItems([asked], new Set(), { threads: { get: key => threads.get(key) as never },
      decorate: (_ticket, value) => ({ ...value, header: 'Plugin', id: 'changed' }) })
    expect(item).toMatchObject({ header: 'Plugin', id: 'q1' })
    expect(item!.detail).toBe(['**Title a** · ticket `a`', 'Merge it?', 'CI is **green**.',
      '**Links:** [PROJ-1](<https://jira.example/browse/PROJ-1>) · [dev/svc!7 Fix \\[x\\]](<https://gitlab.example/dev/svc/-/merge_requests/7>)',
      '**Latest report** (progress): Opened the MR.'].join('\n\n'))
  })
  it('turns an answer into the worker\'s text: the options chosen and the free text; nothing for a skip', () => {
    expect(answerText({ id: 'q', selected: ['Yes'] })).toBe('Yes')
    expect(answerText({ id: 'q', selected: ['Yes'], custom: ' and tablet ' })).toBe('Yes\nand tablet')
    expect(answerText({ id: 'q', selected: [], custom: '' })).toBeUndefined()
  })
  it('asks each open question on its own card with no timeout, leaves the others when one changes, and relays each answer', async () => {
    const tickets = [ticket('a', { id: 'q1', question: 'Which name?' }), ticket('bb', { id: 'q2', question: 'Desktop too?', options: ['Yes', 'No'] })]
    const h = harness(tickets)
    h.questions.sync(); h.questions.sync()
    // Oldest last, so it takes the composer seat first.
    expect(h.asks.map(ask => ask.questions.map(item => item.id))).toEqual([['q2'], ['q1']])
    // The worker of the second ticket answers its own question meanwhile: only its card goes.
    delete tickets[1]!.attention
    h.questions.sync()
    expect(h.asks[0]!.signal.aborted).toBe(true)
    expect(h.asks[1]!.signal.aborted).toBe(false)
    // A new question of another ticket adds a card and leaves the first one, with the operator's unsent choices, alone.
    tickets.push(ticket('ccc', { id: 'q3', question: 'Ship it?' }))
    h.questions.sync()
    expect(h.asks).toHaveLength(3)
    expect(h.card('q1')).toBe(h.asks[1])
    h.card('q1')!.answer([{ id: 'q1', selected: [], custom: 'Call it Reports.' }])
    await h.settle()
    expect(h.sent).toEqual([['a', 'Call it Reports.']])
    expect(h.asks).toHaveLength(3)
  })
  it('keeps a skipped question off the cards, and asks again later only the card that could not be shown', async () => {
    const tickets = [ticket('a', { id: 'q1', question: 'Which name?' }), ticket('bb', { id: 'q2', question: 'Desktop too?' })]
    const h = harness(tickets)
    h.questions.sync()
    h.card('q1')!.answer([{ id: 'q1', selected: [] }])
    h.card('q2')!.answer([{ id: 'q2', selected: ['Yes'] }])
    await h.settle()
    expect(h.sent).toEqual([['bb', 'Yes']])
    delete tickets[1]!.attention
    h.questions.sync()
    expect(h.asks).toHaveLength(2)
    tickets.push(ticket('ccc', { id: 'q3', question: 'Ship it?' }))
    h.questions.sync()
    expect(h.asks[2]!.questions.map(item => item.id)).toEqual(['q3'])
    h.asks[2]!.fail()
    await h.settle()
    h.questions.sync()
    expect(h.asks).toHaveLength(3)
  })
})
