/** Lifecycle, prompt/tool/skill decoration, message delivery, and budget retry tracking for orchestrator and worker DSH sessions. */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { MessageId } from '@deepseek-ai/dsh-llm'
import { scopeParentOf } from '@deepseek-ai/dsh-scope'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { dirname } from 'node:path'
import { z } from 'zod'
import { key, liveTicket, type Ticket } from '../core/index.ts'
import { mandateInstructions, ticketOfSession } from '../executor/dsh.ts'
import type { HealthEntry } from '../infra/health.ts'
import { AgentDelivery, messageId } from './delivery.ts'
import type { Effects } from './effects.ts'
import type { Variable } from './execution-environment.ts'
import { RetryHealth } from './retry-health.ts'
import type { RoleModel } from '../policy.ts'
import { applyRoleModel, initializeRoleModel, resolveRoleModel } from './role-models.ts'
import { bundledSkills } from './skill-files.ts'
import { SKILL_PREFIX, type PromptVersion, type Prompts } from './prompts.ts'
import type { Store } from './store.ts'
import { KV } from '../kv.ts'
import type { RegisterTool, Tool } from './tools/tool.ts'
import { foreignIssue, postedComment, scheduleDefaultModel, scheduleModel, workerMcpServers } from './guards.ts'

/** Host dependencies used by `Sessions`. */
export interface SessionsHost {
  /** DSH Cordis context: sessions, agents, persistence, and their events. */
  readonly context: Context
  readonly store: Pick<Store, 'tickets' | 'settings' | 'get' | 'set' | 'keys' | 'delete'>
  readonly prompts: Pick<Prompts, 'current' | 'version' | 'compose' | 'skills'>
  readonly effects: Pick<Effects, 'enqueue' | 'handle' | 'idle' | 'pending'>
  /** The `models` health entry, which reports managed sessions waiting on a model-budget retry. */
  readonly health: HealthEntry
  readonly masterId: string
  readonly lifetime: AbortSignal
  closing(): boolean
  /** Execution environment variables for `ticket`, rendered into its worker's system prompt. */
  environment(ticket: Ticket): Variable[]
  /** Tools to register on the main Session (`ticket === undefined`) or on `ticket`'s worker Session. */
  tools(agent: Agent, ticket?: Ticket): Tool[]
  /** Plugins' tools for the main Session or a worker (H5), registered after the Session's tool limits; see `Sessions.refreshPluginTools`. */
  pluginTools?(agent: Agent, ticket?: Ticket): { name: string; description: string; schema: unknown; execute(args: any, signal: AbortSignal): Promise<unknown> }[]
}

/** What a worker and its subagents work under: the ticket, and the MCP servers whose tools they may use, as read when the worker started. */
interface WorkScope { ticketId: string; servers: string[] }
/**
 * What Sessions registered for an agent it decorated: the releases of its prompt section, tools and skill scope, the scope
 * its skills are registered in, and the skills of one prompt revision; its work scope, when it is a worker or a worker's
 * subagent, whose binding then holds only its tool limits.
 */
interface SessionBinding { disposers: (() => void)[]; scope?: Context; work?: WorkScope; skills?: { revision: number; dispose: () => void }; subagent?: true
  /** The names of dsh-superagent's own tools on the agent, and the releases of the plugins' tools, once it is decorated. */
  own?: Set<string>; plugin?: (() => void)[] }

/** The agent presets Executor Sessions and the main Session are created with, which the bundle's patch defines. */
export const WORKER_PRESET = 'dsh-superagent-worker', ROUTER_PRESET = 'dsh-superagent-router'
declare module '@deepseek-ai/cordis' {
  interface Events {
    /** DSH's agent preset registry selected `agentPreset` for a Session. */
    'agent-preset/selected'(sessionId: string, agentPreset: string): void
  }
}
/**
 * The read-only tools of dsh-atlassian-plugin, when it is installed and signed in, so a worker or the main Session reads a
 * Jira issue with comments, links and linked Confluence pages.
 */
const READ_ATLASSIAN_TOOLS = ['getJiraIssue', 'searchJiraIssuesUsingJql', 'getJiraIssueRemoteIssueLinks', 'getConfluencePage',
  'getConfluencePageFooterComments', 'searchConfluenceUsingCql', 'getAccessibleAtlassianResources', 'lookupJiraAccountId',
  'getJiraProjectIssueTypesMetadata', 'getTransitionsForJiraIssue']
  .map(tool => `mcp__atlassian__${tool}`)
/**
 * The writing tools of dsh-atlassian-plugin, which act as the person signed in to it: a worker publishes a Confluence page its
 * issue asks for, creates a Jira issue the operator asks for, and comments on or moves its own issue (operator choice; the
 * Jira skill bounds where and when). Only workers get them, never the main Session. A guard refuses a comment or a move on an
 * issue other than the ticket's own (see `foreignIssue`); none edits an issue.
 */
const WRITE_ATLASSIAN_TOOLS = ['createConfluencePage', 'updateConfluencePage', 'createJiraIssue', 'transitionJiraIssue', 'addCommentToJiraIssue']
  .map(tool => `mcp__atlassian__${tool}`)
/**
 * The read-only tools of dsh-gitlab-plugin, when it is installed, so a worker or the main Session reads a merge request's head,
 * approvals, review threads, pipeline and job logs without `glab`. `gitlab_review` (comments, replies, resolves, approvals) and
 * `gitlab_present` are left out: an Executor Session replies through its own account wrapper, and the main Session never writes.
 */
const READ_GITLAB_TOOLS = ['gitlab_read', 'gitlab_get_merge_request', 'gitlab_get_job_log', 'gitlab_list_merge_requests']
/**
 * The DSH tools an Executor Session works with: files, search, the shell and its jobs, the web, skills, its todo list and
 * subagents, `antigravity_delegate` and the Gemini subagent tools `gemini_neon` and `gemini_hydrogen` (Antigravity CLI over ACP)
 * when the profile has them, and the tools of the MCP servers in `browser-tools.json`. It gets no other tool the profile has, whenever it was registered: none that asks or shows a person something,
 * changes the profile, schedules work or starts goals outside the worker slots, the pause and a person's hold, starts or
 * messages other Sessions, or edits documents.
 */
const WORK_TOOLS = ['read', 'write', 'edit', 'read_image', 'glob', 'grep', 'bash', 'pwsh', 'job_output', 'job_list', 'job_kill', 'web_search',
  'web_fetch', 'skill', 'todo_write', 'subagent', 'list_subagent_models', 'send_message', 'list_agents', 'interrupt_agent',
  'antigravity_delegate', 'gemini_neon', 'gemini_hydrogen', ...READ_ATLASSIAN_TOOLS, ...WRITE_ATLASSIAN_TOOLS, ...READ_GITLAB_TOOLS]
/**
 * The DSH tools the main Session works with: skills, reading, the shell and its jobs, delegation to subagents and schedules
 * (operator choice, see cordis.patch.yml), and the read-only Atlassian and GitLab tools. `wait_agent` is left out: what the
 * main Session waits for comes to it by itself (see NO_WAIT).
 */
const MAIN_TOOLS = ['skill', 'bash', 'read', 'read_image', 'job_output', 'job_list', 'job_kill',
  'subagent', 'list_subagent_models', 'send_message', 'list_agents', 'interrupt_agent',
  'schedule_create', 'schedule_edit', 'schedule_list', 'schedule_view', ...READ_ATLASSIAN_TOOLS, ...READ_GITLAB_TOOLS]
/** What the main Session is told when it would wait: what it waits for comes to it, and a waiting step holds back the next. */
const NO_WAIT = 'Reports, follow_up notices, new candidates and a background job\'s end with its output arrive by themselves as messages; '
  + 'end the turn instead of waiting for them.'
/** What a main Session under `standard` is told when its command would wait the shell's default. */
const DEFAULT_WAIT = 'This shell waits up to 60 seconds by default: pass timeoutMs of at most 30000, or run_in_background, '
  + 'as a waiting step holds back new candidates.'
/** `sleep` at a command position: the start, after ; & | ( { ! ` or a newline, or after a keyword or a command that runs it. */
const SLEEP = /(?:^|[;&|({!`\n]|\b(?:do|then|else|elif|if|while|until|time|exec|nohup|command|env)\s)\s*(?:\S*\/)?sleep\b/
/**
 * The main Session's guard: it refuses a bash command that runs sleep or asks to hold the step longer than 30 seconds, and a
 * job wait longer than 5 seconds. Under `standard`, as a main Session created before the router preset runs, the shell holds
 * a command 60 seconds and a job wait lasts 30 seconds by default, so a command needs a timeout or the background, and a
 * job wait its timeout; the router preset ends both after 5 seconds.
 */
function noWait({ name, arguments: input }: { name: string; arguments: unknown }, routed: () => boolean): string | undefined {
  const args = (input ?? {}) as { command?: unknown; timeoutMs?: unknown; run_in_background?: unknown; wait?: unknown; timeout_ms?: unknown }
  if (name === 'bash') {
    const sleeps = typeof args.command === 'string' && SLEEP.test(args.command)
    if (sleeps || typeof args.timeoutMs === 'number' && args.timeoutMs > 30_000) return NO_WAIT
    if (args.timeoutMs === undefined && args.run_in_background !== true && !routed()) return DEFAULT_WAIT
  }
  if (name === 'job_output' && args.wait === true && (typeof args.timeout_ms === 'number' ? args.timeout_ms > 5_000 : !routed())) return NO_WAIT
  return undefined
}

/**
 * Creates and decorates orchestrator and worker DSH `Agent` sessions with role models, system prompt sections from `Prompts`, runtime skills, and restricted tool sets.
 * `Runtime`, `DshExecutor`, `MasterAssessor`, `Settings`, and management routes/tools use it to ensure sessions, deliver deduplicated messages via `AgentDelivery`, and process ordered `relay` and `notice` effects.
 * Feeds session events into `RetryHealth` to report model budget waits on the `models` `HealthEntry`, and durably records which prompt revisions each session has worked under in `Store` (`KV.sessions.prompts`) to authorize prompt version reads.
 */
export class Sessions {
  private readonly agentDelivery: AgentDelivery
  /** Decorated agents mapped to their registered disposers and skill scope until the agent is disposed or `Sessions.dispose()` runs. */
  private readonly bindings = new Map<Agent, SessionBinding>()
  private readonly retryHealth = new RetryHealth()
  private readonly ctx: Context
  /** Registers ordered `relay` and `notice` effect handlers that deliver to the main Session. */
  constructor(private readonly host: SessionsHost) {
    this.ctx = host.context
    this.agentDelivery = new AgentDelivery(host.context)
    // Deliver relays and notices to the main Session in the order they were queued.
    host.effects.handle('relay', ({ text }, requestId) => this.prompt(host.masterId, requestId, text, 'steer'), { ordered: true })
    host.effects.handle('notice', ({ value, summary }, name) => this.inject(name, value, summary), { ordered: true })
  }
  /** Subscribes to host agent and session events so newly created sessions are decorated and model-budget retries are reflected in health. Call once at startup. */
  install(): void {
    const ctx = this.ctx
    ctx.on('agent/disposed', ({ agent }) => {
      this.release(agent)
      this.retryHealth.clear(agent.id); this.updateModelHealth()
    })
    ctx.on('session/event', (session, event) => {
      const agent = ctx.agents.get(session.id)
      const binding = agent && agent.session === session ? this.bindings.get(agent) : undefined
      if (!agent || !binding || binding.subagent) return
      this.retryHealth.observe(agent.id, event)
      this.updateModelHealth()
    })
    ctx.on('agent/created', async ({ agent }) => { await this.decorate(agent); return undefined })
    // Opening a Session in DSH's Web UI before its first turn may select the default preset for it: select ours again. After
    // its first turn DSH refuses any selection, which leaves it as it is.
    ctx.inject(['agentPresets'], child => {
      child.on('agent-preset/selected', (sessionId, preset) => {
        const ticketId = ticketOfSession(sessionId), agent = ctx.agents.get(sessionId as SessionId)
        const ours = sessionId === this.host.masterId ? ROUTER_PRESET : ticketId && this.host.store.tickets.get(ticketId) ? WORKER_PRESET : undefined
        if (!ours || preset === ours || !agent) return
        const presets = child.get('agentPresets') as { select(agent: Agent, preset: string): Promise<string> }
        presets.select(agent, ours).catch(() => {})
      })
    })
    ctx.on('agent/status', ({ agent, status }) => {
      if (status === 'idle' && !this.host.closing()) { this.retryHealth.clear(agent.id); this.updateModelHealth() }
    })
  }
  /** Resolves or creates session `id` in workspace `cwd`, initializes its role model, decorates it with prompts/skills/tools, sets `danger-full-access` permissions, and renames it to `title`. */
  async ensure(id: string, cwd: string, title: string, role: 'orchestrator' | 'worker', model?: RoleModel): Promise<Agent> {
    return this.serial(id, () => this.ensureNow(id, cwd, title, role, model))
  }
  /** Runs work on one Session id one after another, so two never both create it or switch its model. */
  private async serial<T>(id: string, work: () => Promise<T>): Promise<T> {
    const run = (this.ensuring.get(id) ?? Promise.resolve()).catch(() => {}).then(work)
    this.ensuring.set(id, run)
    try { return await run } finally { if (this.ensuring.get(id) === run) this.ensuring.delete(id) }
  }
  private readonly ensuring = new Map<string, Promise<unknown>>()
  /** Whether Session `id` was created under a stale archived id whose entry `ensure` still has to clear. */
  recovering(id: string): boolean { return !!this.host.store.get(KV.sessions.unarchive(id)) }
  private async ensureNow(id: string, cwd: string, title: string, role: 'orchestrator' | 'worker', model?: RoleModel): Promise<Agent> {
    const ctx = this.ctx
    const registry = ctx.workspaceRegistry, store = this.host.store
    let result = await ctx.sessionController.resolveAgent(id as SessionId)
    if ('error' in result && result.error.code === 'session/not-found') {
      // A deleted Session's id may still be archived, and the archive gate would end every step of a new Session under it.
      // Noted before the create, so an entry added meanwhile by a person stays, and kept until it is cleared.
      if (registry.archivedSessionIds?.includes(id as SessionId)) store.set(KV.sessions.unarchive(id), true)
      const workspace = await registry.create(cwd)
      // A Session keeps the preset it was created with, one of the bundle's own (cordis.patch.yml).
      const created = await ctx.sessionController.create({ sessionId: id as SessionId, workspaceId: workspace.id,
        agentPreset: role === 'worker' ? WORKER_PRESET : ROUTER_PRESET })
      // DSH creates the Session under another id when someone took the named one meanwhile.
      if (created.sessionId !== id) { store.delete(KV.sessions.unarchive(id)); throw new Error(`DSH created Session ${created.sessionId} instead of ${id}`) }
      result = await ctx.sessionController.resolveAgent(id as SessionId)
    }
    if (!('error' in result) && store.get(KV.sessions.unarchive(id))) {
      await registry.unarchiveSession(id as SessionId)
      store.delete(KV.sessions.unarchive(id))
    }
    if ('error' in result) throw result.error
    const settings = this.host.store.settings()
    // A ticket's model no provider takes now, such as one a plugin planned, gives way to the executor setting.
    const usable = role === 'worker' && model ? await resolveRoleModel(ctx, model).then(() => model, (error: unknown) => {
      this.ctx.logger.warn('dsh-superagent: worker model %s/%s of Session %s is unavailable, using the default: %s', model.provider, model.model, id, String(error))
      return undefined
    }) : undefined
    const seeded = await initializeRoleModel(ctx, result.agent, role === 'orchestrator' ? settings.eval.model : usable ?? settings.executor.model)
    // A worker Session that exists already, such as one a retry relaunches on another model, switches to the ticket's model.
    if (!seeded && usable) await applyRoleModel(ctx, result.agent, usable)
    await this.decorate(result.agent)
    ctx.permissionPresets.set(result.agent.session, 'danger-full-access')
    await ctx.sessionController.rename({ sessionId: id as SessionId, title })
    return result.agent
  }
  /**
   * Switch a loaded Session to `model` from its next step (see `applyRoleModel`); one not loaded takes it at its next `ensure`.
   * @returns whether it switched.
   */
  async switchModel(sessionId: string, model: RoleModel): Promise<boolean> {
    // Switches run one after another, and one a later change of the ticket's model overtook while it resolved does nothing.
    const ticketId = ticketOfSession(sessionId)
    const still = () => ticketId === undefined || JSON.stringify(this.host.store.tickets.get(ticketId)?.model) === JSON.stringify(model)
    return this.serial(sessionId, async () => {
      const agent = this.ctx.agents.get(sessionId as SessionId)
      return !!agent && still() && await applyRoleModel(this.ctx, agent, model, still)
    })
  }
  /** Returns whether `sessionId` already holds the message delivered under `requestId`, or `false` if the session does not exist. */
  async holds(sessionId: string, requestId: string): Promise<boolean> {
    const result = await this.ctx.sessionController.resolveAgent(sessionId as SessionId)
    return !('error' in result) && await this.agentDelivery.holds(result.agent, key(requestId))
  }
  /** Deliver a message once per request id: to the next turn, the current one, or `inject`ed with its label without waking the agent. */
  async prompt(sessionId: string, requestId: string, text: string, mode: 'queue' | 'steer' | { inject: string }, authorize?: () => void,
    accepted?: (inHistory: boolean) => void): Promise<void> {
    const result = await this.ctx.sessionController.resolveAgent(sessionId as SessionId)
    if ('error' in result) throw result.error
    await this.agentDelivery.send(result.agent, key(requestId), text, mode, this.host.lifetime, authorize, accepted)
  }
  /** The id of the message `prompt` delivers under `requestId`, which DSH's inbox events name it by. */
  promptedId(requestId: string): MessageId { return messageId(key(requestId)) }
  /** Enqueues a steering relay to the main Session; relays are durable and retried by `Effects` until delivered, at most once per `requestId`. */
  relay(requestId: string, text: string): void { this.host.effects.enqueue('relay', requestId, { text }) }
  /** Enqueues a durable background notice for injection into the main Session; a new notice with the same `name` replaces a still-waiting notice of that `name`. */
  notify(name: string, value: Record<string, unknown>, summary: string): void { this.host.effects.enqueue('notice', name, { value, summary }) }
  /** Waits for currently runnable `notice` effects to settle and returns `'injected'` if notice `name` has reached the main Session or `'pending'` if it is still queued. */
  async delivery(name: string): Promise<'injected' | 'pending'> {
    await this.host.effects.idle('notice')
    return this.host.effects.pending('notice', name) ? 'pending' : 'injected'
  }
  /** Injects a notice into the main Session without waking it; no-op if the main Session does not exist yet. */
  private async inject(name: string, value: Record<string, unknown>, summary: string): Promise<void> {
    const resolved = await this.ctx.sessionController.resolveAgent(this.host.masterId as SessionId)
    if ('error' in resolved) return
    // Deduplicate by notice name and payload hash so retries are idempotent while updated payloads still deliver.
    const text = JSON.stringify(value)
    await this.agentDelivery.send(resolved.agent, `notice:${name}:${key(text)}`, text, { inject: summary }, this.host.lifetime)
  }
  /** Returns the current prompt revision, the active prompt revision of each loaded Session, and whether the main Session still has a pending `'prompts'` notice. */
  status() {
    const { store, prompts, effects } = this.host
    const sessions = store.keys(KV.sessions.prompts).flatMap(name => {
      const sessionId = name.slice(KV.sessions.prompts.prefix.length), revision = store.get(name)?.at(-1)
      return this.ctx.agents.get(sessionId as SessionId) && revision !== undefined ? [{ sessionId, revision }] : []
    })
    return { revision: prompts.current().revision, sessions, notificationPending: effects.pending('notice', 'prompts') }
  }
  /** Returns the prompt version a Session runs under (the one bound on its latest model request, or the current version). */
  promptVersion(sessionId: string): PromptVersion {
    const revision = this.host.store.get(KV.sessions.prompts(sessionId))?.at(-1)
    return revision === undefined ? this.host.prompts.current() : this.host.prompts.version(revision)
  }
  /** Whether a Session is authorized to read `revision` (its active revision or any revision it previously ran under). */
  mayRead(sessionId: string, revision: number): boolean {
    return revision === this.promptVersion(sessionId).revision || (this.host.store.get(KV.sessions.prompts(sessionId)) ?? []).includes(revision)
  }
  /**
   * Returns a tool registrar for `agent` that renders tool output as JSON text and attaches `output.image` as an image when
   * present; each registration returns its release.
   */
  private registerTool(agent: Agent): RegisterTool {
    return (name, description, schema, execute) => {
      return agent.ctx.tools.register({ name, description, parameters: z.toJSONSchema(schema),
        output: { schema: { type: 'object', additionalProperties: true }, render: (_args, value) => {
          const text = { type: 'text' as const, text: JSON.stringify(value) }
          const image = value && typeof value === 'object' && 'image' in value ? (value as { image: never }).image : undefined
          return image ? [text, { type: 'image' as const, attachment: image }] : [text]
        } },
        execute: (args, execution) => execute(schema.parse(args), execution.signal) })
    }
  }
  /** Returns `sessionId`'s active model-budget retry state (`{ model_retry }`) for status listings, or `{}` when not waiting on one. */
  modelRetry(sessionId: string | undefined) {
    const retry = sessionId ? this.retryHealth.get(sessionId) : undefined
    return retry ? { model_retry: retry } : {}
  }
  private updateModelHealth(): void {
    const retries = this.retryHealth.list()
    this.host.health.set(retries.length
      ? { state: 'error', detail: retries.slice(0, 5).map(item => `${item.sessionId}: ${item.provider} is over its model budget; retried ${item.attempts} times, waiting since ${item.since}; the model and retry policy are unchanged`).join('; ') + (retries.length > 5 ? `; ${retries.length - 5} more Sessions` : ''), at: retries.at(-1)!.lastAt }
      : { state: 'ready', detail: 'No managed Session is waiting on a model budget retry' })
  }
  private ticketOf(agent: Agent): Ticket | undefined {
    const ticketId = ticketOfSession(agent.id)
    return ticketId === undefined ? undefined : this.host.store.tickets.get(ticketId)
  }
  private async decorate(agent: Agent): Promise<void> {
    if (this.bindings.has(agent)) return
    const host = this.host
    const master = agent.id === host.masterId
    const ticket = master ? undefined : this.ticketOf(agent)
    if (!master && !ticket) { this.limitSubagent(agent); return }
    const binding: SessionBinding = { disposers: [] }
    this.bindings.set(agent, binding)
    this.retryHealth.restore(agent.id, agent.session.snapshotEvents())
    if (agent.status === 'idle') this.retryHealth.clear(agent.id)
    this.updateModelHealth()
    // Disable variable interpolation so literal ${{ ... }} expressions in team prompts are preserved.
    binding.disposers.push(agent.ctx.systemPrompt.section({ name: 'dsh-superagent-policy', order: 9999, interpolate: false, text: context => {
      const version = this.promptFor(agent, context.signal !== undefined)
      const current = ticket && host.store.tickets.get(ticket.id)
      const composed = host.prompts.compose(version.config, master ? 'orchestrator' : 'worker', current ? host.environment(current) : undefined)
      return `[dsh-superagent prompt revision ${version.revision}]\n${composed}\n${current ? mandateInstructions(current.mandate) : ''}`
    }, ...(master ? { complete: true } : {}) }))
    // A recreated skill scope (e.g. after the skills service restarts) starts empty, so reset `binding.skills` before rebinding.
    const skillScope = agent.ctx.inject(['skills'], scope => {
      binding.scope = scope
      binding.skills = undefined
      this.bindSkills(binding, host.prompts.current())
    })
    binding.disposers.push(() => { skillScope.dispose().catch((error: unknown) => { this.ctx.logger.warn('dsh-superagent could not release a skill scope: %s', String(error)) }) })
    await skillScope
    // Bail out if the agent was disposed while awaiting the skill scope.
    if (this.bindings.get(agent) !== binding) return
    const register = this.registerTool(agent)
    const own = host.tools(agent, ticket)
    for (const tool of own) binding.disposers.push(register(tool.name, tool.description, tool.schema, tool.execute))
    binding.own = new Set(own.map(tool => tool.name))
    if (master) {
      // Only tools the profile has can be named; its own tools, such as a local subagent tool, are not masked anyway.
      const parent = scopeParentOf(agent)
      binding.disposers.push(agent.ctx.tools.restrict({ allow: MAIN_TOOLS.filter(name => agent.ctx.tools.get(name, parent)) }),
        agent.ctx.tools.guard(execution => noWait(execution, () => this.routed(agent))
          ?? scheduleModel(execution, scheduleDefaultModel(), this.scheduleAcceptsModel(agent))))
    } else {
      // An Executor Session keeps the profile's work tools it has, which DSH requires to be known; its own tools are not masked.
      binding.work = { ticketId: ticket!.id, servers: workerMcpServers() }
      binding.disposers.push(...this.workOnly(agent, binding.work))
    }
    // The plugins' tools come last, under the limits and guards already in place, so a failing one leaves them standing.
    this.pluginTools(agent, binding)
  }
  /** Registers the plugins' tools on every decorated main or worker Session again, such as after a plugin added or removed some. */
  refreshPluginTools(): void {
    for (const [agent, binding] of this.bindings) if (binding.own) this.pluginTools(agent, binding)
  }
  /**
   * Replaces the plugins' tools on a decorated Session (H5): each in its own try, refused, with a warning, when its schema is not a
   * zod schema or its name is dsh-superagent's (`orchestrator_*` or one of the Session's own tools) or one the profile has.
   */
  private pluginTools(agent: Agent, binding: SessionBinding): void {
    const warn = (text: string, ...values: unknown[]) => { this.ctx.logger.warn(`dsh-superagent: ${text}`, ...values) }
    for (const dispose of binding.plugin?.splice(0).reverse() ?? []) {
      try { dispose() } catch (error) { warn('could not release a plugin tool: %s', String(error)) }
    }
    if (!this.host.pluginTools || !binding.own) return
    const ticket = agent.id === this.host.masterId ? undefined : this.ticketOf(agent)
    const register = this.registerTool(agent), parent = scopeParentOf(agent)
    const taken = new Set(binding.own), plugin: (() => void)[] = binding.plugin = []
    for (const tool of this.host.pluginTools(agent, ticket)) {
      const refused = !(tool.schema instanceof z.ZodType) ? 'its schema is not a zod schema'
        : tool.name.startsWith('orchestrator_') || taken.has(tool.name) || agent.ctx.tools.get(tool.name, parent) ? 'its name is taken' : undefined
      if (refused) { warn('refused plugin tool %s on Session %s: %s', tool.name, agent.id, refused); continue }
      try { plugin.push(register(tool.name, tool.description, tool.schema as z.ZodType, (args, signal) => tool.execute(args, signal))); taken.add(tool.name) }
      catch (error) { warn('could not register plugin tool %s on Session %s: %s', tool.name, agent.id, String(error)) }
    }
  }
  /** Whether the main Session's `schedule_create` has a `model` parameter, which a DSH with schedule models adds. */
  private scheduleAcceptsModel(agent: Agent): boolean {
    const tool = agent.ctx.tools.get('schedule_create', scopeParentOf(agent)) as { parameters?: Record<string, unknown> & { properties?: Record<string, unknown> } } | undefined
    // The parameters are a JSON Schema, or the bare property map the tool was defined with.
    return !!(tool?.parameters?.properties?.model ?? tool?.parameters?.model)
  }
  /**
   * Whether a Session runs the router preset: as DSH's preset registry last selected it, read through the session projection
   * on a DSH whose registry has no `presetForSession`, else as it was created; `standard`, the safer caps, when unreadable.
   */
  private routed(agent: Agent): boolean {
    try {
      const presets = this.ctx.get('agentPresets') as { presetForSession?: (session: Agent['session']) => string | null } | undefined
      const projections = this.ctx.get('sessionProjections') as { stateOf?: (session: Agent['session'], key: string) => unknown } | undefined
      const selected = typeof presets?.presetForSession === 'function' ? presets.presetForSession(agent.session)
        : projections?.stateOf?.(agent.session, 'agentPreset')
      return (selected ?? agent.session.header.agentPreset) === ROUTER_PRESET
    } catch { return false }
  }
  /**
   * An Executor Session's tools: only the profile's work tools, which DSH requires to be known, and none once its ticket
   * ended. A failed or blocked worker keeps its tools, so a person may continue it in its Session; only automated input waits
   * (see the executor). Read inherited tools through the parent scope, which includes the preset's tools. The global view
   * misses preset tools; the agent's own view also includes local tools such as subagent, which restrict refuses to name.
   */
  private workOnly(agent: Agent, work: WorkScope): (() => void)[] {
    const store = this.host.store
    const parent = scopeParentOf(agent)
    // This agent's own work tools at its start, by its own preset: a tool the profile registers later is never added.
    const start = WORK_TOOLS.filter(name => agent.ctx.tools.get(name, parent))
    // `definitions` lists the visible tools without copying their schemas, which `schemas` does on every call; a DSH before it has `schemas` only.
    const registry = agent.ctx.tools as unknown as Record<'definitions' | 'schemas', ((scope: unknown) => readonly { name: string }[]) | undefined>
    const visibleNames = () => (registry.definitions ? registry.definitions(parent) : registry.schemas!(parent)).map(tool => tool.name)
    // Public MCP names are never parsed by DSH and carry no owner, so a tool belongs to the longest name of a server that exists
    // now (read at each computation, as servers come and go) prefixing it: a listed server does not get the tools of another
    // whose name extends its own.
    const names = () => {
      if (!work.servers.length) return start
      const visible = visibleNames(), seen = new Set(visible)
      const existing = ((this.ctx.get('mcpManager') as { list?: () => { name: string }[] } | undefined)?.list?.() ?? []).map(server => server.name)
      const ranked = [...new Set([...work.servers, ...existing])].sort((a, b) => b.length - a.length)
      const owner = (name: string) => ranked.find(server => name.startsWith(`mcp__${server}__`))
      return [...start.filter(name => seen.has(name)), ...visible.filter(name => work.servers.includes(owner(name)!))]
    }
    let allow = names()
    let lift = agent.ctx.tools.restrict({ allow })
    let busy = false
    // A server may connect after the worker started: renew the restriction when the registry changes (lifting one changes it too).
    // The new restriction goes in first, so the worker is never unrestricted; DSH intersects them, and the old one is then lifted.
    const renew = () => {
      if (busy) return
      busy = true
      try {
        const next = names()
        if (next.join() !== allow.join()) {
          const old = lift
          lift = agent.ctx.tools.restrict({ allow: next }); allow = next
          old()
        }
      } catch (error) { this.ctx.logger.warn('dsh-superagent could not renew a worker\'s tools: %s', String(error)) } finally { busy = false }
    }
    const stop = work.servers.length ? agent.ctx.on('tools/change', renew) : () => {}
    return [() => { stop(); lift() }, agent.ctx.tools.guard(execution => {
      const current = store.tickets.get(work.ticketId)
      if (!current || !liveTicket(current)) return 'Ticket ended; new work needs a new authorized ticket'
      const jira = store.settings().sources.jira?.config as { cloudId?: string; site?: string } | undefined
      return foreignIssue(current, execution, jira?.cloudId || jira?.site || '')
    }),
    // A worker comments as the person the deployment acts as; recording the comment keeps the Jira Source from reading it back
    // as that person's message, on whichever issue it was posted (see `pollComments`). The marker names the site the call
    // targeted, which the guard held to the Source's site, not the site the settings name by the time the call returns.
    agent.ctx.on('tools/result', (execution, result) => {
      const id = postedComment(execution, result), site = (execution.arguments as { cloudId?: unknown } | null)?.cloudId
      if (id && typeof site === 'string') store.set(KV.jira.worker(site, id), true)
    })]
  }
  /**
   * A subagent of an Executor Session, or of one of its subagents, at any depth, which runs under DSH's `standard` preset with
   * the worker's permissions, gets the same work tools as the worker, and none once the worker's ticket ended. Any other agent is
   * left as it is.
   */
  private limitSubagent(agent: Agent): void {
    const work = this.workOf(agent.session.header.parentSession)
    if (!work || !this.host.store.tickets.get(work.ticketId)) return
    this.bindings.set(agent, { disposers: this.workOnly(agent, work), work, subagent: true })
  }
  /** The work scope of a worker or of a subagent in it, found up the parents, which are loaded while their subagents run. */
  private workOf(session: SessionId | undefined): WorkScope | undefined {
    const seen = new Set<SessionId>()
    while (session !== undefined && !seen.has(session)) {
      seen.add(session)
      const agent = this.ctx.agents.get(session)
      const bound = agent && this.bindings.get(agent)?.work
      if (bound) return bound
      const ticketId = ticketOfSession(session)
      if (ticketId !== undefined) return { ticketId, servers: workerMcpServers() }
      session = agent?.session.header.parentSession
    }
  }
  /** Register the skills of a prompt version in the agent's skill scope, in place of an earlier version's. */
  private bindSkills(binding: SessionBinding, version: PromptVersion): void {
    const { scope, skills: previous } = binding
    if (!scope || previous?.revision === version.revision) return
    previous?.dispose()
    const disposers: (() => void)[] = []
    for (const [name, content] of this.host.prompts.skills(version.config)) {
      const bundled = name === 'feishu' || name === 'github' ? bundledSkills[name] : undefined
      const body = version.config.skills[name] ?? ''
      const description = bundled?.description ?? (body.replace(/\s+/g, ' ').slice(0, 120) || 'Custom dsh-superagent operational skill.')
      disposers.push(scope.skills.register({ name: `${SKILL_PREFIX}${name}`, description, content, source: 'runtime',
        ...(bundled ? { resourceBase: { kind: 'directory' as const, path: dirname(bundled.path) } } : {}) }))
    }
    binding.skills = { revision: version.revision, dispose: () => { disposers.forEach(dispose => dispose()) } }
  }
  /** Return the current prompt version, updating the agent's skills and recording the revision in Store when bound to a model request. */
  private promptFor(agent: Agent, bind: boolean): PromptVersion {
    const version = this.host.prompts.current()
    if (!bind) return version
    const binding = this.bindings.get(agent)
    if (binding) this.bindSkills(binding, version)
    const { store } = this.host
    const revisions = store.get(KV.sessions.prompts(agent.id)) ?? []
    const bound = [...revisions.filter(revision => revision !== version.revision), version.revision]
    if (revisions.at(-1) !== version.revision) store.set(KV.sessions.prompts(agent.id), bound)
    return version
  }
  /** Releases registrations for `agent` in reverse order (LIFO); disposing its skill scope releases its skills as well. */
  private release(agent: Agent): void {
    const binding = this.bindings.get(agent)
    if (!binding) return
    this.bindings.delete(agent)
    binding.skills?.dispose()
    for (const dispose of binding.plugin?.splice(0) ?? []) binding.disposers.push(dispose)
    for (const dispose of binding.disposers.splice(0).reverse()) {
      try { dispose() } catch (error) { this.ctx.logger.warn('dsh-superagent could not release what it registered for a Session: %s', String(error)) }
    }
  }
  /** Releases prompt sections, skills, and tools registered by `Sessions` across all decorated agents. */
  dispose(): void { for (const agent of [...this.bindings.keys()]) this.release(agent) }
}
