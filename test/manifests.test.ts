// ABOUTME: Checks the plugin's two manifests against each other: one version for Claude Code, Codex and npm, and an MCP server
// ABOUTME: only Codex starts, at the paths the Codex manifest names.
import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'

const root = join(import.meta.dirname, '..')
// The manifests are this repository's own files, with these shapes.
const json = <T>(path: string): T => JSON.parse(readFileSync(join(root, path), 'utf8')) as T
const claude = json<{ version: string; mcpServers?: unknown }>('.claude-plugin/plugin.json')
const codex = json<{ version: string; mcpServers: string; skills: string }>('.codex-plugin/plugin.json')

test('the Claude Code manifest, the Codex manifest and package.json name one version', () => {
  assert.equal(codex.version, claude.version)
  assert.equal(json<{ version: string }>('package.json').version, claude.version)
})

test('Codex starts the message server from the plugin folder, and Claude Code finds no MCP server to start', () => {
  assert.deepEqual(json(codex.mcpServers), { mcpServers: { 'claude-errands': { command: 'node', args: ['./codex/server.ts'], cwd: '.', env_vars: ['CODEX_HOME', 'XDG_STATE_HOME'] } } })
  assert.ok(existsSync(join(root, 'codex', 'server.ts')))
  assert.equal(claude.mcpServers, undefined)
  assert.equal(existsSync(join(root, '.mcp.json')), false)
})

test('Codex loads its own skills, none of them one written for Claude', () => {
  const skills = readdirSync(join(root, codex.skills)).sort()
  assert.deepEqual(skills, ['commit-changes', 'message-claude'])
  for (const name of skills) {
    assert.match(readFileSync(join(root, codex.skills, name, 'SKILL.md'), 'utf8'), new RegExp(`^---\\nname: ${name}\\ndescription: Use `))
  }
  assert.deepEqual(readdirSync(join(root, 'skills')).filter(name => skills.includes(name)), [])
})
