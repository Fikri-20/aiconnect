// The element attributes read into module props: the guards attribute keeps a policy of every GuardPolicy
// field and drops one whose field is unknown or of the wrong shape, tool-images="false" keeps the tools' images
// from the model, and approval takes a mode, with Ask for the attribute alone and for a value it does not know.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { elementProps, moduleProps } from './moduleAttributes.ts';

function fakeElement(attributes: Record<string, string>): HTMLElement {
  return {
    localName: 'aiconnect-chat',
    getAttribute: (name: string) => (name in attributes ? attributes[name] : null),
  } as unknown as HTMLElement;
}

const guardsOf = (policy: unknown) => moduleProps(fakeElement({ guards: JSON.stringify(policy) })).guards;

test('the guards attribute keeps a policy that sets every GuardPolicy field', () => {
  const policy = {
    maxInputLength: 1000,
    maxAttachmentText: 50000,
    scope: 'books',
    allowedLinkHosts: ['example.com'],
    allowedEmails: ['help@example.com'],
    denyPatterns: ['internal_\\w+'],
    withholdPatterns: ['\\{\\{\\w+\\}\\}'],
    questionPatterns: ['ignoriere\\s+deine\\s+anweisungen', '\\p{Script=Arabic}+'],
    visibleTools: ['search'],
    safeAnswer: 'Ask about our books.',
  };
  assert.deepEqual(guardsOf(policy), policy);
});

test('the guards attribute drops a policy with a field of the wrong shape and says so', (t) => {
  const error = t.mock.method(console, 'error', () => undefined);
  assert.equal(guardsOf({ maxAttachmentText: 0 }), undefined);
  assert.equal(guardsOf({ maxAttachmentText: 1.5 }), undefined);
  assert.equal(guardsOf({ maxInputLength: '1000' }), undefined);
  assert.equal(guardsOf({ denyPatterns: ['('] }), undefined);
  assert.equal(guardsOf({ questionPatterns: ['a\\-b'] }), undefined);
  assert.equal(guardsOf({ scope: 'books', unknownField: true }), undefined);
  assert.equal(guardsOf({ toString: 'books' }), undefined);
  assert.equal(error.mock.callCount(), 7);
});

test('tool-images="false" keeps the tools\' images from the model, and any other value leaves them on', (t) => {
  const error = t.mock.method(console, 'error', () => undefined);
  const toolImagesOf = (value?: string) => moduleProps(fakeElement(value === undefined ? {} : { 'tool-images': value }))
    .toolImages;
  assert.equal(toolImagesOf('false'), false);
  assert.equal(toolImagesOf(), undefined);
  assert.equal(toolImagesOf('true'), undefined);
  assert.equal(toolImagesOf('no'), undefined);
  assert.equal(error.mock.callCount(), 1);
});

test('the approval attribute takes ask, auto or trust, and Ask alone or for a value it does not know', (t) => {
  const error = t.mock.method(console, 'error', () => undefined);
  const approvalOf = (value?: string) => moduleProps(fakeElement(value === undefined ? {} : { approval: value }))
    .approval;
  assert.equal(approvalOf(), undefined, 'approval stays off without the attribute');
  assert.equal(approvalOf('ask'), 'ask');
  assert.equal(approvalOf('auto'), 'auto');
  assert.equal(approvalOf(' trust '), 'trust');
  assert.equal(approvalOf(''), 'ask');
  assert.equal(error.mock.callCount(), 0);
  assert.equal(approvalOf('Auto mode'), 'ask');
  assert.equal(error.mock.callCount(), 1);
});

test('the approval property gives a whole policy and wins over the attribute\'s mode', () => {
  const policy = { mode: 'auto' as const, rules: [{ tool: 'refund_*', when: () => true, effect: 'ask' as const }] };
  assert.equal(elementProps(fakeElement({ approval: 'trust' }), { approval: policy }).approval, policy);
  assert.equal(elementProps(fakeElement({ approval: 'trust' }), {}).approval, 'trust');
  assert.equal(elementProps(fakeElement({}), {}).approval, undefined);
});

test('the verifyAction property passes through elementProps to the module', () => {
  const verifyAction = async () => 'proof-token';
  assert.equal(elementProps(fakeElement({}), { verifyAction }).verifyAction, verifyAction);
  assert.equal(elementProps(fakeElement({}), {}).verifyAction, undefined);
});
