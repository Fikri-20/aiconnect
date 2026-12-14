// The vocabulary of tool approval: the modes a site picks from, the rules it writes for its own tools, the decision
// the conversation takes for each call, and what the visitor answers on a card. The modes follow Claude Code's
// permission modes (https://code.claude.com/docs/en/permission-modes.md): Ask shows a card for each call that is not
// read only, Auto lets a classifier on the visitor's own account settle each call nothing else settled, and Trust
// runs every call a rule does not stop.

import type { ActionProof, ToolCall, ToolDefinition } from '../types.ts';

export type { ActionProof } from '../types.ts';

// Runs the site's own second factor for a call and resolves to the proof its server checks, or to null, undefined
// or false when the visitor did not pass it.
export type VerifyAction = (call: ToolCall) => Promise<ActionProof | null | undefined | false>;

export type ApprovalMode = 'ask' | 'auto' | 'trust';

// What a rule does with the calls it matches. `ask`, `verify` and `cosign` hold a call back in every mode, Trust and
// Auto included, and `deny` refuses the call in every mode. A rule may ask for both `verify` and `cosign` on one call.
export type ApprovalEffect =
  | 'allow'
  | 'ask'
  | 'deny'
  | 'verify'
  | 'cosign'
  | readonly ['verify', 'cosign']
  | readonly ['cosign', 'verify'];

export interface ApprovalRule {
  // The tool's name, a name where `*` stands for any characters such as `delete_*`, or a regular expression.
  tool: string | RegExp;
  // The rule matches only the calls whose arguments this returns true for, such as an order above 100 euros. A
  // predicate that throws matches for `ask` and `deny` and does not match for `allow`, so a mistake in it asks more.
  when?: (args: Record<string, unknown>) => boolean;
  effect: ApprovalEffect;
}

export interface ApprovalPolicy {
  // Ask when the site leaves it out.
  mode?: ApprovalMode;
  // The site's rules, read in order: the first one that matches a call settles it.
  rules?: ApprovalRule[];
  // How long a card waits for the visitor before the call counts as declined, 10 minutes when left out. A number of
  // milliseconds above 0, or Infinity for a card that waits until the visitor answers or stops.
  timeoutMs?: number;
}

// What a site passes as `approval`: a mode alone, or a whole policy.
export type ApprovalSetting = ApprovalMode | ApprovalPolicy;

// Why a decision was taken, for the card and for the tests: a rule of the site, a kind of call the visitor approved
// for the conversation, the tool's read only annotation, the mode, or a tool the model was not offered.
export type ApprovalReason = 'rule' | 'kind' | 'readOnly' | 'mode' | 'notOffered';

// What the conversation does with one call: run it, show a card, ask the classifier, refuse it, or require a second
// factor, a second person, or both.
export interface ApprovalDecision {
  verdict: 'run' | 'ask' | 'classify' | 'deny' | 'verify' | 'cosign' | 'verifyAndCosign';
  reason: ApprovalReason;
}

// The visitor's answer on a card. `approveKind` approves this call and every later call of the same tool for the
// rest of the conversation.
export type ApprovalAnswer = 'approve' | 'decline' | 'approveKind';

// A call that waits for the visitor's answer.
export interface ApprovalRequest {
  call: ToolCall;
  // The tool as the site's source listed it, with its title and annotations.
  tool: ToolDefinition;
  // `rule` when a rule of the site asks for this tool, which a kind approved for the conversation does not skip,
  // so the card offers no `approveKind`.
  reason: 'rule' | 'mode';
  // True when Auto switched to Ask after too many blocks.
  fellBack: boolean;
  // Set when a rule requires a second factor, so the card shows the factor's step in place of Approve.
  factor?: 'verify';
  signal?: AbortSignal;
}

// How a call that did not simply run was settled, as the interface shows it. `approved` also covers a blocked call
// the visitor allowed anyway, and `reason` holds the classifier's words for a block.
export type ApprovalStatus = 'pending' | 'approved' | 'declined' | 'blocked' | 'expired';

export interface ApprovalUpdate {
  status: ApprovalStatus;
  reason?: string;
}

export const DEFAULT_APPROVAL_TIMEOUT_MS = 10 * 60 * 1000;

// Refuses a policy whose delay no card can keep, such as 0, a negative number or NaN, where the site sets it.
export function checkApprovalPolicy(policy: ApprovalPolicy): ApprovalPolicy {
  const { timeoutMs } = policy;
  if (timeoutMs !== undefined && !(timeoutMs > 0)) {
    throw new RangeError(`An approval card's timeoutMs must be above 0, or Infinity, and was ${String(timeoutMs)}`);
  }
  return policy;
}

export function approvalPolicyOf(setting: ApprovalSetting): ApprovalPolicy {
  return checkApprovalPolicy(typeof setting === 'string' ? { mode: setting } : setting);
}
