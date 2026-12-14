// The approval gate in the conversation loop: a run without `approval` unchanged, the approval instructions the model
// reads, a card approved, declined, left to expire or stopped, a kind approved for the conversation, a read only
// tool, the Auto classifier's allow and block with its fallback to Ask after 3 blocks in a row or 20 in the
// conversation, a blocked call allowed anyway, and a deny rule in Trust.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import type { ConversationApproval } from './approval/approvalGate.ts';
import { DECLINED, DENIED } from './approval/approvalGate.ts';
import { APPROVAL_INSTRUCTIONS } from './approval/approvalInstructions.ts';
import { createApprovalMemory } from './approval/approvalMemory.ts';
import { approvalPolicyOf } from './approval/approvalPolicy.ts';
import type { ApprovalAnswer, ApprovalPolicy, ApprovalRequest } from './approval/approvalPolicy.ts';
import { runConversation } from './toolLoop.ts';
import type { ChatMessage, ChatRequest, ProviderSession, ToolCall, ToolSource } from './types.ts';

// A session that answers the conversation's model with `replies` and the classifier with `verdicts`, in order.
function playedSession(replies: ChatMessage[], verdicts: string[] = []) {
  const requests: ChatRequest[] = [];
  const classified: ChatRequest[] = [];
  const session: ProviderSession = {
    providerId: 'test', model: 'test',
    chat: async (request) => {
      if (request.options?.responseFormat) {
        classified.push(request);
        return { message: { role: 'assistant', content: verdicts.shift() ?? '' }, finishReason: 'stop', model: 'm' };
      }
      requests.push(request);
      const message = replies.shift() as ChatMessage & { role: 'assistant' };
      return { message, finishReason: message.toolCalls?.length ? 'toolCalls' : 'stop', model: 'm' };
    },
  };
  return { session, requests, classified };
}

function bookshop() {
  const ran: ToolCall['arguments'][] = [];
  const tools: ToolSource = {
    listTools: async () => [
      { name: 'search_books', description: 'Search', inputSchema: {}, annotations: { readOnlyHint: true } },
      { name: 'place_order', title: 'Place an order', description: 'Order a book', inputSchema: {} },
    ],
    callTool: async (name, args) => {
      ran.push({ name, ...args });
      return `${name} done`;
    },
  };
  return { tools, ran };
}

const ORDER: ToolCall = { id: 'o1', name: 'place_order', arguments: { title: 'Piranesi' } };
const calling = (...calls: ToolCall[]): ChatMessage => ({ role: 'assistant', content: '', toolCalls: calls });
const says = (content: string): ChatMessage => ({ role: 'assistant', content });
const ALLOW = '{"allow":true,"reason":"The visitor asked."}';
const BLOCK = '{"allow":false,"reason":"The visitor did not ask for an order."}';

// An approval that answers each card with the next of `answers`, and notes the cards and the updates.
function answering(policy: ApprovalPolicy, answers: (ApprovalAnswer | 'never')[] = []) {
  const cards: ApprovalRequest[] = [];
  const updates: string[] = [];
  const approval: ConversationApproval = {
    policy,
    memory: createApprovalMemory(),
    ask: (request) => {
      cards.push(request);
      const answer = answers.shift() ?? 'never';
      return answer === 'never' ? new Promise(() => undefined) : Promise.resolve(answer);
    },
    onUpdate: (call, update) => updates.push(`${call.id}:${update.status}${update.reason ? `:${update.reason}` : ''}`),
  };
  return { approval, cards, updates };
}

const QUESTION: ChatMessage[] = [{ role: 'system', content: 'You sell books.' }, { role: 'user', content: 'Order it' }];

test('a run without `approval` runs the call at once and adds no instructions', async () => {
  const { tools, ran } = bookshop();
  const { session, requests } = playedSession([calling(ORDER), says('Ordered.')]);
  await runConversation({ session, tools, messages: QUESTION });
  assert.equal(ran.length, 1);
  assert.equal(requests[0].messages[0].content, 'You sell books.');
});

test('with `approval`, the model reads the approval instructions after the site\'s own', async () => {
  const { tools } = bookshop();
  const { session, requests } = playedSession([says('Hello.')]);
  await runConversation({ session, tools, messages: QUESTION, approval: answering({ mode: 'trust' }).approval });
  assert.equal(requests[0].messages[0].content, `You sell books.\n\n${APPROVAL_INSTRUCTIONS}`);
  assert.match(APPROVAL_INSTRUCTIONS, /in one sentence what you are about to do and why/);
  assert.match(APPROVAL_INSTRUCTIONS, /ask them which one they mean and do not guess an identifier/);
  assert.match(APPROVAL_INSTRUCTIONS, /declined the action, that their approval expired/);
});

test('an approved card runs the call once', async () => {
  const { tools, ran } = bookshop();
  const { session } = playedSession([calling(ORDER), says('Ordered.')]);
  const { approval, cards, updates } = answering({ mode: 'ask' }, ['approve']);
  const added = await runConversation({ session, tools, messages: QUESTION, approval });
  assert.deepEqual(ran, [{ name: 'place_order', title: 'Piranesi' }]);
  assert.equal(cards.length, 1);
  assert.equal(cards[0].tool.title, 'Place an order');
  assert.equal(cards[0].reason, 'mode');
  assert.deepEqual(updates, ['o1:approved']);
  assert.equal(added.at(-1)?.content, 'Ordered.');
});

test('a declined card runs nothing, and the model reads that the visitor declined', async () => {
  const { tools, ran } = bookshop();
  const { session, requests } = playedSession([calling(ORDER), says('Alright, I did not order it.')]);
  const { approval, updates } = answering({ mode: 'ask' }, ['decline']);
  await runConversation({ session, tools, messages: QUESTION, approval });
  assert.equal(ran.length, 0);
  assert.deepEqual(updates, ['o1:declined']);
  assert.deepEqual(requests[1].messages.at(-1), { role: 'tool', toolCallId: 'o1', name: 'place_order',
    content: DECLINED });
});

const MAX_TIMER_MS = 2_147_483_647;
const THIRTY_DAYS = 30 * 24 * 60 * 60_000;
const SIXTY_DAYS = 60 * 24 * 60 * 60_000;

// An approval whose card stays open until the test calls `answer`, and resolves `shown` as soon as the card opens.
function openCard(policy: ApprovalPolicy) {
  const { approval, updates } = answering(policy);
  let markShown!: () => void;
  let answer!: (value: ApprovalAnswer) => void;
  const shown = new Promise<void>((resolve) => {
    markShown = resolve;
  });
  approval.ask = () => {
    markShown();
    return new Promise<ApprovalAnswer>((resolve) => {
      answer = resolve;
    });
  };
  return { approval, updates, shown, answer: (value: ApprovalAnswer) => answer(value) };
}

test('a card left unanswered past the delay counts as declined', async () => {
  const { tools, ran } = bookshop();
  const { session, requests } = playedSession([calling(ORDER), says('No answer, so nothing was ordered.')]);
  const { approval, updates } = answering({ mode: 'ask', timeoutMs: 20 }, ['never']);
  await runConversation({ session, tools, messages: QUESTION, approval });
  assert.equal(ran.length, 0);
  assert.deepEqual(updates, ['o1:expired']);
  assert.match(String(requests[1].messages.at(-1)?.content), /did not answer the approval card within 1 minute,/);
});

test('a card with a delay of Infinity or longer than 24.8 days waits for the visitor\'s answer', async () => {
  for (const timeoutMs of [Infinity, THIRTY_DAYS]) {
    const { tools, ran } = bookshop();
    const { session } = playedSession([calling(ORDER), says('Ordered.')]);
    const { approval, updates } = answering({ mode: 'ask', timeoutMs });
    approval.ask = () => new Promise<ApprovalAnswer>((resolve) => {
      setTimeout(() => resolve('approve'), 20);
    });
    await runConversation({ session, tools, messages: QUESTION, approval });
    assert.deepEqual(ran, [{ name: 'place_order', title: 'Piranesi' }], `timeoutMs=${timeoutMs}`);
    assert.deepEqual(updates, ['o1:approved'], `timeoutMs=${timeoutMs}`);
  }
});

test('a card with a delay longer than 24.8 days expires once the full delay passes', async (context) => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const { tools, ran } = bookshop();
  const { session, requests } = playedSession([calling(ORDER), says('No answer, so nothing was ordered.')]);
  const { approval, updates, shown } = openCard({ mode: 'ask', timeoutMs: THIRTY_DAYS });
  let finished = false;
  const run = runConversation({ session, tools, messages: QUESTION, approval }).then(() => {
    finished = true;
  });

  await shown;
  context.mock.timers.tick(1);
  await setImmediate();
  assert.equal(finished, false);
  assert.deepEqual(updates, []);

  context.mock.timers.tick(MAX_TIMER_MS - 1);
  await setImmediate();
  assert.equal(finished, false);
  assert.deepEqual(updates, []);

  context.mock.timers.tick(THIRTY_DAYS - MAX_TIMER_MS - 1);
  await setImmediate();
  assert.equal(finished, false);
  assert.deepEqual(updates, []);

  context.mock.timers.tick(1);
  await run;
  assert.equal(finished, true);
  assert.equal(ran.length, 0);
  assert.deepEqual(updates, ['o1:expired']);
  assert.match(String(requests[1].messages.at(-1)?.content), /did not answer the approval card within 43200 minutes,/);
});

test('a card at the 32-bit timer boundary schedules 1 timer at MAX_TIMER_MS and 2 at MAX_TIMER_MS + 1',
  async (context) => {
    context.mock.timers.enable({ apis: ['setTimeout'] });
    const scheduled = context.mock.method(globalThis, 'setTimeout');

    const exact = openCard({ mode: 'ask', timeoutMs: MAX_TIMER_MS });
    const exactRun = runConversation({
      session: playedSession([calling(ORDER), says('No answer.')]).session,
      tools: bookshop().tools, messages: QUESTION, approval: exact.approval,
    });
    await exact.shown;
    context.mock.timers.tick(MAX_TIMER_MS);
    await exactRun;
    assert.deepEqual(exact.updates, ['o1:expired']);
    assert.deepEqual(scheduled.mock.calls.map((call) => call.arguments[1]), [MAX_TIMER_MS]);

    scheduled.mock.resetCalls();
    const over = openCard({ mode: 'ask', timeoutMs: MAX_TIMER_MS + 1 });
    let finished = false;
    const overRun = runConversation({
      session: playedSession([calling(ORDER), says('No answer.')]).session,
      tools: bookshop().tools, messages: QUESTION, approval: over.approval,
    }).then(() => {
      finished = true;
    });
    await over.shown;
    context.mock.timers.tick(MAX_TIMER_MS);
    await setImmediate();
    assert.equal(finished, false);
    assert.deepEqual(over.updates, []);

    context.mock.timers.tick(1);
    await overRun;
    assert.equal(finished, true);
    assert.deepEqual(over.updates, ['o1:expired']);
    assert.deepEqual(scheduled.mock.calls.map((call) => call.arguments[1]), [MAX_TIMER_MS, 1]);
  });

test('a card with a 60-day delay chains 3 timers and expires only after the full delay', async (context) => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const scheduled = context.mock.method(globalThis, 'setTimeout');
  const { tools, ran } = bookshop();
  const { session, requests } = playedSession([calling(ORDER), says('No answer.')]);
  const { approval, updates, shown } = openCard({ mode: 'ask', timeoutMs: SIXTY_DAYS });
  let finished = false;
  const run = runConversation({ session, tools, messages: QUESTION, approval }).then(() => {
    finished = true;
  });

  await shown;
  context.mock.timers.tick(MAX_TIMER_MS);
  await setImmediate();
  assert.equal(finished, false);

  context.mock.timers.tick(MAX_TIMER_MS);
  await setImmediate();
  assert.equal(finished, false);
  assert.deepEqual(updates, []);

  context.mock.timers.tick(SIXTY_DAYS - 2 * MAX_TIMER_MS);
  await run;
  assert.equal(finished, true);
  assert.equal(ran.length, 0);
  assert.deepEqual(updates, ['o1:expired']);
  assert.deepEqual(
    scheduled.mock.calls.map((call) => call.arguments[1]),
    [MAX_TIMER_MS, MAX_TIMER_MS, SIXTY_DAYS - 2 * MAX_TIMER_MS],
  );
  assert.match(String(requests[1].messages.at(-1)?.content), /did not answer the approval card within 86400 minutes,/);
});

test('answering during a chunked delay clears the active timer, and unshrinkable delays schedule none',
  async (context) => {
    context.mock.timers.enable({ apis: ['setTimeout'] });
    const scheduled = context.mock.method(globalThis, 'setTimeout');
    const cleared = context.mock.method(globalThis, 'clearTimeout');

    for (const timeoutMs of [Infinity, Number.MAX_VALUE]) {
      const { tools, ran } = bookshop();
      const card = openCard({ mode: 'ask', timeoutMs });
      const run = runConversation({
        session: playedSession([calling(ORDER), says('Ordered.')]).session,
        tools, messages: QUESTION, approval: card.approval,
      });
      await card.shown;
      assert.equal(scheduled.mock.callCount(), 0);
      card.answer('approve');
      await run;
      assert.deepEqual(ran, [{ name: 'place_order', title: 'Piranesi' }]);
      assert.deepEqual(card.updates, ['o1:approved']);
    }

    const { tools, ran } = bookshop();
    const { session } = playedSession([calling(ORDER), says('Ordered.')]);
    const long = openCard({ mode: 'ask', timeoutMs: THIRTY_DAYS });
    const run = runConversation({ session, tools, messages: QUESTION, approval: long.approval });
    await long.shown;
    context.mock.timers.tick(MAX_TIMER_MS);
    await setImmediate();
    assert.deepEqual(
      scheduled.mock.calls.map((call) => call.arguments[1]),
      [MAX_TIMER_MS, THIRTY_DAYS - MAX_TIMER_MS],
    );
    long.answer('approve');
    await run;

    const activeTimer = scheduled.mock.calls[1].result;
    assert.ok(cleared.mock.calls.some((call) => call.arguments[0] === activeTimer));
    assert.deepEqual(ran, [{ name: 'place_order', title: 'Piranesi' }]);
    assert.deepEqual(long.updates, ['o1:approved']);
    context.mock.timers.tick(THIRTY_DAYS);
    await setImmediate();
    assert.equal(scheduled.mock.callCount(), 2);
  });

test('a Stop before or during a long or infinite delay rejects at once with no lingering timer', async (context) => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const scheduled = context.mock.method(globalThis, 'setTimeout');
  const cleared = context.mock.method(globalThis, 'clearTimeout');

  const preStop = new AbortController();
  const { tools: preTools, ran: preRan } = bookshop();
  const pre = answering({ mode: 'ask', timeoutMs: THIRTY_DAYS });
  pre.approval.ask = () => {
    preStop.abort(new Error('stopped'));
    return new Promise(() => undefined);
  };
  await assert.rejects(
    runConversation({
      session: playedSession([calling(ORDER), says('never read')]).session,
      tools: preTools, messages: QUESTION, approval: pre.approval, signal: preStop.signal,
    }),
    /stopped/,
  );
  assert.equal(scheduled.mock.callCount(), 0);
  assert.equal(preRan.length, 0);
  assert.deepEqual(pre.updates, []);

  for (const timeoutMs of [Infinity, THIRTY_DAYS]) {
    const { tools, ran } = bookshop();
    const { session } = playedSession([calling(ORDER), says('never read')]);
    const stop = new AbortController();
    const card = openCard({ mode: 'ask', timeoutMs });
    const run = runConversation({ session, tools, messages: QUESTION, approval: card.approval, signal: stop.signal });
    await card.shown;
    if (timeoutMs === THIRTY_DAYS) {
      context.mock.timers.tick(MAX_TIMER_MS);
      await setImmediate();
    }
    stop.abort(new Error('stopped'));
    await assert.rejects(run, /stopped/);
    assert.equal(ran.length, 0);
    assert.deepEqual(card.updates, []);
  }

  assert.deepEqual(
    scheduled.mock.calls.map((call) => call.arguments[1]),
    [MAX_TIMER_MS, THIRTY_DAYS - MAX_TIMER_MS],
  );
  const activeTimer = scheduled.mock.calls[1].result;
  assert.ok(cleared.mock.calls.some((call) => call.arguments[0] === activeTimer));
  context.mock.timers.tick(THIRTY_DAYS);
  await setImmediate();
  assert.equal(scheduled.mock.callCount(), 2);
});

test('a delay that is not above 0 is refused before the model is asked, as approvalPolicyOf refuses it', async () => {
  for (const timeoutMs of [0, -5_000, -Infinity, Number.NaN]) {
    const { tools, ran } = bookshop();
    const { session, requests } = playedSession([calling(ORDER), says('No answer.')]);
    const { approval } = answering({ mode: 'ask', timeoutMs });
    await assert.rejects(runConversation({ session, tools, messages: QUESTION, approval }), RangeError);
    assert.throws(() => approvalPolicyOf({ mode: 'ask', timeoutMs }), RangeError);
    assert.equal(requests.length, 0);
    assert.equal(ran.length, 0);
  }
});

test('a Stop while a card waits ends the conversation at once and runs nothing', async () => {
  const { tools, ran } = bookshop();
  const { session } = playedSession([calling(ORDER), says('never read')]);
  const stop = new AbortController();
  const { approval } = answering({ mode: 'ask' }, ['never']);
  approval.ask = (request) => {
    setTimeout(() => stop.abort(new Error('stopped')), 5);
    const late = (resolve: (answer: ApprovalAnswer) => void) => request.signal?.addEventListener('abort',
      () => resolve('approve'));
    return new Promise<ApprovalAnswer>(late);
  };
  await assert.rejects(runConversation({ session, tools, messages: QUESTION, approval, signal: stop.signal }),
    /stopped/);
  assert.equal(ran.length, 0);
});

test('a kind approved for the conversation runs its later calls with no card, in this run and the next', async () => {
  const { tools, ran } = bookshop();
  const second = { ...ORDER, id: 'o2', arguments: { title: 'Gilead' } };
  const { approval, cards } = answering({ mode: 'ask' }, ['approveKind']);
  const first = playedSession([calling(ORDER, second), says('Both ordered.')]);
  await runConversation({ session: first.session, tools, messages: QUESTION, approval });
  const next = playedSession([calling({ ...ORDER, id: 'o3' }), says('Ordered again.')]);
  await runConversation({ session: next.session, tools, messages: QUESTION, approval });
  assert.equal(cards.length, 1);
  assert.equal(ran.length, 3);
});

test('a read only tool runs with no card and no classifier', async () => {
  const { tools, ran } = bookshop();
  const search = { id: 's1', name: 'search_books', arguments: {} };
  for (const mode of ['ask', 'auto'] as const) {
    const { session, classified } = playedSession([calling(search), says('Found it.')]);
    const { approval, cards } = answering({ mode });
    await runConversation({ session, tools, messages: QUESTION, approval });
    assert.equal(cards.length, 0, mode);
    assert.equal(classified.length, 0, mode);
  }
  assert.equal(ran.length, 2);
});

test('a deny rule refuses the call in Trust, and an ask rule shows a card with no "approve this kind"', async () => {
  const { tools, ran } = bookshop();
  const denied = playedSession([calling(ORDER), says('This shop does not take orders here.')]);
  const deny = answering({ mode: 'trust', rules: [{ tool: 'place_*', effect: 'deny' }] });
  await runConversation({ session: denied.session, tools, messages: QUESTION, approval: deny.approval });
  assert.equal(denied.requests[1].messages.at(-1)?.content, DENIED);
  const asked = playedSession([calling(ORDER), says('Ordered.')]);
  const ask = answering({ mode: 'trust', rules: [{ tool: 'place_order', effect: 'ask' }] }, ['approveKind']);
  await runConversation({ session: asked.session, tools, messages: QUESTION, approval: ask.approval });
  assert.equal(ask.cards[0].reason, 'rule');
  assert.equal(ask.approval.memory?.approvedKinds.size, 0, 'a rule that asks keeps asking');
  assert.equal(ran.length, 1);
});

test('in Auto, the classifier lets a call run or blocks it, and the model reads the reason', async () => {
  const { tools, ran } = bookshop();
  const allowed = playedSession([calling(ORDER), says('Ordered.')], [ALLOW]);
  const auto = answering({ mode: 'auto' });
  await runConversation({ session: allowed.session, tools, messages: QUESTION, approval: auto.approval });
  assert.equal(ran.length, 1);
  const refused = playedSession([calling(ORDER), says('I could not order it.')], [BLOCK]);
  await runConversation({ session: refused.session, tools, messages: QUESTION, approval: auto.approval });
  assert.equal(ran.length, 1);
  assert.deepEqual(auto.updates, ['o1:blocked:The visitor did not ask for an order.']);
  assert.match(String(refused.requests[1].messages.at(-1)?.content), /safety check blocked this action.*did not ask/);
  assert.equal(auto.cards.length, 0);
});

test('the classifier reads the visitor\'s messages and the earlier calls, and no tool result', async () => {
  const { tools } = bookshop();
  const search = { id: 's1', name: 'search_books', arguments: {} };
  const { session, classified } = playedSession([calling(search), calling(ORDER), says('Ordered.')], [ALLOW]);
  await runConversation({ session, tools, messages: QUESTION, approval: answering({ mode: 'auto' }).approval });
  const input = String(classified[0].messages[1].content);
  assert.match(input, /"visitorMessages": \[\n\s+"Order it"\n\s+\]/);
  assert.match(input, /"system": "You sell books."/);
  assert.ok(!input.includes('search_books done'), 'the search\'s result stays out');
  assert.ok(!input.includes(APPROVAL_INSTRUCTIONS.slice(0, 40)), 'the SDK\'s own instructions stay out');
});

test('3 blocks in a row switch Auto to Ask, and an approval on the card switches it back', async () => {
  const { tools } = bookshop();
  const calls = [1, 2, 3].map((n) => ({ ...ORDER, id: `o${n}` }));
  const auto = answering({ mode: 'auto' }, ['approve']);
  const blocked = playedSession([calling(...calls), calling({ ...ORDER, id: 'o4' }), says('Ordered.')],
    [BLOCK, BLOCK, BLOCK]);
  await runConversation({ session: blocked.session, tools, messages: QUESTION, approval: auto.approval });
  assert.equal(blocked.classified.length, 3);
  assert.equal(auto.cards.length, 1, 'the fourth call shows a card');
  assert.equal(auto.cards[0].fellBack, true);
  const again = playedSession([calling({ ...ORDER, id: 'o5' }), says('Ordered.')], [ALLOW]);
  await runConversation({ session: again.session, tools, messages: QUESTION, approval: auto.approval });
  assert.equal(again.classified.length, 1, 'Auto is back after the approval');
});

test('after the switch to Ask, a declined card keeps the chat in Ask', async () => {
  const { tools } = bookshop();
  const auto = answering({ mode: 'auto' }, ['decline', 'approve']);
  const calls = [1, 2, 3, 4].map((n) => ({ ...ORDER, id: `o${n}` }));
  const first = playedSession([calling(...calls), says('Not ordered.')], [BLOCK, BLOCK, BLOCK]);
  await runConversation({ session: first.session, tools, messages: QUESTION, approval: auto.approval });
  const next = playedSession([calling({ ...ORDER, id: 'o5' }), says('Ordered.')], [ALLOW]);
  await runConversation({ session: next.session, tools, messages: QUESTION, approval: auto.approval });
  assert.equal(next.classified.length, 0, 'the next call shows a card again');
  assert.deepEqual(auto.cards.map((card) => card.fellBack), [true, true]);
});

test('20 blocks in a conversation switch Auto to Ask, even with allowed calls between them', async () => {
  const { tools } = bookshop();
  const auto = answering({ mode: 'auto' });
  const ask = async (verdicts: string[]) => {
    const calls = verdicts.map((_, n) => ({ ...ORDER, id: `o${n}` }));
    const { session } = playedSession([calling(...calls), says('Done.')], verdicts);
    await runConversation({ session, tools, messages: QUESTION, approval: auto.approval });
  };
  for (let n = 0; n < 9; n += 1) {
    await ask([BLOCK, BLOCK, ALLOW]);
  }
  assert.equal(auto.approval.memory?.fellBack, false, '18 blocks never 3 in a row stay in Auto');
  await ask([BLOCK, BLOCK]);
  assert.equal(auto.approval.memory?.fellBack, true);
  assert.equal(auto.updates.filter((update) => update.includes(':blocked')).length, 20);
  assert.equal(auto.approval.memory?.blocks, 0, 'the count of 20 starts again once it switched to Ask');
});

test('a blocked call the visitor allows anyway runs once with its arguments, then the model answers', async () => {
  const { tools, ran } = bookshop();
  const { session, requests } = playedSession([says('Your order went through.')]);
  const auto = answering({ mode: 'auto' });
  const shown: string[] = [];
  await runConversation({ session, tools, messages: QUESTION, approval: auto.approval, allowedCall: ORDER,
    onToolCall: (call) => shown.push(call.id), onToolResult: (call, result) => shown.push(`${call.id}:${result}`) });
  assert.deepEqual(ran, [{ name: 'place_order', title: 'Piranesi' }]);
  assert.deepEqual(shown, ['o1', 'o1:place_order done']);
  const [call, result] = requests[0].messages.slice(-2);
  assert.deepEqual(call, { role: 'assistant', content: '', toolCalls: [{ ...ORDER, id: 'o1_allowed' }] });
  assert.deepEqual(result, { role: 'tool', toolCallId: 'o1_allowed', name: 'place_order',
    content: 'place_order done' });
});

test('verify, cosign and combined rules fail closed in the gate without showing a card or running the tool',
  async () => {
    for (const effect of ['verify', 'cosign', ['verify', 'cosign']] as const) {
      const { tools, ran } = bookshop();
      const { session, requests } = playedSession([calling(ORDER), says('Not allowed.')]);
      const { approval, cards } = answering({ mode: 'trust', rules: [{ tool: 'place_order', effect }] });
      await runConversation({ session, tools, messages: QUESTION, approval });
      assert.equal(ran.length, 0);
      assert.equal(cards.length, 0);
      assert.equal(requests[1].messages.at(-1)?.content, DENIED);
    }
  });

test('a verify rule runs verifyAction after the visitor confirms and passes the proof to the tool', async () => {
  const { tools, ran } = bookshop();
  const { session } = playedSession([calling(ORDER), says('Ordered.')]);
  const { approval, cards, updates } = answering(
    { mode: 'trust', rules: [{ tool: 'place_order', effect: 'verify' }] },
    ['approve'],
  );
  const verified: ToolCall[] = [];
  await runConversation({
    session, tools, messages: QUESTION, approval,
    verifyAction: async (call) => {
      verified.push(call);
      return 'proof-1';
    },
  });
  assert.equal(cards.length, 1);
  assert.equal(cards[0].factor, 'verify');
  assert.equal(verified.length, 1);
  assert.equal(ran.length, 1);
  assert.deepEqual(updates, ['o1:approved']);
});
