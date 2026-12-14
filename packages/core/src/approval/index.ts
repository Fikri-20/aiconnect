// Tool approval, also exported as `@tensorpass/aiconnect/approval`: the modes and rules a site writes, the pure
// decision order, the gate the conversation loop runs before each call, the Auto classifier, the instructions the SDK
// adds for the model and the default list of actions a site confirms.

export { APPROVAL_INSTRUCTIONS, withApprovalInstructions } from './approvalInstructions.ts';
export { blocked, DECLINED, DENIED, expired } from './approvalGate.ts';
export type { ConversationApproval, SettledUpdate } from './approvalGate.ts';
export {
  BLOCKS_IN_A_CONVERSATION, BLOCKS_IN_A_ROW, createApprovalMemory, noteApproval,
} from './approvalMemory.ts';
export type { ApprovalMemory } from './approvalMemory.ts';
export { approvalPolicyOf, DEFAULT_APPROVAL_TIMEOUT_MS } from './approvalPolicy.ts';
export type {
  ActionProof, ApprovalAnswer, ApprovalDecision, ApprovalEffect, ApprovalMode, ApprovalPolicy, ApprovalReason,
  ApprovalRequest, ApprovalRule, ApprovalSetting, ApprovalStatus, ApprovalUpdate, VerifyAction,
} from './approvalPolicy.ts';
export { classifierInput, classifierRequest, NO_VERDICT, readVerdict } from './classifier.ts';
export type { ClassifierInput, ClassifierVerdict } from './classifier.ts';
export { CONFIRMED_ACTIONS } from './confirmedActions.ts';
export type { ConfirmedAction } from './confirmedActions.ts';
export { decideApproval, matchingRule, namesTool } from './decideApproval.ts';
export type { ApprovalQuestion } from './decideApproval.ts';
