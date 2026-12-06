/** Tests for scripts/switch-build in a temporary git checkout with stubbed pnpm and scripts/dsh-superagent. */
import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'

let root: string
const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null' } }).trim()
const switchBuild = (...args: string[]) => execFileSync(join(root, 'scripts', 'switch-build'), args,
  { cwd: root, encoding: 'utf8', stdio: 'pipe', env: { ...process.env, PATH: `${join(root, 'bin')}:${process.env.PATH}`, GIT_CONFIG_GLOBAL: '/dev/null' } })
const log = () => readFileSync(join(root, 'calls.log'), 'utf8').trim().split('\n')
const commit = (message: string, files: Record<string, string>) => {
  for (const [name, text] of Object.entries(files)) writeFileSync(join(root, name), text)
  git('add', '-A'); git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', message)
  return git('rev-parse', 'HEAD')
}
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'switch build '))
  mkdirSync(join(root, 'scripts')); mkdirSync(join(root, 'bin'))
  copyFileSync(join(import.meta.dirname, '..', 'scripts', 'switch-build'), join(root, 'scripts', 'switch-build'))
  writeFileSync(join(root, 'scripts', 'dsh-superagent'), `#!/bin/sh\necho "service $*" >> '${root}/calls.log'\n`, { mode: 0o755 })
  writeFileSync(join(root, 'bin', 'pnpm'), `#!/bin/sh\necho "pnpm $* at $(git rev-parse --short HEAD)" >> '${root}/calls.log'\n`, { mode: 0o755 })
  writeFileSync(join(root, '.gitignore'), '.artifacts\ncalls.log\nbin\n')
  git('init', '-q', '-b', 'main')
})
afterEach(() => { rmSync(root, { recursive: true, force: true }) })

it('builds and restarts a ref, then rolls back to the build before it and forward again', async () => {
  const a = commit('a', { 'package.json': '{}', 'pnpm-lock.yaml': 'v1', 'src.txt': 'a' })
  commit('b', { 'src.txt': 'b' })
  const c = commit('c', { 'pnpm-lock.yaml': 'v2' })
  git('checkout', '-q', 'main~2')
  switchBuild('main')
  expect(git('rev-parse', 'HEAD')).toBe(c)
  expect(git('symbolic-ref', '--short', 'HEAD')).toBe('main')
  // The lockfile changed between a and c, so dependencies install before the build.
  expect(log()).toEqual([`pnpm install --frozen-lockfile at ${c.slice(0, 7)}`, `pnpm build at ${c.slice(0, 7)}`, 'service --profile superagent restart'])
  writeFileSync(join(root, 'calls.log'), '')
  switchBuild('--rollback')
  expect(git('rev-parse', 'HEAD')).toBe(a)
  switchBuild('--rollback', '--no-restart')
  expect(git('rev-parse', 'HEAD')).toBe(c)
  expect(git('symbolic-ref', '--short', 'HEAD')).toBe('main')
  // A commit with the same lockfile builds without installing; a commit, not a branch tip, checks out detached.
  commit('d', { 'src.txt': 'd' })
  writeFileSync(join(root, 'calls.log'), '')
  switchBuild('--profile', 'other', c)
  expect(log()).toEqual([`pnpm build at ${c.slice(0, 7)}`, 'service --profile other restart'])
  expect(() => git('symbolic-ref', '--short', 'HEAD')).toThrow()
}, 30_000)

it('refuses uncommitted changes, an unknown ref and a rollback with nothing recorded, and a dry run changes nothing', async () => {
  const a = commit('a', { 'package.json': '{}', 'src.txt': 'a' })
  commit('b', { 'src.txt': 'b' })
  expect(() => switchBuild('--rollback')).toThrow(/no previous build/)
  expect(() => switchBuild('nope')).toThrow(/unknown ref/)
  writeFileSync(join(root, 'src.txt'), 'dirty')
  expect(() => switchBuild(a)).toThrow(/uncommitted changes/)
  git('checkout', '-q', 'src.txt')
  expect(switchBuild('--dry-run', a)).toContain('+ pnpm build')
  expect(git('symbolic-ref', '--short', 'HEAD')).toBe('main')
  expect(() => readFileSync(join(root, 'calls.log'))).toThrow()
}, 30_000)
