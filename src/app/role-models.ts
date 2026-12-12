/** Resolves and seeds per-role default models on newly created sessions without mutating the global DSH default. */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent, ModelSelection } from '@deepseek-ai/dsh-agent'
import { ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import type { RoleModel } from '../policy.ts'

/** Resolve a configured route through the live provider; catalog membership is not a restriction. */
export async function resolveRoleModel(ctx: Context, model: RoleModel): Promise<ModelSelection> {
  const value = await ctx.llm.resolveCallConfig({ provider: model.provider, model: model.model,
    ...(model.reasoningEffort ? { reasoningEffort: ReasoningEffortId(model.reasoningEffort) } : {}) })
  return { provider: value.provider, model: value.model, ...(value.reasoningEffort ? { reasoningEffort: value.reasoningEffort } : {}) }
}

/**
 * Seed a role's configured model onto a brand-new session before its first request, leaving later manual or durable selections intact.
 * @returns whether it seeded the model.
 */
export async function initializeRoleModel(ctx: Context, agent: Agent, model: RoleModel | null): Promise<boolean> {
  if (!model) return false
  if (agent.session.requestHeader() || agent.session.snapshotEvents().some(event => event.type === 'model/selection')) return false
  const selected = await resolveRoleModel(ctx, model)
  // Avoid selectModel because it mutates the global DSH default; inject the selection for the initial request only.
  agent.session.append('model/selection', selected)
  let initial = true
  let assembled: ModelSelection | undefined
  agent.ctx.effect(() => {
    const disposers = [
      agent.ctx.on('system-prompt/assemble', async (_assembly, _context, next) => {
        const selection = initial ? selected : undefined
        const result = await next()
        assembled = selection
        return selection ? { ...result, variables: { ...result.variables, provider: selection.provider, model: selection.model } } : result
      }, { prepend: true }),
      agent.ctx.on('agent/request', async (_payload, next) => {
        const result = await next()
        if (!assembled) return result
        const { reasoningEffort: _inherited, ...rest } = result
        return { ...rest, ...assembled }
      }, { prepend: true }),
      ctx.on('session/event', (session, event) => {
        if (session === agent.session && (event.type === 'request/header' || event.type === 'model/selection')) initial = false
      }),
    ]
    return () => disposers.forEach(dispose => dispose())
  })
  await ctx.sessionPersistence.flush()
  return true
}
/** DSH's per-agent model choice (`agent.model`), which DSH releases before 0.2.2 lack. */
interface AgentModel { current(): Readonly<ModelSelection> | undefined; select(selection: Readonly<ModelSelection>): void }
/** The selection an existing Session runs its next step on: the latest recorded selection, else its latest request's. */
function currentSelection(agent: Agent): Readonly<ModelSelection> | undefined {
  const model = (agent as { model?: AgentModel }).model
  if (model) return model.current()
  const selected = agent.session.snapshotEvents().filter(event => event.type === 'model/selection').at(-1)
  return (selected?.data as ModelSelection | undefined) ?? agent.session.requestHeader()?.config
}
/**
 * Switch an existing Session to `model` from its next step when it runs on another one, through the agent's own model choice
 * (`agent.model.select`, a durable `model/selection`), never `sessionController.selectModel`, which also saves DSH's global
 * default. An effort left unset matches any effort. `still`, read once the model resolved, can call the switch off.
 * @returns whether it switched.
 */
export async function applyRoleModel(ctx: Context, agent: Agent, model: RoleModel, still: () => boolean = () => true): Promise<boolean> {
  const selected = await resolveRoleModel(ctx, model)
  if (!still()) return false
  const current = currentSelection(agent)
  if (current && current.provider === selected.provider && current.model === selected.model
    && (!model.reasoningEffort || current.reasoningEffort === selected.reasoningEffort)) return false
  const choice = (agent as { model?: AgentModel }).model
  if (choice) choice.select(selected)
  else agent.session.append('model/selection', selected)
  await ctx.sessionPersistence.flush()
  return true
}
