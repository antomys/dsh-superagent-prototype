/** Tests for scripts/switch-build in a temporary git checkout with stubbed pnpm and scripts/dsh-superagent. */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'

let root: string
const env = () => ({ ...process.env, PATH: `${join(root, 'bin')}:${process.env.PATH}`, GIT_CONFIG_GLOBAL: '/dev/null' })
const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8', env: env() }).trim()
/** Runs the switcher from `path` (the checkout's copy by default) and answers its output; throws with it on a failure. */
const run = (path: string, ...args: string[]) => {
  try { return execFileSync(path, args, { cwd: root, encoding: 'utf8', stdio: 'pipe', env: env() }) } catch (error) {
    const { stdout, stderr, message } = error as { stdout?: string; stderr?: string; message: string }
    throw new Error(`${stdout ?? ''}${stderr ?? ''}${message}`)
  }
}
const switchBuild = (...args: string[]) => run(join(root, 'scripts', 'switch-build'), ...args)
const launcher = (...args: string[]) => run(join(root, '.artifacts', 'control', 'switch-build'), ...args)
const calls = () => existsSync(join(root, 'calls.log')) ? readFileSync(join(root, 'calls.log'), 'utf8').split('\n').filter(Boolean) : []
const built = () => readFileSync(join(root, 'lib', 'built.txt'), 'utf8').trim()
const record = (name: string) => readFileSync(join(root, '.artifacts', 'control', 'profiles', 'superagent', name), 'utf8').trim()
const commit = (message: string, files: Record<string, string>) => {
  for (const [name, text] of Object.entries(files)) writeFileSync(join(root, name), text, { mode: name.startsWith('scripts/') ? 0o755 : 0o644 })
  git('add', '-A'); git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', message)
  return git('rev-parse', 'HEAD')
}
const SCRIPT = readFileSync(join(import.meta.dirname, '..', 'scripts', 'switch-build'), 'utf8')
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'switch build '))
  mkdirSync(join(root, 'scripts')); mkdirSync(join(root, 'bin'))
  // The service script logs; it fails when the commit holds `restart-fails`.
  writeFileSync(join(root, 'scripts', 'dsh-superagent'),
    `#!/bin/sh\necho "service $*" >> '${root}/calls.log'\n[ "$3" = restart ] && [ -f '${root}/restart-fails' ] && exit 1\nexit 0\n`, { mode: 0o755 })
  // pnpm logs; its build writes lib/built.txt, or fails half way when the commit holds `build-fails`.
  writeFileSync(join(root, 'bin', 'pnpm'), `#!/bin/sh
sha=$(git rev-parse --short HEAD); echo "pnpm $* at $sha" >> '${root}/calls.log'
[ "$1" = install ] && [ -f '${root}/install-fails' ] && exit 1
[ "$1" = build ] || exit 0
rm -rf lib; mkdir lib; [ -f build-fails ] && exit 1
echo "$sha" > lib/built.txt\n`, { mode: 0o755 })
  writeFileSync(join(root, '.gitignore'), '.artifacts\ncalls.log\nbin\nlib\nrestart-fails\ninstall-fails\n')
  git('init', '-q', '-b', 'main')
})
afterEach(() => { rmSync(root, { recursive: true, force: true }) })
const short = (sha: string) => sha.slice(0, 7)

it('switches to a commit without the switcher and rolls back from the saved launcher, then forward again', async () => {
  // a predates the switcher; b adds it, c changes the lockfile.
  const a = commit('a', { 'package.json': '{}', 'pnpm-lock.yaml': 'v1', 'scripts/dsh-superagent': readFileSync(join(root, 'scripts', 'dsh-superagent'), 'utf8') })
  const b = commit('b', { 'scripts/switch-build': SCRIPT })
  const c = commit('c', { 'pnpm-lock.yaml': 'v2' })
  git('checkout', '-q', b)
  switchBuild('main')
  expect([git('symbolic-ref', '--short', 'HEAD'), built()]).toEqual(['main', short(c)])
  expect(calls()).toEqual([`pnpm install --frozen-lockfile at ${short(c)}`, `pnpm build at ${short(c)}`, 'service --profile superagent restart'])
  expect([record('running'), record('previous')]).toEqual([`${c} main`, b])
  launcher(a)
  expect(existsSync(join(root, 'scripts', 'switch-build'))).toBe(false)
  expect(built()).toBe(short(a))
  launcher('--rollback')
  expect([git('symbolic-ref', '--short', 'HEAD'), built()]).toEqual(['main', short(c)])
  launcher('--rollback')
  expect(built()).toBe(short(a))
  // Switching to what runs keeps the rollback target.
  writeFileSync(join(root, 'calls.log'), '')
  expect(launcher(a)).toContain('nothing to do')
  expect([calls(), record('previous')]).toEqual([[], `${c} main`])
}, 60_000)

it('restarts on the first use even when the checkout is already the ref, and again after a failed restart', async () => {
  const a = commit('a', { 'package.json': '{}', 'scripts/switch-build': SCRIPT })
  const b = commit('b', { 'src.txt': 'b' })
  git('checkout', '-q', a)
  writeFileSync(join(root, 'restart-fails'), '')
  expect(() => switchBuild(a)).toThrow(/restart exited 1/)
  // Nothing was confirmed running, so a second try restarts instead of reporting nothing to do.
  writeFileSync(join(root, 'calls.log'), '')
  expect(() => launcher(a)).toThrow(/restart exited 1/)
  expect(calls()).toContain('service --profile superagent restart')
  rmSync(join(root, 'restart-fails'))
  launcher(a)
  expect(record('running')).toBe(a)
  // Restarting what runs keeps the rollback target.
  launcher(b); launcher('--rollback')
  expect([record('running'), record('previous')]).toEqual([a, b])
}, 60_000)

it('puts back the checkout, lib and dependencies after a failed build, and reports a failed restart with the status', async () => {
  const a = commit('a', { 'package.json': '{}', 'pnpm-lock.yaml': 'v1', 'scripts/switch-build': SCRIPT })
  commit('b', { 'pnpm-lock.yaml': 'v2', 'build-fails': '' })
  git('checkout', '-q', a)
  switchBuild(a)
  writeFileSync(join(root, 'calls.log'), '')
  expect(() => launcher('main')).toThrow(/build failed; putting back/)
  expect([git('rev-parse', 'HEAD'), built(), record('running')]).toEqual([a, short(a), a])
  // Dependencies are installed again for the commit put back.
  expect(calls().at(-1)).toBe(`pnpm install --frozen-lockfile at ${short(a)}`)
  // When the install for the target and the one for the commit put back both fail, lib/ is still put back and the failure named.
  writeFileSync(join(root, 'install-fails'), '')
  expect(() => launcher('main')).toThrow(/could not put back: pnpm install/)
  expect([git('rev-parse', 'HEAD'), built()]).toEqual([a, short(a)])
  rmSync(join(root, 'install-fails'))
  git('checkout', '-q', 'main'); git('rm', '-q', 'build-fails')
  const c = commit('c', { 'src.txt': 'c' })
  git('checkout', '-q', a)
  writeFileSync(join(root, 'restart-fails'), '')
  expect(() => launcher(c)).toThrow(/restart exited 1[\s\S]*Back to the build that ran/)
  expect(calls().at(-1)).toBe('service --profile superagent status')
  expect(record('running')).toBe(a)
}, 60_000)

it('refuses a bad profile, uncommitted changes, an unknown ref and a rollback with nothing recorded; a dry run changes nothing', async () => {
  const a = commit('a', { 'package.json': '{}', 'scripts/switch-build': SCRIPT, 'src.txt': 'a' })
  commit('b', { 'src.txt': 'b' })
  expect(() => switchBuild('--profile', '../../x', a)).toThrow(/profile name/)
  expect(() => switchBuild('--profile', 'a..b', a)).toThrow(/profile name/)
  expect(() => switchBuild('--rollback')).toThrow(/no previous build/)
  expect(() => switchBuild('nope')).toThrow(/unknown ref/)
  writeFileSync(join(root, 'src.txt'), 'dirty')
  expect(() => switchBuild(a)).toThrow(/uncommitted changes/)
  git('checkout', '-q', 'src.txt')
  expect(switchBuild('--dry-run', a)).toContain('+ pnpm build')
  expect([git('symbolic-ref', '--short', 'HEAD'), calls()]).toEqual(['main', []])
}, 60_000)
