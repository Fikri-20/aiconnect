// The approval card in a turn, drawn with the conversation parts in each built in language: a card that waits with
// its three buttons, one a site's rule asks for with two, the site's own details, a card the answer's Stop left open,
// a blocked call with its reason and "Allow anyway" once the answer ended, a declined call and an expired one, a call
// approved on its line, and the words of the card in the five languages.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { transformSync } from 'esbuild';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { builtInApprovalMessages } from '../../approvalMessages.ts';
import type { ApprovalMessages } from '../../approvalMessages.ts';
import type { Locale } from '../../pickerMessages.ts';
import type { ChatTurn, ToolActivity } from '../../useAiChat.ts';

registerHooks({
  load(url, context, nextLoad) {
    if (!url.endsWith('.tsx')) {
      return nextLoad(url, context);
    }
    const source = readFileSync(fileURLToPath(url), 'utf8');
    const { code } = transformSync(source, { loader: 'tsx', jsx: 'automatic', format: 'esm' });
    return { format: 'module', source: code, shortCircuit: true };
  },
});

const parts = await import('../../parts.ts');

const CALL = { id: 'o1', name: 'place_order', arguments: { title: 'Piranesi', copies: 2 } };
const decide = () => undefined;

function drawn(activity: Partial<ToolActivity>, { live = true, locale = 'en' as Locale, details = false } = {}) {
  const turn: ChatTurn = { question: 'Order Piranesi', answer: '', tools: [{ call: CALL, result: null, ...activity }] };
  const view = {
    toolLabels: { place_order: 'Order a book' },
    ...(details
      ? { approvalDetails: () => createElement('p', { className: 'site-order' }, 'Piranesi, 2 copies') }
      : {}),
  };
  return renderToStaticMarkup(createElement(parts.PartsProvider, {
    locale,
    children: createElement(parts.TurnBody, { turn, live, stopped: false, view, linkAllowed: () => false,
      attachments: [] }),
  }));
}

const buttons = (html: string) => [...html.matchAll(/<button[^>]*>([^<]*)<\/button>/g)].map((match) => match[1]);

test('a card that waits names the action, shows the arguments as fields and offers three answers', () => {
  const html = drawn({ approval: { status: 'pending', offersKind: true }, decide });
  assert.match(html, /Approve this action\? <span class="aic-approval-action">Order a book<\/span>/);
  assert.match(html, /<dt>title<\/dt><dd>Piranesi<\/dd><\/div><div><dt>copies<\/dt><dd>2<\/dd>/);
  assert.deepEqual(buttons(html), ['Approve', 'Decline', 'Always approve in this chat']);
  assert.ok(!html.includes('aic-thinking'), 'a card that waits holds no thinking line');
});

test('a card a site\'s rule asks for offers no "always approve", and a site draws its own details', () => {
  const html = drawn({ approval: { status: 'pending', offersKind: false }, decide }, { details: true });
  assert.deepEqual(buttons(html), ['Approve', 'Decline']);
  assert.match(html, /<p class="site-order">Piranesi, 2 copies<\/p>/);
  assert.ok(!html.includes('<dl'));
});

test('a card shown after Auto switched to Ask says why', () => {
  const html = drawn({ approval: { status: 'pending', offersKind: true, fellBack: true }, decide });
  assert.match(html, /Too many actions were blocked\. This chat now asks you before each action\./);
});

test('a card the answer\'s Stop left open shows no buttons and says it was not answered', () => {
  const html = drawn({ approval: { status: 'pending', offersKind: true }, decide }, { live: false });
  assert.deepEqual(buttons(html), []);
  assert.match(html, /Not answered/);
});

test('a blocked call shows its reason, and "Allow anyway" once the answer ended', () => {
  const blocked = { approval: { status: 'blocked' as const, reason: 'You did not ask to order.' },
    allowAnyway: decide };
  const live = drawn(blocked);
  assert.match(live, /Action blocked <span class="aic-approval-action">Order a book<\/span>/);
  assert.match(live, /<p class="aic-approval-reason">You did not ask to order\.<\/p>/);
  assert.deepEqual(buttons(live), []);
  assert.deepEqual(buttons(drawn(blocked, { live: false })), ['Allow anyway']);
  assert.deepEqual(buttons(drawn(blocked, { live: false, locale: 'fr' })), ['Autoriser quand même']);
});

test('a declined call and an expired one keep a line, and an approved call says so on its tool line', () => {
  const declined = drawn({ approval: { status: 'declined' } }, { live: false });
  assert.match(declined, /Order a book<\/span> <span[^>]*>Declined/);
  assert.match(drawn({ approval: { status: 'expired' } }, { live: false }), /Not answered in time/);
  const approved = drawn({ approval: { status: 'approved' }, result: 'order 42' }, { live: false });
  assert.match(approved, /class="aic-tool" data-status="done"/);
  assert.match(approved, /<span class="aic-tool-approved">Approved<\/span>/);
});

test('a tool the site hides and names nowhere shows its card under a generic name', () => {
  const turnHidden = drawn({ visible: false, approval: { status: 'pending', title: undefined }, decide });
  assert.match(turnHidden, /Order a book/, 'the site\'s label still names it');
  const turn: ChatTurn = { question: 'q', answer: '', tools: [{ call: { ...CALL, name: 'internal_refund' },
    result: null, visible: false, approval: { status: 'pending' }, decide }] };
  const html = renderToStaticMarkup(createElement(parts.PartsProvider, {
    children: createElement(parts.TurnBody, { turn, live: true, stopped: false, view: {}, linkAllowed: () => false,
      attachments: [] }),
  }));
  assert.match(html, /<span class="aic-approval-action">This action<\/span>/);
  assert.ok(!html.includes('internal_refund'));
});

test('a card for a verify rule shows Verify in place of Approve, with no "always approve", and Verifying while running',
  () => {
    const waiting = drawn({ approval: { status: 'pending', factor: 'verify', offersKind: true }, decide });
    assert.match(waiting, /Verify this action\? <span class="aic-approval-action">Order a book<\/span>/);
    assert.deepEqual(buttons(waiting), ['Verify', 'Decline']);

    const verifying = drawn({ approval: { status: 'pending', factor: 'verify', verifying: true } });
    assert.match(verifying, /Verify this action\? <span class="aic-approval-action">Order a book<\/span>/);
    assert.deepEqual(buttons(verifying), []);
    assert.match(verifying, /<p class="aic-approval-status">Verifying<\/p>/);
    assert.ok(!verifying.includes('aic-thinking'));

    const stopped = drawn({ approval: { status: 'pending', factor: 'verify', verifying: true } }, { live: false });
    assert.match(stopped, /<p class="aic-approval-status">Not answered<\/p>/);

    const french = drawn({ approval: { status: 'pending', factor: 'verify' }, decide }, { locale: 'fr' });
    assert.match(french, /Vérifier cette action\u00a0\?/);
    assert.deepEqual(buttons(french), ['Vérifier', 'Refuser']);

    const arabic = drawn({ approval: { status: 'pending', factor: 'verify' }, decide }, { locale: 'ar' });
    assert.match(arabic, /هل تريد التحقق من هذا الإجراء؟/);
    assert.deepEqual(buttons(arabic), ['تحقق', 'رفض']);
  });

test('every language gives every word of the card, with no dash between words', () => {
  const keys = Object.keys(builtInApprovalMessages.en) as (keyof ApprovalMessages)[];
  for (const [locale, messages] of Object.entries(builtInApprovalMessages)) {
    for (const key of keys) {
      assert.ok(messages[key].trim(), `${locale} ${key}`);
      assert.ok(!/[–—]| - /.test(messages[key]), `${locale} ${key}`);
    }
  }
  assert.equal(builtInApprovalMessages.fr.allowAnyway, 'Autoriser quand même');
  assert.equal(builtInApprovalMessages.fr.approvalBlocked, 'Action bloquée');
});
