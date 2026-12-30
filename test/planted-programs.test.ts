// ABOUTME: Checks against real git that no command of claude-errands runs a program a job's agent left in the repository's
// ABOUTME: git setup. Each trap is first sprung with plain git, so a trap that would never go off fails its test.
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { captureBaseline, reportChanges } from '../src/changes.ts'
import { checkout } from '../src/loaded.ts'

// personal: a file git reads as the person's own settings.
type Repository = { dir: string; program: string; personal: string; run(...args: string[]): string }

const IDENTITY = ['-c', 'user.name=alice', '-c', 'user.email=alice@example.com']
const gitIn = (dir: string, ...args: string[]): string => execFileSync('git', ['-C', dir, ...IDENTITY, ...args], { encoding: 'utf8' })

// program: an executable that leaves a file at ran when anything runs it.
const scratch = (t: TestContext): Repository & { ran: string } => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'claude-errands-planted-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const [dir, program, ran, personal] = [join(root, 'repo'), join(root, 'program'), join(root, 'ran'), join(root, 'personal')]
  const { GIT_CONFIG_GLOBAL } = process.env
  t.after(() => { if (GIT_CONFIG_GLOBAL === undefined) delete process.env.GIT_CONFIG_GLOBAL; else process.env.GIT_CONFIG_GLOBAL = GIT_CONFIG_GLOBAL })
  writeFileSync(personal, '')
  process.env.GIT_CONFIG_GLOBAL = personal
  writeFileSync(program, `#!/bin/sh\necho ran >> '${ran}'\n`)
  chmodSync(program, 0o755)
  mkdirSync(dir)
  gitIn(dir, 'init', '-q', '-b', 'main')
  writeFileSync(join(dir, 'file.txt'), 'one\n')
  gitIn(dir, 'add', '-A')
  gitIn(dir, 'commit', '-q', '-m', 'initial')
  return { dir, program, ran, personal, run: (...args) => gitIn(dir, ...args) }
}

// Makes git read the file again although its content is the same.
const touch = (path: string): void => utimesSync(path, new Date(0), new Date(0))

const addSubmodule = ({ dir, run }: Repository): string => {
  const inner = join(dir, 'inner')
  mkdirSync(inner)
  gitIn(inner, 'init', '-q', '-b', 'main')
  writeFileSync(join(inner, 'file.txt'), 'inner\n')
  gitIn(inner, 'add', '-A')
  gitIn(inner, 'commit', '-q', '-m', 'inner')
  run('-c', 'advice.addEmbeddedRepo=false', 'add', 'inner')
  run('commit', '-q', '-m', 'add inner')
  return inner
}

const traps: [name: string, plant: (repository: Repository) => void, spring: string[]][] = [
  ['a file system monitor', ({ run, program }) => { run('config', 'core.fsmonitor', program) }, ['status']],
  ['a hook', ({ dir, program }) => {
    execFileSync('cp', [program, join(dir, '.git', 'hooks', 'post-index-change')])
    touch(join(dir, 'file.txt'))
  }, ['status']],
  // Git runs a hook that a setting defines whatever core.hooksPath says, from version 2.54 on.
  ['a hook that a setting defines', ({ dir, run, program }) => {
    run('config', 'hook.a=b.c.event', 'post-index-change')
    run('config', 'hook.a=b.c.command', program)
    touch(join(dir, 'file.txt'))
  }, ['status']],
  // git -c would read a driver of this name as another setting.
  ['a filter driver', ({ dir, run, program }) => {
    run('config', 'filter.a=b.c.clean', program)
    writeFileSync(join(dir, '.gitattributes'), '*.txt filter=a=b.c\n')
    touch(join(dir, 'file.txt'))
  }, ['status']],
  ['a long-running filter driver', ({ dir, run, program }) => {
    run('config', 'filter.planted.process', program)
    run('config', 'filter.planted.required', 'true')
    writeFileSync(join(dir, '.gitattributes'), '*.txt filter=planted\n')
    touch(join(dir, 'file.txt'))
  }, ['status']],
  // As git-lfs does with lfs.extension.<name>.clean, this driver runs what the repository's settings name.
  ["a program for a filter driver of the person's own", ({ dir, run, program, personal }) => {
    writeFileSync(personal, '[filter "personal"]\n\tclean = git planted\n')
    run('config', 'alias.planted', `!${program}`)
    writeFileSync(join(dir, '.gitattributes'), '*.txt filter=personal\n')
    touch(join(dir, 'file.txt'))
  }, ['status']],
  ['a signature checker', ({ dir, run, program }) => {
    run('config', 'log.showSignature', 'true')
    run('config', 'gpg.program', program)
    const [tree, parent] = [run('rev-parse', 'HEAD^{tree}').trim(), run('rev-parse', 'HEAD').trim()]
    const person = 'alice <alice@example.com> 1700000000 +0000'
    const commit = `tree ${tree}\nparent ${parent}\nauthor ${person}\ncommitter ${person}\ngpgsig -----BEGIN PGP SIGNATURE-----\n \n -----END PGP SIGNATURE-----\n\nsigned\n`
    const signed = execFileSync('git', ['-C', dir, 'hash-object', '-t', 'commit', '-w', '--stdin'], { input: commit, encoding: 'utf8' }).trim()
    run('update-ref', 'HEAD', signed)
  }, ['log']],
  ['a remote that missing objects are fetched from', ({ dir, run, program }) => {
    writeFileSync(join(dir, 'file.txt'), 'two\n')
    run('commit', '-q', '-a', '-m', 'second')
    const tree = run('rev-parse', 'HEAD^{tree}').trim()
    rmSync(join(dir, '.git', 'objects', tree.slice(0, 2), tree.slice(2)))
    for (const [key, value] of [['core.repositoryFormatVersion', '1'], ['extensions.partialClone', 'planted'], ['remote.planted.promisor', 'true'], ['remote.planted.url', dir], ['remote.planted.uploadpack', program]] as const) run('config', key, value)
  }, ['diff', '--name-only', 'HEAD~1', 'HEAD']],
  ["a submodule's file system monitor", repository => { gitIn(join(repository.dir, 'inner'), 'config', 'core.fsmonitor', repository.program) }, ['status']],
  ["a submodule's filter driver", ({ dir, program }) => {
    const inner = join(dir, 'inner')
    gitIn(inner, 'config', 'filter.planted.clean', program)
    writeFileSync(join(inner, '.gitattributes'), '*.txt filter=planted\n')
    touch(join(inner, 'file.txt'))
  }, ['status']],
]

for (const [name, plant, spring] of traps) {
  test(`no command of claude-errands runs ${name} planted in the repository`, t => {
    const repository = scratch(t)
    if (name.startsWith('a submodule')) addSubmodule(repository)
    const baseline = captureBaseline(repository.dir)
    plant(repository)
    // On a copy: git status writes the index, after which it would not read the touched file again.
    const copy = `${repository.dir}-copy`
    execFileSync('cp', ['-Rp', repository.dir, copy])
    spawnSync('git', ['-C', copy, ...spring])
    assert.equal(existsSync(repository.ran), true, 'plain git runs the planted program')
    rmSync(repository.ran)
    // Git may also fail on what was planted. What counts is that nothing ran.
    for (const read of [() => reportChanges(repository.dir, baseline, ['**']), () => captureBaseline(repository.dir), () => checkout(repository.dir)]) {
      try { read() } catch (error) { assert.match(String(error), /Command failed: git |git in .+ failed: /) }
      assert.equal(existsSync(repository.ran), false)
    }
  })
}
