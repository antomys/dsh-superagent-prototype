/** Local JSON configuration files under `~/.config/dsh-superagent/`, which hold what must not live in the Settings: secrets' paths and per-machine choices. */
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** Expands a leading `~` to the home directory. */
export const expandHome = (path: string): string => path === '~' || path.startsWith('~/') ? join(homedir(), path.slice(1)) : path
/** The path of config file `name`: the value of environment variable `env` when set, else `~/.config/dsh-superagent/<name>`. */
export const configPath = (name: string, env: string): string => process.env[env] || join(homedir(), '.config', 'dsh-superagent', name)
/** The parsed JSON of `path`; `undefined` when the file does not exist; throws when it exists and is not valid JSON. */
export function readJson(path: string): unknown {
  let text: string
  try { text = readFileSync(path, 'utf8') } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
  try { return JSON.parse(text) } catch (error) { throw new Error(`${path} is not valid JSON: ${String(error)}`) }
}
