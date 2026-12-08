/** Tests for scripts/switch-build in a temporary git checkout with stubbed pnpm and scripts/dsh-superagent. */
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, symlinkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'

let root: string
// Without the switcher's own variables: inherited from a service it restarted, they would point it at the real checkout.
const env = () => ({ ...process.env, SWITCH_BUILD_ROOT: undefined, SWITCH_BUILD_COPY: undefined, PATH: `${join(root, 'bin')}:${process.env.PATH}`, GIT_CONFIG_GLOBAL: '/dev/null' })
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
  // Run under macOS's own bash 3.2, which `env bash` finds when no newer bash is installed.
  if (existsSync('/bin/bash')) symlinkSync('/bin/bash', join(root, 'bin', 'bash'))
  // The service script logs; it fails when the commit holds `restart-fails`.
  writeFileSync(join(root, 'scripts', 'dsh-superagent'),
    `#!/bin/sh\necho "service $*" >> '${root}/calls.log'\nprintf '%s' "\${SWITCH_BUILD_ROOT-}\${SWITCH_BUILD_COPY-}" > '${root}/service-env'\n[ "$3" = restart ] && [ -f '${root}/restart-fails' ] && exit 1\nexit 0\n`, { mode: 0o755 })
  // pnpm logs; its build writes lib/built.txt, or fails half way when the commit holds `build-fails`.
  writeFileSync(join(root, 'bin', 'pnpm'), `#!/bin/sh
sha=$(git rev-parse --short HEAD); echo "pnpm $* at $sha" >> '${root}/calls.log'
[ "$1" = install ] && [ -f '${root}/install-fails' ] && exit 1
[ "$1" = install ] && { mkdir -p node_modules; cp pnpm-lock.yaml node_modules/lock.txt 2>/dev/null; }
[ "$1" = build ] || exit 0
rm -rf lib; mkdir lib; [ -f build-fails ] && exit 1
echo "$sha" > lib/built.txt\n`, { mode: 0o755 })
  // mv fails onto a `running` record while `mv-fails` exists, as on a full disk.
  writeFileSync(join(root, 'bin', 'mv'), `#!/bin/sh\ncase "$2" in */running) [ -f '${root}/mv-fails' ] && exit 1;; esac\nexec /bin/mv "$@"\n`, { mode: 0o755 })
  // touch fails while `touch-fails` exists, as on a full disk.
  writeFileSync(join(root, 'bin', 'touch'), `#!/bin/sh\n[ -f '${root}/touch-fails' ] && exit 1\nexec /usr/bin/touch "$@"\n`, { mode: 0o755 })
  // cp fails copying the saved build back while `cp-fails` exists.
  writeFileSync(join(root, 'bin', 'cp'), `#!/bin/sh\ncase "$*" in *"lib.saved lib") [ -f '${root}/cp-fails' ] && exit 1;; esac\nexec /bin/cp "$@"\n`, { mode: 0o755 })
  writeFileSync(join(root, '.gitignore'), '.artifacts\ncalls.log\nservice-env\nbin\nlib\nnode_modules\nrestart-fails\ninstall-fails\ncp-fails\ntouch-fails\nmv-fails\n')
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
  switchBuild('--from', b, 'main')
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
  // Switching to what runs restarts it and keeps the rollback target.
  writeFileSync(join(root, 'calls.log'), '')
  launcher(a)
  expect([calls().at(-1), record('previous')]).toEqual(['service --profile superagent restart', `${c} main`])
  // Its own variables, even when the caller has them, do not reach the service it restarts.
  execFileSync(join(root, '.artifacts', 'control', 'switch-build'), [a], { cwd: root, stdio: 'pipe', env: { ...env(), SWITCH_BUILD_ROOT: root, SWITCH_BUILD_COPY: '1' } })
  expect(readFileSync(join(root, 'service-env'), 'utf8')).toBe('')
}, 60_000)

it('records the build --from names on first use, so a checkout already moved to the switcher still rolls back to it', async () => {
  // The service runs a, which predates the switcher; the checkout was moved to b to get it.
  const a = commit('a', { 'package.json': '{}', 'pnpm-lock.yaml': 'v1' })
  const b = commit('b', { 'scripts/switch-build': SCRIPT, 'pnpm-lock.yaml': 'v2' })
  switchBuild('--from', a, 'HEAD')
  // The lockfile changed since the running build, though not since the checkout: the install still runs first.
  expect(calls()).toEqual([`pnpm install --frozen-lockfile at ${short(b)}`, `pnpm build at ${short(b)}`, 'service --profile superagent restart'])
  expect([record('running'), record('previous')]).toEqual([b, `${a}`])
  expect(() => launcher('--from', a, b)).toThrow(/first use only/)
  launcher('--rollback')
  expect([git('rev-parse', 'HEAD'), built()]).toEqual([a, short(a)])
}, 60_000)

it('puts back the --from build\'s checkout, dependencies and lib after a failed first switch from a moved checkout', async () => {
  const a = commit('a', { 'package.json': '{}', 'pnpm-lock.yaml': 'v1' })
  commit('b', { 'scripts/switch-build': SCRIPT, 'pnpm-lock.yaml': 'v2', 'build-fails': '' })
  expect(() => switchBuild('--from', a, 'HEAD')).toThrow(/putting back the running build/)
  expect([git('rev-parse', 'HEAD'), readFileSync(join(root, 'node_modules', 'lock.txt'), 'utf8'), built()]).toEqual([a, 'v1', short(a)])
}, 60_000)

it('rolls back to the build before a failed first switch and its retry, and always restarts after a failed restart', async () => {
  const a = commit('a', { 'package.json': '{}', 'scripts/switch-build': SCRIPT })
  const b = commit('b', { 'src.txt': 'b' })
  git('checkout', '-q', a)
  // First use: a runs (assumed), the switch to b builds but its restart fails; the retry succeeds.
  writeFileSync(join(root, 'restart-fails'), '')
  expect(() => switchBuild('--from', a, b)).toThrow(/restart exited 1[\s\S]*Back to the build that ran: .+ --profile superagent [0-9a-f]{40}/)
  expect(record('running')).toBe(a)
  rmSync(join(root, 'restart-fails'))
  launcher(b)
  expect([record('running'), record('previous')]).toEqual([b, a])
  launcher('--rollback')
  expect(built()).toBe(short(a))
  // A recorded branch that was deleted since: the switch checks out its commit, without any recovery.
  git('branch', '-q', 'gone', b)
  launcher('gone')
  git('checkout', '-q', '--detach'); git('branch', '-q', '-D', 'gone')
  launcher('--rollback')
  const back = spawnSync(join(root, '.artifacts', 'control', 'switch-build'), ['--rollback'], { cwd: root, encoding: 'utf8', env: env() })
  expect([back.status, back.stdout + back.stderr]).toEqual([0, expect.not.stringMatching(/build failed/)])
  expect([git('rev-parse', 'HEAD'), built()]).toEqual([b, short(b)])
  expect(existsSync(join(root, '.artifacts', 'control', 'switch-incomplete'))).toBe(false)
  launcher(a)
  // a runs; a switch to b fails at the restart, so recovering a restarts it instead of reporting success.
  writeFileSync(join(root, 'restart-fails'), '')
  expect(() => launcher(b)).toThrow(/restart exited 1/)
  rmSync(join(root, 'restart-fails'))
  writeFileSync(join(root, 'calls.log'), '')
  launcher(a)
  expect(calls()).toContain('service --profile superagent restart')
  expect([record('running'), record('previous')]).toEqual([a, `${b} gone`])
}, 180_000)

it('puts back the checkout, lib and dependencies after a failed build, and reports a failed restart with the status', async () => {
  const a = commit('a', { 'package.json': '{}', 'pnpm-lock.yaml': 'v1', 'scripts/switch-build': SCRIPT })
  commit('b', { 'pnpm-lock.yaml': 'v2', 'build-fails': '' })
  git('checkout', '-q', a)
  switchBuild('--from', a, a)
  writeFileSync(join(root, 'calls.log'), '')
  expect(() => launcher('main')).toThrow(/build failed; putting back/)
  expect([git('rev-parse', 'HEAD'), built(), record('running')]).toEqual([a, short(a), a])
  // The running build's dependencies are installed again and it is rebuilt.
  expect(calls().slice(-2)).toEqual([`pnpm install --frozen-lockfile at ${short(a)}`, `pnpm build at ${short(a)}`])
  // When the install for the target and the one for the commit put back both fail, lib/ is still put back and the failure named.
  writeFileSync(join(root, 'install-fails'), '')
  writeFileSync(join(root, 'lib', 'built.txt'), 'the running artifact\n')
  writeFileSync(join(root, 'calls.log'), '')
  expect(() => launcher('main')).toThrow(/could not put back: pnpm install; lib\/ from before the switch is back/)
  // No build on the wrong dependencies: the original artifact is back.
  expect(calls().filter(line => line.startsWith('pnpm build'))).toEqual([])
  expect([git('rev-parse', 'HEAD'), built()]).toEqual([a, 'the running artifact'])
  // When copying it back fails too, lib/ is reported incomplete and the copy is kept, also through a retry.
  writeFileSync(join(root, 'cp-fails'), '')
  expect(() => launcher('main')).toThrow(/lib\/ may be INCOMPLETE/)
  rmSync(join(root, 'cp-fails')); rmSync(join(root, 'install-fails'))
  expect(() => launcher('main')).toThrow(/an earlier switch left lib\/ unusable/)
  // The guard belongs to the shared lib/, so another profile is refused too.
  expect(() => launcher('--profile', 'other', '--from', a, a)).toThrow(/an earlier switch left lib\/ unusable/)
  const saved = join(root, '.artifacts', 'control', 'lib.saved')
  expect(readFileSync(join(saved, 'built.txt'), 'utf8')).toBe('the running artifact\n')
  execFileSync('/bin/cp', ['-a', saved, join(root, 'lib')]); rmSync(join(root, '.artifacts', 'control', 'switch-incomplete'))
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
  expect(() => switchBuild('--rollback')).toThrow(/first use/)
  expect(() => switchBuild(a)).toThrow(/first use for superagent: name the build the service runs now with --from/)
  expect(() => switchBuild('--from', a, 'nope')).toThrow(/unknown ref/)
  writeFileSync(join(root, 'src.txt'), 'dirty')
  expect(() => switchBuild('--from', a, a)).toThrow(/uncommitted changes/)
  git('checkout', '-q', 'src.txt')
  // Without its guard it does not start.
  writeFileSync(join(root, 'touch-fails'), '')
  expect(() => switchBuild('--from', a, 'HEAD~1')).toThrow(/cannot create .*switch-incomplete .*nothing was changed/)
  expect([git('symbolic-ref', '--short', 'HEAD'), calls()]).toEqual(['main', []])
  rmSync(join(root, 'touch-fails'))
  // A first record that cannot be written leaves nothing behind, so --from works on the retry.
  writeFileSync(join(root, 'mv-fails'), '')
  expect(() => switchBuild('--from', a, 'HEAD~1')).toThrow(/cannot write .*running .*nothing was changed/)
  const state = join(root, '.artifacts', 'control', 'profiles', 'superagent')
  expect([existsSync(join(state, 'running')), existsSync(join(root, '.artifacts', 'control', 'switch-incomplete')), calls()]).toEqual([false, false, []])
  rmSync(join(root, 'mv-fails'))
  expect(switchBuild('--dry-run', '--from', a, a)).toContain('+ pnpm build')
  // A record that names no commit is refused before anything changes.
  writeFileSync(join(state, 'running'), '\n')
  expect(() => switchBuild(a)).toThrow(/running holds no commit/)
  rmSync(join(state, 'running'))
  expect([git('symbolic-ref', '--short', 'HEAD'), calls()]).toEqual(['main', []])
}, 60_000)
