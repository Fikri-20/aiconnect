// Second factor verification in the conversation loop: a verify rule asks the visitor through the card's factor step,
// runs `verifyAction`, passes its proof to `callTool`, treats a wrong factor or a closed passkey prompt as declined,
// fails closed without `verifyAction` or on cosign rules, and honors timeouts and Stop while the factor runs.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DECLINED, DENIED } from './approval/approvalGate.ts';
import type { ConversationApproval } from './approval/approvalGate.ts';
import { createApprovalMemory } from './approval/approvalMemory.ts';
import type {
  ActionProof, ApprovalAnswer, ApprovalPolicy, ApprovalRequest, VerifyAction,
} from './approval/approvalPolicy.ts';
import { runConversation } from './toolLoop.ts';
import type { ChatMessage, ChatRequest, ProviderSession, ToolCall, ToolCallOptions, ToolSource } from './types.ts';

const ORDER: ToolCall = { id: 'o1', name: 'place_order', arguments: { title: 'Piranesi' } };
const QUESTION: ChatMessage[] = [{ role: 'system', content: 'You sell books.' }, { role: 'user', content: 'Order it' }];
const VERIFY_POLICY: ApprovalPolicy = { mode: 'trust', rules: [{ tool: 'place_order', effect: 'verify' }] };

const calling = (...calls: ToolCall[]): ChatMessage => ({ role: 'assistant', content: '', toolCalls: calls });
const says = (content: string): ChatMessage => ({ role: 'assistant', content });

function playedSession(replies: ChatMessage[]) {
  const requests: ChatRequest[] = [];
  const session: ProviderSession = {
    providerId: 'test', model: 'test',
    chat: async (request) => {
      requests.push(request);
      const message = replies.shift() as ChatMessage & { role: 'assistant' };
      return { message, finishReason: message.toolCalls?.length ? 'toolCalls' : 'stop', model: 'm' };
    },
  };
  return { session, requests };
}

function bookshop() {
  const ran: { name: string; args: Record<string, unknown>; options?: ToolCallOptions }[] = [];
  const tools: ToolSource = {
    listTools: async () => [
      { name: 'place_order', title: 'Place an order', description: 'Order a book', inputSchema: {} },
    ],
    callTool: async (name, args, options) => {
      ran.push({ name, args, options });
      return `${name} done`;
    },
  };
  return { tools, ran };
}

function answering(policy: ApprovalPolicy, answers: ApprovalAnswer[] = []) {
  const cards: ApprovalRequest[] = [];
  const updates: string[] = [];
  const approval: ConversationApproval = {
    policy,
    memory: createApprovalMemory(),
    ask: (request) => {
      cards.push(request);
      return Promise.resolve(answers.shift() ?? 'decline');
    },
    onUpdate: (call, update) => updates.push(`${call.id}:${update.status}`),
  };
  return { approval, cards, updates };
}

test('a verified call passes a string or object proof to callTool and runs once', async () => {
  const proofs: ActionProof[] = ['signed-token-1', { token: 'signed-token-2', method: 'webauthn' }];
  for (const proof of proofs) {
    const { tools, ran } = bookshop();
    const { session } = playedSession([calling(ORDER), says('Ordered.')]);
    const { approval, cards, updates } = answering(VERIFY_POLICY, ['approve']);
    const received: ToolCall[] = [];
    const added = await runConversation({
      session, tools, messages: QUESTION, approval,
      verifyAction: async (call) => {
        received.push(call);
        return proof;
      },
    });
    assert.equal(cards.length, 1);
    assert.equal(cards[0].factor, 'verify');
    assert.equal(cards[0].reason, 'rule');
    assert.deepEqual(received, [ORDER]);
    assert.equal(ran.length, 1);
    assert.deepEqual(ran[0].options?.approvalProof, proof);
    assert.deepEqual(updates, ['o1:approved']);
    assert.equal(added.at(-1)?.content, 'Ordered.');
  }
});

test('a wrong factor resolves as declined, runs nothing, and tells the model the visitor declined', async () => {
  const wrongValues: (ActionProof | null | undefined | false)[] = [null, undefined, false, '', '   '];
  for (const value of wrongValues) {
    const { tools, ran } = bookshop();
    const { session, requests } = playedSession([calling(ORDER), says('Alright, I did not order it.')]);
    const { approval, updates } = answering(VERIFY_POLICY, ['approve']);
    await runConversation({
      session, tools, messages: QUESTION, approval,
      verifyAction: async () => value,
    });
    assert.equal(ran.length, 0);
    assert.deepEqual(updates, ['o1:declined']);
    assert.deepEqual(requests[1].messages.at(-1), {
      role: 'tool', toolCallId: 'o1', name: 'place_order', content: DECLINED,
    });
  }
});

test('a closed passkey prompt or thrown error counts as declined and tells the model so', async () => {
  const failures: VerifyAction[] = [
    async () => {
      throw new DOMException('The operation was aborted', 'NotAllowedError');
    },
    () => {
      throw new Error('passkey prompt closed');
    },
  ];
  for (const verifyAction of failures) {
    const { tools, ran } = bookshop();
    const { session, requests } = playedSession([calling(ORDER), says('I did not order it.')]);
    const { approval, updates } = answering(VERIFY_POLICY, ['approve']);
    await runConversation({ session, tools, messages: QUESTION, approval, verifyAction });
    assert.equal(ran.length, 0);
    assert.deepEqual(updates, ['o1:declined']);
    assert.equal(requests[1].messages.at(-1)?.content, DECLINED);
  }
});

test('declining the card before verifying skips verifyAction and runs nothing', async () => {
  const { tools, ran } = bookshop();
  const { session, requests } = playedSession([calling(ORDER), says('I did not order it.')]);
  const { approval, updates } = answering(VERIFY_POLICY, ['decline']);
  let called = 0;
  await runConversation({
    session, tools, messages: QUESTION, approval,
    verifyAction: async () => {
      called += 1;
      return 'proof';
    },
  });
  assert.equal(called, 0);
  assert.equal(ran.length, 0);
  assert.deepEqual(updates, ['o1:declined']);
  assert.equal(requests[1].messages.at(-1)?.content, DECLINED);
});

test('a verify rule without verifyAction and cosign rules fail closed without showing a card', async () => {
  const cases: { policy: ApprovalPolicy; verifyAction?: VerifyAction }[] = [
    { policy: VERIFY_POLICY },
    { policy: { mode: 'trust', rules: [{ tool: 'place_order', effect: 'cosign' }] }, verifyAction: async () => 'p' },
    {
      policy: { mode: 'trust', rules: [{ tool: 'place_order', effect: ['verify', 'cosign'] }] },
      verifyAction: async () => 'p',
    },
  ];
  for (const { policy, verifyAction } of cases) {
    const { tools, ran } = bookshop();
    const { session, requests } = playedSession([calling(ORDER), says('Not allowed.')]);
    const { approval, cards, updates } = answering(policy, ['approve']);
    await runConversation({ session, tools, messages: QUESTION, approval, verifyAction });
    assert.equal(ran.length, 0);
    assert.equal(cards.length, 0);
    assert.deepEqual(updates, []);
    assert.equal(requests[1].messages.at(-1)?.content, DENIED);
  }
});

test('a verifyAction that exceeds the approval timeout expires without running the tool', async () => {
  const { tools, ran } = bookshop();
  const { session, requests } = playedSession([calling(ORDER), says('Timed out.')]);
  const { approval, updates } = answering(
    { mode: 'trust', timeoutMs: 25, rules: [{ tool: 'place_order', effect: 'verify' }] },
    ['approve'],
  );
  await runConversation({
    session, tools, messages: QUESTION, approval,
    verifyAction: () => new Promise(() => undefined),
  });
  assert.equal(ran.length, 0);
  assert.deepEqual(updates, ['o1:expired']);
  assert.match(String(requests[1].messages.at(-1)?.content), /did not answer the approval card within 1 minute,/);
});

test('a Stop while verifyAction is pending rejects at once and runs nothing', async () => {
  const { tools, ran } = bookshop();
  const { session } = playedSession([calling(ORDER), says('never read')]);
  const { approval, updates } = answering(VERIFY_POLICY, ['approve']);
  const stop = new AbortController();
  const run = runConversation({
    session, tools, messages: QUESTION, approval, signal: stop.signal,
    verifyAction: () => {
      setTimeout(() => stop.abort(new Error('stopped')), 5);
      return new Promise(() => undefined);
    },
  });
  await assert.rejects(run, /stopped/);
  assert.equal(ran.length, 0);
  assert.deepEqual(updates, []);
});
