// ABOUTME: Tests how Claude's permission mode turns a Codex thread's current settings into a job's: what each mode
// ABOUTME: widens, what it keeps as the thread has it, and each thread it leaves unchanged and why.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { decideAccess, type ThreadSettings } from '../src/access.ts'

const grant = { networkAllowed: true }
const thread = (settings: Partial<ThreadSettings> = {}): ThreadSettings => ({
  sandbox: { type: 'workspaceWrite', writableRoots: ['/work/repo'], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: true },
  approvalPolicy: 'untrusted',
  approvalsReviewer: 'user',
  activePermissionProfile: null,
  ...settings,
})
const workspace = (writableRoots: string[], networkAccess: boolean) =>
  ({ type: 'workspaceWrite', writableRoots, networkAccess, excludeTmpdirEnvVar: false, excludeSlashTmp: true }) as const
const threadRoots = ['/work/repo']

test('bypassPermissions turns network on and stops asking, and adds no writable roots', () => {
  assert.deepEqual(decideAccess('bypassPermissions', grant)(thread()), {
    kind: 'widen', settings: { sandbox: workspace(threadRoots, true), approvalPolicy: 'never', approvalsReviewer: 'user' },
  })
})
test("bypassPermissions leaves network off when Claude's own sandbox restricts it", () => {
  assert.deepEqual(decideAccess('bypassPermissions', { ...grant, networkAllowed: false })(thread()), {
    kind: 'widen', settings: { sandbox: workspace(threadRoots, false), approvalPolicy: 'never', approvalsReviewer: 'user' },
  })
})
test("auto turns network on, asks on request and hands the asking to Codex's auto reviewer", () => {
  assert.deepEqual(decideAccess('auto', grant)(thread()), {
    kind: 'widen', settings: { sandbox: workspace(threadRoots, true), approvalPolicy: 'on-request', approvalsReviewer: 'auto_review' },
  })
})
test('auto keeps a reviewer other than the person', () => {
  assert.deepEqual(decideAccess('auto', grant)(thread({ approvalsReviewer: 'guardian_subagent' })), {
    kind: 'widen', settings: { sandbox: workspace(threadRoots, true), approvalPolicy: 'on-request', approvalsReviewer: 'guardian_subagent' },
  })
})
test("auto leaves network off when Claude's own sandbox restricts it", () => {
  assert.deepEqual(decideAccess('auto', { ...grant, networkAllowed: false })(thread()), {
    kind: 'widen', settings: { sandbox: workspace(threadRoots, false), approvalPolicy: 'on-request', approvalsReviewer: 'auto_review' },
  })
})
test('acceptEdits asks on request, with network as the thread has it', () => {
  assert.deepEqual(decideAccess('acceptEdits', grant)(thread()), {
    kind: 'widen', settings: { sandbox: workspace(threadRoots, false), approvalPolicy: 'on-request', approvalsReviewer: 'user' },
  })
  assert.deepEqual(decideAccess('acceptEdits', grant)(thread({ sandbox: workspace(['/work/repo'], true) })), {
    kind: 'widen', settings: { sandbox: workspace(threadRoots, true), approvalPolicy: 'on-request', approvalsReviewer: 'user' },
  })
})
test('default asks on request, with network as the thread has it', () => {
  assert.deepEqual(decideAccess('default', grant)(thread()), {
    kind: 'widen', settings: { sandbox: workspace(threadRoots, false), approvalPolicy: 'on-request', approvalsReviewer: 'user' },
  })
})
test('dontAsk stops asking, with network as the thread has it', () => {
  assert.deepEqual(decideAccess('dontAsk', grant)(thread()), {
    kind: 'widen', settings: { sandbox: workspace(threadRoots, false), approvalPolicy: 'never', approvalsReviewer: 'user' },
  })
})
test("a mode that asks more than the thread keeps the thread's approval policy", () => {
  assert.deepEqual(decideAccess('default', grant)(thread({ approvalPolicy: 'never' })), { kind: 'unchanged', reason: "The thread's settings already cover the job." })
})
test("a thread whose settings already cover the job is left unchanged", () => {
  const current = thread({ sandbox: workspace(threadRoots, true), approvalPolicy: 'never' })
  assert.deepEqual(decideAccess('bypassPermissions', grant)(current), { kind: 'unchanged', reason: "The thread's settings already cover the job." })
})
test('a thread under a permission profile is left unchanged', () => {
  const current = thread({ activePermissionProfile: { id: 'team', extends: null } })
  assert.deepEqual(decideAccess('bypassPermissions', grant)(current), {
    kind: 'unchanged', reason: 'The thread runs under the permission profile "team", which a job does not widen.',
  })
})
test('a thread with full access is left unchanged', () => {
  assert.deepEqual(decideAccess('bypassPermissions', grant)(thread({ sandbox: { type: 'dangerFullAccess' } })), {
    kind: 'unchanged', reason: "The thread's sandbox is dangerFullAccess, already wider than any job.",
  })
})
test('a read-only thread is left unchanged', () => {
  assert.deepEqual(decideAccess('bypassPermissions', grant)(thread({ sandbox: { type: 'readOnly', networkAccess: false } })), {
    kind: 'unchanged', reason: "The thread's sandbox is readOnly, which a job does not widen.",
  })
})
test('a thread in an external sandbox is left unchanged', () => {
  assert.deepEqual(decideAccess('bypassPermissions', grant)(thread({ sandbox: { type: 'externalSandbox', networkAccess: 'enabled' } })), {
    kind: 'unchanged', reason: "The thread's sandbox is externalSandbox, which a job does not widen.",
  })
})
const granular = { granular: { sandbox_approval: true, rules: false, skill_approval: true, request_permissions: false, mcp_elicitations: true } }
test('a thread with a granular approval policy is left unchanged', () => {
  assert.deepEqual(decideAccess('bypassPermissions', grant)(thread({ approvalPolicy: granular })), {
    kind: 'unchanged',
    reason: 'The thread\'s approval policy is granular, which a job does not widen: {"granular":{"sandbox_approval":true,"rules":false,"skill_approval":true,"request_permissions":false,"mcp_elicitations":true}}.',
  })
})
test('a permission profile is named before the sandbox, and the sandbox before a granular policy', () => {
  const current = thread({ activePermissionProfile: { id: 'team', extends: 'workspace' }, sandbox: { type: 'readOnly', networkAccess: false }, approvalPolicy: granular })
  assert.deepEqual(decideAccess('auto', grant)(current), {
    kind: 'unchanged', reason: 'The thread runs under the permission profile "team", which a job does not widen.',
  })
  assert.deepEqual(decideAccess('auto', grant)({ ...current, activePermissionProfile: null }), {
    kind: 'unchanged', reason: "The thread's sandbox is readOnly, which a job does not widen.",
  })
})
test('deciding leaves the settings as they were read, for restore to put back', () => {
  const current = thread()
  decideAccess('auto', grant)(current)
  assert.deepEqual(current, thread())
})
