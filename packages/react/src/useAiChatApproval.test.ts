// Tool approval in the hook: a call waits in its turn's tool activity with `decide` until the visitor approves or
// declines it, a Stop while it waits ends the turn, a hook with no `approval` runs the call with no card, and a call
// the Auto classifier blocked runs once with `allowAnyway` while the model's answer to it continues the turn.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import type {
  ActionProof, ChatMessage, ChatRequest, ChatResponse, ProviderSession, ToolCallOptions, ToolSource, VerifyAction,
} from '@tensorpass/aiconnect';
import { APPROVAL_INSTRUCTIONS } from '@tensorpass/aiconnect/approval';
import type { ApprovalSetting } from '@tensorpass/aiconnect/approval';
import type { ChatTurn } from './useAiChat.ts';
import { cells, connect, useAiChat } from './chatHook.testing.ts';

const ORDER = { id: 'o1', name: 'place_order', arguments: { title: 'Piranesi' } };

// A session that says it orders and asks for the order first, then answers with `answers`, and gives the classifier
// `verdicts`.
function orderSession(answers: string[], verdicts: string[] = []) {
  const requests: ChatRequest[] = [];
  const session: ProviderSession = {
    providerId: 'aiwallet', model: 'm',
    chat: async (request): Promise<ChatResponse> => {
      if (request.options?.responseFormat) {
        return { message: { role: 'assistant', content: verdicts.shift() ?? '' }, finishReason: 'stop', model: 'm' };
      }
      requests.push(request);
      if (requests.length === 1) {
        request.onText?.('Ordering.');
        return { message: { role: 'assistant', content: 'Ordering.', toolCalls: [ORDER] }, finishReason: 'toolCalls',
          model: 'm' };
      }
      const text = answers.shift() ?? 'Done.';
      request.onText?.(text);
      return { message: { role: 'assistant', content: text }, finishReason: 'stop', model: 'm' };
    },
  };
  return { session, requests };
}

function shop() {
  const ran: string[] = [];
  const proofs: (ActionProof | undefined)[] = [];
  const tools: ToolSource = {
    listTools: async () => [{ name: 'place_order', title: 'Place an order', description: 'Order', inputSchema: {} }],
    callTool: async (name, _args, options?: ToolCallOptions) => {
      ran.push(name);
      proofs.push(options?.approvalProof);
      return 'order 42 placed';
    },
  };
  return { tools, ran, proofs };
}

const turns = () => cells.values[5] as ChatTurn[];
const transcript = () => (cells.values[1] as { current: ChatMessage[] }).current;

// Resolves once the last turn's first tool waits for an answer.
async function card() {
  for (let tries = 0; tries < 500 && !turns().at(-1)?.tools[0]?.decide; tries += 1) {
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  return turns().at(-1)!.tools[0];
}

function useChatWith(
  session: ProviderSession, tools: ToolSource, approval?: ApprovalSetting, verifyAction?: VerifyAction,
) {
  connect(session);
  return useAiChat({ system: 'You sell books.', tools, approval, verifyAction });
}

test('a pending call waits with decide, and an approval runs it once', async () => {
  const { tools, ran } = shop();
  const chat = useChatWith(orderSession(['Ordered.']).session, tools, 'ask');
  const sent = chat.send('Order Piranesi');
  const waiting = await card();
  assert.deepEqual(waiting.approval, { status: 'pending', title: 'Place an order', offersKind: true,
    fellBack: false });
  assert.deepEqual(ran, []);
  waiting.decide?.('approve');
  await sent;
  const [activity] = turns()[0].tools;
  assert.equal(activity.approval?.status, 'approved');
  assert.equal(activity.decide, undefined);
  assert.equal(activity.result, 'order 42 placed');
  assert.deepEqual(ran, ['place_order']);
  assert.equal(turns()[0].answer, 'Ordering.\n\nOrdered.');
});

test('a declined call does not run, and the model\'s explanation ends the turn', async () => {
  const { tools, ran } = shop();
  const chat = useChatWith(orderSession(['I did not order it.']).session, tools, 'ask');
  const sent = chat.send('Order Piranesi');
  (await card()).decide?.('decline');
  await sent;
  assert.equal(turns()[0].tools[0].approval?.status, 'declined');
  assert.deepEqual(ran, []);
  // The text after a declined card opens a paragraph.
  assert.equal(turns()[0].answer, 'Ordering.\n\nI did not order it.');
});

test('a Stop while a card waits ends the turn as stopped, runs nothing and keeps nothing', async () => {
  const { tools, ran } = shop();
  const chat = useChatWith(orderSession([]).session, tools, 'ask');
  const sent = chat.send('Order Piranesi');
  await card();
  chat.stop();
  await sent;
  assert.equal(turns()[0].stopped, true);
  assert.equal(turns()[0].tools[0].approval?.status, 'pending');
  assert.deepEqual(ran, []);
  assert.equal(transcript().length, 1);
});

test('a hook with no approval runs the call with no card, and the model reads no approval instructions', async () => {
  const { tools, ran } = shop();
  const { session, requests } = orderSession(['Ordered.']);
  const chat = useChatWith(session, tools);
  await chat.send('Order Piranesi');
  assert.deepEqual(ran, ['place_order']);
  assert.equal(turns()[0].tools[0].approval, undefined);
  assert.ok(!String(requests[0].messages[0].content).includes(APPROVAL_INSTRUCTIONS));
});

test('a blocked call runs once with allowAnyway, and the model\'s answer continues the turn', async () => {
  const { tools, ran } = shop();
  const block = '{"allow":false,"reason":"The visitor did not confirm the order."}';
  const chat = useChatWith(orderSession(['The check blocked the order.', 'Your order is placed.'], [block]).session,
    tools, 'auto');
  await chat.send('Is Piranesi in stock?');
  const [blocked] = turns()[0].tools;
  assert.deepEqual(blocked.approval, { status: 'blocked', reason: 'The visitor did not confirm the order.',
    title: 'Place an order' });
  assert.deepEqual(ran, []);
  blocked.allowAnyway?.();
  await new Promise((resolve) => setTimeout(resolve, 20));
  const [allowed] = turns()[0].tools;
  assert.equal(allowed.approval?.status, 'approved');
  assert.equal(allowed.allowAnyway, undefined);
  assert.equal(allowed.result, 'order 42 placed');
  assert.deepEqual(ran, ['place_order']);
  assert.equal(turns()[0].answer, 'Ordering.\n\nThe check blocked the order.\n\nYour order is placed.');
  assert.equal(turns().length, 1);
});

const VERIFY_SETTING: ApprovalSetting = { mode: 'trust', rules: [{ tool: 'place_order', effect: 'verify' }] };

test('a verify rule marks the card verifying while verifyAction runs and passes the proof to the tool', async () => {
  const { tools, ran, proofs } = shop();
  let finishVerify!: (proof: ActionProof) => void;
  const verifyAction: VerifyAction = () => new Promise<ActionProof>((resolve) => {
    finishVerify = resolve;
  });
  const chat = useChatWith(orderSession(['Verified and ordered.']).session, tools, VERIFY_SETTING, verifyAction);
  const sent = chat.send('Order Piranesi');
  const waiting = await card();
  assert.deepEqual(waiting.approval, { status: 'pending', title: 'Place an order', offersKind: false,
    fellBack: false, factor: 'verify' });
  waiting.decide?.('approve');
  await new Promise((resolve) => setTimeout(resolve, 10));
  const pending = turns()[0].tools[0];
  assert.equal(pending.approval?.verifying, true);
  assert.equal(pending.decide, undefined);
  assert.deepEqual(ran, []);
  finishVerify('webauthn-proof-1');
  await sent;
  const [activity] = turns()[0].tools;
  assert.equal(activity.approval?.status, 'approved');
  assert.equal(activity.approval?.verifying, undefined);
  assert.deepEqual(ran, ['place_order']);
  assert.deepEqual(proofs, ['webauthn-proof-1']);
});

test('a wrong factor settles the verify card as declined without running the tool', async () => {
  const { tools, ran } = shop();
  const chat = useChatWith(orderSession(['I did not order it.']).session, tools, VERIFY_SETTING, async () => false);
  const sent = chat.send('Order Piranesi');
  (await card()).decide?.('approve');
  await sent;
  const [activity] = turns()[0].tools;
  assert.equal(activity.approval?.status, 'declined');
  assert.equal(activity.approval?.verifying, undefined);
  assert.deepEqual(ran, []);
  assert.equal(turns()[0].answer, 'Ordering.\n\nI did not order it.');
});

test('a closed passkey prompt settles the verify card as declined without running the tool', async () => {
  const { tools, ran } = shop();
  const closedPrompt: VerifyAction = async () => {
    throw new DOMException('The operation was aborted', 'NotAllowedError');
  };
  const chat = useChatWith(orderSession(['I did not order it.']).session, tools, VERIFY_SETTING, closedPrompt);
  const sent = chat.send('Order Piranesi');
  (await card()).decide?.('approve');
  await sent;
  const [activity] = turns()[0].tools;
  assert.equal(activity.approval?.status, 'declined');
  assert.equal(activity.approval?.verifying, undefined);
  assert.deepEqual(ran, []);
  assert.equal(turns()[0].answer, 'Ordering.\n\nI did not order it.');
});
