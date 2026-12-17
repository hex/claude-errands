// ABOUTME: What a Codex job runs under: Claude's permission mode, the Codex thread settings a job changes,
// ABOUTME: and the decision that turns a thread's current settings into the job's.

// Claude Code's permission modes, as the permission_mode field of a classic hook's input names them.
export type ClaudeMode = 'default' | 'acceptEdits' | 'plan' | 'auto' | 'dontAsk' | 'bypassPermissions'

// Codex thread settings in the shapes of codex 0.178.0's app-server v2 types (SandboxPolicy, AskForApproval,
// ApprovalsReviewer, ActivePermissionProfile): what thread/resume reports and thread/settings/update takes.
// A read that holds a sandbox type, an approval policy or a key these shapes lack is not one of them, so the job
// runs under the thread's own settings: a rebuilt policy would drop what it does not know, on widen and on restore.
export type SandboxPolicy =
  | { type: 'dangerFullAccess' }
  | { type: 'readOnly'; networkAccess: boolean }
  | { type: 'externalSandbox'; networkAccess: 'restricted' | 'enabled' }
  | { type: 'workspaceWrite'; writableRoots: string[]; networkAccess: boolean; excludeTmpdirEnvVar: boolean; excludeSlashTmp: boolean }
export type ApprovalPolicy =
  | 'untrusted'
  | 'on-request'
  | 'never'
  | { granular: { sandbox_approval: boolean; rules: boolean; skill_approval: boolean; request_permissions: boolean; mcp_elicitations: boolean } }
export type ApprovalsReviewer = 'user' | 'auto_review' | 'guardian_subagent'

// The settings a job changes, and that restore puts back as they were read.
export type JobSettings = { sandbox: SandboxPolicy; approvalPolicy: ApprovalPolicy; approvalsReviewer: ApprovalsReviewer }
// A thread's settings as thread/resume reports them; activePermissionProfile is the profile that produced them, when Codex knows it.
export type ThreadSettings = JobSettings & { activePermissionProfile: { id: string; extends: string | null } | null }

// widen: the job's turn runs under settings. unchanged: it runs under the thread's own settings; reason says why.
export type AccessDecision = { kind: 'widen'; settings: JobSettings } | { kind: 'unchanged'; reason: string }
// Turns the thread's settings, read just before the job is queued, into the job's.
export type DecideAccess = (current: ThreadSettings) => AccessDecision

// The modes a job runs under: send refuses plan before it decides.
export type JobMode = Exclude<ClaudeMode, 'plan'>
// What Claude grants a job beyond its thread's settings. networkAllowed: Claude's own sandbox leaves commands free to reach the
// network. A job adds no writable roots: the thread's own keep .git, and folders outside the thread's, as Codex protects them.
export type AccessGrant = { networkAllowed: boolean }

// What each mode asks of the job's thread: its approval policy, whether it turns network on where Claude's sandbox allows it,
// and whether approvals go to Codex's auto reviewer instead of the person.
const MODE_ACCESS: Record<JobMode, { approvalPolicy: 'on-request' | 'never'; grantsNetwork: boolean; autoReview: boolean }> = {
  bypassPermissions: { approvalPolicy: 'never', grantsNetwork: true, autoReview: false },
  auto: { approvalPolicy: 'on-request', grantsNetwork: true, autoReview: true },
  acceptEdits: { approvalPolicy: 'on-request', grantsNetwork: false, autoReview: false },
  default: { approvalPolicy: 'on-request', grantsNetwork: false, autoReview: false },
  dontAsk: { approvalPolicy: 'never', grantsNetwork: false, autoReview: false },
}

// From the policy that asks the most to the one that never asks.
const APPROVAL_ORDER = ['untrusted', 'on-request', 'never'] as const
type ApprovalLevel = (typeof APPROVAL_ORDER)[number]
const askingLess = (a: ApprovalLevel, b: ApprovalLevel): ApprovalLevel => APPROVAL_ORDER.indexOf(a) >= APPROVAL_ORDER.indexOf(b) ? a : b

const sandboxRefusal = (sandbox: Exclude<SandboxPolicy, { type: 'workspaceWrite' }>): string => {
  switch (sandbox.type) {
    case 'dangerFullAccess':
      return "The thread's sandbox is dangerFullAccess, already wider than any job."
    case 'readOnly':
    case 'externalSandbox':
      return `The thread's sandbox is ${sandbox.type}, which a job does not widen.`
  }
}

// The job's settings: the thread's, with each of the mode's asks that is wider than what the thread has. A thread these rules
// cannot widen without replacing its policy runs the job under its own settings.
export const decideAccess = (mode: JobMode, grant: AccessGrant): DecideAccess => {
  const asks = MODE_ACCESS[mode]
  return current => {
    const { sandbox, approvalPolicy, approvalsReviewer, activePermissionProfile } = current
    if (activePermissionProfile !== null) {
      return { kind: 'unchanged', reason: `The thread runs under the permission profile ${JSON.stringify(activePermissionProfile.id)}, which a job does not widen.` }
    }
    if (sandbox.type !== 'workspaceWrite') return { kind: 'unchanged', reason: sandboxRefusal(sandbox) }
    if (typeof approvalPolicy !== 'string') {
      return { kind: 'unchanged', reason: `The thread's approval policy is granular, which a job does not widen: ${JSON.stringify(approvalPolicy)}.` }
    }
    const networkAccess = sandbox.networkAccess || (asks.grantsNetwork && grant.networkAllowed)
    const policy = askingLess(approvalPolicy, asks.approvalPolicy)
    const reviewer = asks.autoReview && approvalsReviewer === 'user' ? 'auto_review' : approvalsReviewer
    if (networkAccess === sandbox.networkAccess && policy === approvalPolicy && reviewer === approvalsReviewer) {
      return { kind: 'unchanged', reason: "The thread's settings already cover the job." }
    }
    return {
      kind: 'widen',
      settings: { sandbox: { ...sandbox, networkAccess }, approvalPolicy: policy, approvalsReviewer: reviewer },
    }
  }
}
