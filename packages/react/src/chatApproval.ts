// Tool approval in a chat: the conversation's memory of its approvals, and the approval a question's run takes, which
// writes each card and each settled call into the turn's tool activity. A card carries `decide` while it waits, and a
// call the Auto classifier blocked carries `allowAnyway` while it is the last turn's, so a site that draws its own
// interface renders both from the activity alone.

import type {
  ApprovalAnswer, ApprovalMemory, ApprovalRequest, ApprovalSetting, ApprovalStatus, ChatGuard, ConversationApproval,
  ToolCall, ToolDefinition,
} from '@tensorpass/aiconnect';
import { approvalPolicyOf } from '@tensorpass/aiconnect';
import type { ChatTurn, ToolActivity } from './useAiChat.ts';

// What the interface shows of a call's approval.
export interface ToolApproval {
  status: ApprovalStatus;
  // The classifier's reason, for a blocked call.
  reason?: string;
  // The tool's title, as its MCP server gives it.
  title?: string;
  // Whether the card offers to approve the tool for the rest of the conversation, which a site's `ask` rule forbids.
  offersKind?: boolean;
  // True on a card shown because Auto switched to Ask after too many blocks.
  fellBack?: boolean;
  // Set when a rule requires a second factor, so the card shows the factor's step in place of Approve.
  factor?: 'verify';
  // True while the site's second factor runs after the visitor chose Verify.
  verifying?: boolean;
}

type UpdateTurn = (change: (turn: ChatTurn) => ChatTurn) => void;

// The turn with the call's activity changed, or added at the end of its tools when the turn has none for it yet.
export function withActivity(turn: ChatTurn, call: ToolCall, change: (activity: ToolActivity) => ToolActivity,
  visible: boolean): ChatTurn {
  const known = turn.tools.some((activity) => activity.call.id === call.id);
  const tools = known
    ? turn.tools.map((activity) => (activity.call.id === call.id ? change(activity) : activity))
    : [...turn.tools, change({ call, result: null, visible })];
  return { ...turn, tools };
}

export interface RunApprovalOptions {
  setting: ApprovalSetting;
  memory: ApprovalMemory;
  guard: ChatGuard;
  updateTurn: UpdateTurn;
  // Runs the blocked call once, when the visitor allows it anyway from the last turn.
  allowAnyway: (call: ToolCall) => void;
  // Opens a paragraph for the text after a call that was settled without running.
  callShown: () => void;
}

function pendingCard(request: ApprovalRequest, decide: (answer: ApprovalAnswer) => void) {
  return (activity: ToolActivity): ToolActivity => ({
    ...activity,
    approval: {
      status: 'pending', title: request.tool.title, offersKind: request.reason === 'mode', fellBack: request.fellBack,
      ...(request.factor ? { factor: request.factor } : {}),
    },
    decide,
  });
}

function settledApproval(
  previous: ToolApproval | undefined, status: Exclude<ApprovalStatus, 'pending'>, reason: string | undefined,
  title: string | undefined,
): ToolApproval {
  const next: ToolApproval = { ...previous, status, reason, title };
  delete next.verifying;
  return next;
}

// The approval of one question's run. The answer of a card resolves once, and a card the run no longer waits for, as
// after Stop, takes no answer. When a rule asks for a second factor, confirming marks the card as verifying until
// `verifyAction` settles.
export function runApproval({ setting, memory, guard, updateTurn, allowAnyway, callShown }: RunApprovalOptions):
  ConversationApproval {
  return {
    policy: approvalPolicyOf(setting),
    memory,
    ask: (request) => new Promise<ApprovalAnswer>((resolve) => {
      let answered = false;
      const decide = (answer: ApprovalAnswer) => {
        if (answered) {
          return;
        }
        answered = true;
        if (request.factor === 'verify' && answer === 'approve') {
          updateTurn((turn) => withActivity(turn, request.call, (activity) => ({
            ...activity,
            approval: activity.approval ? { ...activity.approval, verifying: true } : activity.approval,
            decide: undefined,
          }), guard.toolVisible(request.call.name)));
        }
        resolve(answer);
      };
      updateTurn((turn) => withActivity(turn, request.call, pendingCard(request, decide),
        guard.toolVisible(request.call.name)));
    }),
    onUpdate: (call, { status, reason }, tool: ToolDefinition) => {
      if (status !== 'approved') {
        callShown();
      }
      updateTurn((turn) => withActivity(turn, call, (activity) => ({
        ...activity,
        approval: settledApproval(activity.approval, status, reason, tool.title),
        decide: undefined,
        allowAnyway: status === 'blocked' ? () => allowAnyway(call) : undefined,
      }), guard.toolVisible(call.name)));
    },
  };
}
