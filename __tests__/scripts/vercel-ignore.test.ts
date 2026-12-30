/** @vitest-environment node */
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

const SCRIPT = path.resolve(__dirname, '../../scripts/vercel-ignore.sh')
const SKIP = 0
const BUILD = 1

describe('scripts/vercel-ignore.sh', () => {
  const repo = mkdtempSync(path.join(tmpdir(), 'vercel-ignore-'))
  // Nothing inherited: a git hook sets GIT_DIR, which would point at this repo.
  const env = {
    PATH: process.env.PATH,
    HOME: repo,
    GIT_CONFIG_GLOBAL: '/dev/null',
  } as unknown as NodeJS.ProcessEnv
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: repo, env, encoding: 'utf8' }).trim()
  const commit = (file: string) => {
    mkdirSync(path.dirname(path.join(repo, file)), { recursive: true })
    writeFileSync(path.join(repo, file), file)
    git('add', file)
    git(
      ...['-c', 'user.name=t', '-c', 'user.email=t@example.com'],
      ...['commit', '-q', '-m', file],
    )
    return git('rev-parse', 'HEAD')
  }
  const run = (previous?: string) =>
    spawnSync('bash', [SCRIPT], {
      cwd: repo,
      env: { ...env, ...(previous && { VERCEL_GIT_PREVIOUS_SHA: previous }) },
    }).status

  let site: string
  let docs: string
  beforeAll(() => {
    git('init', '-q')
    commit('README.md')
    site = commit('src/page.ts')
    docs = commit('docs/page.md')
  })
  afterAll(() => rmSync(repo, { recursive: true, force: true }))

  it('skips when only paths outside the site changed', () => {
    expect(run(site)).toBe(SKIP)
    expect(run()).toBe(SKIP)
  })

  it('builds when the site changed', () => {
    expect(run(git('rev-parse', `${site}^`))).toBe(BUILD)
  })

  it('builds when the live commit is redeployed', () => {
    expect(run(docs)).toBe(BUILD)
  })

  it('builds when the last deployed commit is gone', () => {
    expect(run('0'.repeat(40))).toBe(BUILD)
  })
})
