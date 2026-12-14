// The approval gate the conversation loop runs between refusing a call it cannot run and running it. It takes the
// decision of the pure decision order and carries it out: a card the visitor answers within the policy's delay, the
// Auto classifier, or a refusal. A call that does not run gives the model a tool error that says why, so the model
// can explain it to the visitor or take another way. Stop rejects a card that waits, and the conversation ends.

import { toolError } from '../toolError.ts';
import type { ActionProof, ChatMessage, ProviderSession, ToolCall, ToolDefinition } from '../types.ts';
import { untilStopped } from '../untilStopped.ts';
import { DEFAULT_APPROVAL_TIMEOUT_MS } from './approvalPolicy.ts';
import type {
  ApprovalAnswer, ApprovalPolicy, ApprovalRequest, ApprovalStatus, ApprovalUpdate, VerifyAction,
} from './approvalPolicy.ts';
import { createApprovalMemory, noteApproval, noteBlock } from './approvalMemory.ts';
import type { ApprovalMemory } from './approvalMemory.ts';
import { classifierInput, classifyCall } from './classifier.ts';
import { decideApproval } from './decideApproval.ts';

// What a conversation with approval takes. `ask` shows the card and resolves with the visitor's answer; the gate
// enforces the delay and Stop, so a card left open is no concern of the interface. `onUpdate` tells the interface
// how a call that did not simply run was settled, with the tool it calls; the model's text after a declined, expired
// or blocked call opens a paragraph, as after a call that ran. The memory is the conversation's: a chat
// keeps one from question to question, and a run without it starts a fresh one.
export interface ConversationApproval {
  policy: ApprovalPolicy;
  ask: (request: ApprovalRequest) => Promise<ApprovalAnswer>;
  onUpdate?: (call: ToolCall, update: SettledUpdate, tool: ToolDefinition) => void;
  memory?: ApprovalMemory;
}

// An update once the call is settled: a card that waits is the business of `ask`.
export type SettledUpdate = ApprovalUpdate & { status: Exclude<ApprovalStatus, 'pending'> };

export interface GateContext {
  approval: ConversationApproval;
  memory: ApprovalMemory;
  session: ProviderSession;
  // The conversation so far as the site gave it and as the run added to it, without the SDK's approval instructions.
  messages: ChatMessage[];
  offered: ToolDefinition[];
  verifyAction?: VerifyAction;
  signal?: AbortSignal;
}

// The outcome of the approval gate: a tool error in place of the call's run, or permission to run with any proof
// the site's second factor resolved to.
export type GateOutcome = { refusal: string } | { refusal: null; proof?: ActionProof };

const EXPIRED = Symbol('expired');
const FAILED = Symbol('failed');

const MINUTE = 60_000;
// Node.js and browsers keep a `setTimeout` delay in a 32-bit signed integer; any larger value overflows to 1 ms.
const MAX_TIMER_MS = 2_147_483_647;

export const DENIED = toolError('this site does not allow this action, so it did not run');
export const DECLINED = toolError(
  'the visitor declined this action, so it did not run. Call it again only if the visitor asks you to.',
);

export function expired(timeoutMs: number): string {
  const minutes = Math.max(1, Math.round(timeoutMs / MINUTE));
  const delay = `${minutes} minute${minutes === 1 ? '' : 's'}`;
  return toolError(`the visitor did not answer the approval card within ${delay}, so the action did not run. Call it `
    + 'again only if the visitor asks you to.');
}

export function blocked(reason: string): string {
  return toolError(`a safety check blocked this action, so it did not run. ${reason} Take another way, or ask the `
    + 'visitor to confirm exactly this action.');
}

// The conversation's memory of its approvals: the one the site keeps, or a fresh one for a run alone.
export function memoryOf(approval: ConversationApproval): ApprovalMemory {
  return approval.memory ?? createApprovalMemory();
}

// The policy as it applies now: Auto runs as Ask once the classifier blocked too often.
function policyNow({ policy }: ConversationApproval, memory: ApprovalMemory): ApprovalPolicy {
  return policy.mode === 'auto' && memory.fellBack ? { ...policy, mode: 'ask' } : policy;
}

// Resolves to `EXPIRED` after `delayMs`, chaining timers when the delay exceeds `MAX_TIMER_MS`.
function scheduleExpiry(delayMs: number): { promise: Promise<typeof EXPIRED>; cancel: () => void } {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let cancelled = false;
  let remaining = delayMs;

  const promise = new Promise<typeof EXPIRED>((resolve) => {
    const step = () => {
      if (cancelled) {
        return;
      }
      const chunk = Math.min(remaining, MAX_TIMER_MS);
      remaining -= chunk;
      timer = setTimeout(() => {
        if (cancelled) {
          return;
        }
        if (remaining > 0) {
          step();
          return;
        }
        resolve(EXPIRED);
      }, chunk);
    };
    step();
  });

  const cancel = () => {
    cancelled = true;
    clearTimeout(timer);
  };

  return { promise, cancel };
}

// `Infinity` and finite delays of 2^84 ms or more cannot shrink by `MAX_TIMER_MS` in IEEE 754 doubles, so they wait
// without a timer. The policy holds no other delay that is not above 0 (checkApprovalPolicy).
function neverExpires(timeoutMs: number): boolean {
  return timeoutMs - MAX_TIMER_MS === timeoutMs;
}

// The outcome of `work`, `EXPIRED` once the delay passes, or Stop's reason as soon as the visitor stops.
async function withinTimeout<T>(
  work: Promise<T>, timeoutMs: number, signal?: AbortSignal,
): Promise<T | typeof EXPIRED> {
  if (signal?.aborted || neverExpires(timeoutMs)) {
    return untilStopped(work, signal);
  }
  const expiry = scheduleExpiry(timeoutMs);
  try {
    return await untilStopped(Promise.race([work, expiry.promise]), signal);
  } finally {
    expiry.cancel();
  }
}

function isValidProof(value: unknown): value is ActionProof {
  if (typeof value === 'string') {
    return value.trim().length > 0;
  }
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// Runs the site's second factor within the remaining delay. A wrong code, empty proof or closed prompt resolves to
// `FAILED`, while Stop rejects with its abort reason immediately.
async function runFactor(
  verifyAction: VerifyAction, call: ToolCall, timeoutMs: number, signal?: AbortSignal,
): Promise<ActionProof | typeof EXPIRED | typeof FAILED> {
  signal?.throwIfAborted();
  const attempt: Promise<ActionProof | typeof FAILED> = Promise.resolve().then(() => verifyAction(call)).then(
    (value): ActionProof | typeof FAILED => (isValidProof(value) ? value : FAILED),
    (): typeof FAILED => FAILED,
  );
  const outcome = await withinTimeout(attempt, timeoutMs, signal);
  signal?.throwIfAborted();
  return outcome;
}

async function askVisitor(context: GateContext, request: ApprovalRequest): Promise<GateOutcome> {
  const { approval, memory } = context;
  const timeoutMs = approval.policy.timeoutMs ?? DEFAULT_APPROVAL_TIMEOUT_MS;
  const answer = await withinTimeout(approval.ask(request), timeoutMs, context.signal);
  if (answer === EXPIRED) {
    approval.onUpdate?.(request.call, { status: 'expired' }, request.tool);
    return { refusal: expired(timeoutMs) };
  }
  if (answer === 'decline') {
    approval.onUpdate?.(request.call, { status: 'declined' }, request.tool);
    return { refusal: DECLINED };
  }
  if (answer === 'approveKind' && request.reason === 'mode') {
    memory.approvedKinds.add(request.call.name);
  }
  noteApproval(memory);
  approval.onUpdate?.(request.call, { status: 'approved' }, request.tool);
  return { refusal: null };
}

async function verifyVisitor(context: GateContext, call: ToolCall, tool: ToolDefinition): Promise<GateOutcome> {
  const { approval, memory, verifyAction, signal } = context;
  if (!verifyAction) {
    return { refusal: DENIED };
  }
  const timeoutMs = approval.policy.timeoutMs ?? DEFAULT_APPROVAL_TIMEOUT_MS;
  const startedAt = Date.now();
  const request: ApprovalRequest = { call, tool, reason: 'rule', fellBack: false, factor: 'verify', signal };
  const answer = await withinTimeout(approval.ask(request), timeoutMs, signal);
  if (answer === EXPIRED) {
    approval.onUpdate?.(call, { status: 'expired' }, tool);
    return { refusal: expired(timeoutMs) };
  }
  if (answer === 'decline') {
    approval.onUpdate?.(call, { status: 'declined' }, tool);
    return { refusal: DECLINED };
  }
  signal?.throwIfAborted();
  const remainingMs = neverExpires(timeoutMs) ? timeoutMs : timeoutMs - (Date.now() - startedAt);
  const proof = remainingMs > 0 ? await runFactor(verifyAction, call, remainingMs, signal) : EXPIRED;
  if (proof === EXPIRED) {
    approval.onUpdate?.(call, { status: 'expired' }, tool);
    return { refusal: expired(timeoutMs) };
  }
  if (proof === FAILED) {
    approval.onUpdate?.(call, { status: 'declined' }, tool);
    return { refusal: DECLINED };
  }
  noteApproval(memory);
  approval.onUpdate?.(call, { status: 'approved' }, tool);
  return { refusal: null, proof };
}

async function classify(context: GateContext, call: ToolCall, tool: ToolDefinition): Promise<GateOutcome> {
  const input = classifierInput(context.messages, context.offered, call, tool);
  const verdict = await classifyCall(context.session, input, context.signal);
  if (verdict.allow) {
    noteApproval(context.memory);
    return { refusal: null };
  }
  noteBlock(context.memory);
  context.approval.onUpdate?.(call, { status: 'blocked', reason: verdict.reason }, tool);
  return { refusal: blocked(verdict.reason) };
}

// The tool error that takes the place of the call's run, or `{ refusal: null }` with any second factor proof.
export async function gateToolCall(context: GateContext, call: ToolCall): Promise<GateOutcome> {
  const { memory } = context;
  const tool = context.offered.find((definition) => definition.name === call.name);
  const policy = policyNow(context.approval, memory);
  const decision = decideApproval({ call, tool, policy, approvedKinds: memory.approvedKinds });
  if (!tool) {
    return { refusal: DENIED };
  }
  switch (decision.verdict) {
    case 'run':
      return { refusal: null };
    case 'deny':
      return { refusal: DENIED };
    case 'classify':
      return classify(context, call, tool);
    case 'ask': {
      const reason = decision.reason === 'rule' ? 'rule' : 'mode';
      const fellBack = reason === 'mode' && memory.fellBack;
      return askVisitor(context, { call, tool, reason, fellBack, signal: context.signal });
    }
    case 'verify':
      return verifyVisitor(context, call, tool);
    // Cosign flows land in a later issue; fail closed until they are wired into the gate.
    case 'cosign':
    case 'verifyAndCosign':
      return { refusal: DENIED };
  }
}
