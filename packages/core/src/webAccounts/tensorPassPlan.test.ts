// Unit tests for TensorPass plan access: reading the visitor's subscription, opening the billing
// page, and mapping gateway refusals and invalid replies to WalletRequestError.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { WalletFailureCode } from '../failures.ts';
import { WalletRequestError } from '../walletProvider.ts';
import type { HttpFetch } from './openAiCompatibleSession.ts';
import { planAccess } from './tensorPassPlan.ts';
import type { PlanSubscription } from './tensorPassPlan.ts';

const GATEWAY = 'https://gateway.test';

interface Call {
  url: string;
  method: string | undefined;
  headers: Headers;
  body: string | undefined;
}

function played(answer: (call: Call) => Response): { send: HttpFetch; calls: Call[] } {
  const calls: Call[] = [];
  return {
    calls,
    send: async (url, init) => {
      const call: Call = {
        url,
        method: init.method,
        headers: new Headers(init.headers),
        body: init.body === undefined ? undefined : String(init.body),
      };
      calls.push(call);
      return answer(call);
    },
  };
}

function bearerHeaders(token = 'tpp-1'): () => Promise<Record<string, string>> {
  return async () => ({ Authorization: `Bearer ${token}` });
}

interface ExpectedPlanError {
  status: number;
  code: WalletFailureCode;
  message: string;
}

function assertPlanError(error: unknown, expected: ExpectedPlanError): boolean {
  assert.ok(error instanceof WalletRequestError);
  assert.equal(error.status, expected.status);
  assert.equal(error.code, expected.code);
  assert.equal(error.message, expected.message);
  return true;
}

test('subscription reads an active plan from the gateway with the bearer headers', async () => {
  const active: PlanSubscription = {
    status: 'active',
    plan: 'pro',
    levels: ['quick', 'smart'],
    plans: [{ id: 'pro', name: 'Pro', levels: ['quick', 'smart'], price: { amount: 2000, currency: 'usd' } }],
  };
  const { send, calls } = played(() => Response.json(active));
  const access = planAccess({
    gateway: GATEWAY,
    send,
    bearer: async () => ({ Authorization: 'Bearer tpp-active', 'X-Site': 'books' }),
  });

  const result = await access.subscription();

  assert.deepEqual(result, active);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, `${GATEWAY}/_plan/web/subscription`);
  assert.equal(calls[0].method, undefined);
  assert.equal(calls[0].body, undefined);
  assert.equal(calls[0].headers.get('authorization'), 'Bearer tpp-active');
  assert.equal(calls[0].headers.get('x-site'), 'books');
});

test('subscription reads an unsubscribed account and its offered plans', async () => {
  const unsubscribed: PlanSubscription = {
    status: 'none',
    plan: null,
    levels: [],
    plans: [
      { id: 'starter', name: 'Starter', levels: ['quick'], price: { amount: 500, currency: 'usd' } },
      { id: 'free', name: 'Free', levels: ['quick'], price: null },
    ],
  };
  const { send } = played(() => Response.json(unsubscribed));
  const access = planAccess({ gateway: GATEWAY, send, bearer: bearerHeaders() });

  assert.deepEqual(await access.subscription(), unsubscribed);
});

test('billingPage posts the chosen plan as JSON with bearer headers and returns the url', async () => {
  const billingUrl = 'https://gateway.test/billing?ticket=once&plan=pro';
  const { send, calls } = played(() => Response.json({ url: billingUrl }));
  const access = planAccess({ gateway: GATEWAY, send, bearer: bearerHeaders('tpp-billing') });

  const url = await access.billingPage('pro');

  assert.equal(url, billingUrl);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, `${GATEWAY}/_plan/web/billing-page`);
  assert.equal(calls[0].method, 'POST');
  assert.equal(calls[0].headers.get('content-type'), 'application/json');
  assert.equal(calls[0].headers.get('authorization'), 'Bearer tpp-billing');
  assert.deepEqual(JSON.parse(calls[0].body!), { plan: 'pro' });
});

test('billingPage fails with provider_down when the gateway omits or mistypes the url', async () => {
  const invalidBodies: Record<string, unknown>[] = [{}, { url: null }, { url: 42 }];

  for (const body of invalidBodies) {
    const { send } = played(() => Response.json(body));
    const access = planAccess({ gateway: GATEWAY, send, bearer: bearerHeaders() });
    await assert.rejects(
      access.billingPage('pro'),
      (error: unknown) => assertPlanError(error, {
        status: 502,
        code: 'provider_down',
        message: 'TensorPass: the plan sent no billing page',
      }),
    );
  }
});

test('gateway error codes map to their wallet failure codes on subscription and billingPage', async () => {
  const cases: Array<{ gatewayCode: string; status: number; expectedCode: WalletFailureCode }> = [
    { gatewayCode: 'plan_inactive', status: 402, expectedCode: 'plan_inactive' },
    { gatewayCode: 'plan_budget_spent', status: 402, expectedCode: 'plan_budget_spent' },
    { gatewayCode: 'plan_level_not_included', status: 403, expectedCode: 'plan_level_not_included' },
    { gatewayCode: 'plan_token_invalid', status: 401, expectedCode: 'account_signed_out' },
    { gatewayCode: 'plan_rate_limited', status: 429, expectedCode: 'account_limit' },
    { gatewayCode: 'plan_site_rate_limited', status: 429, expectedCode: 'site_busy' },
    { gatewayCode: 'plan_service_unavailable', status: 503, expectedCode: 'provider_down' },
  ];

  for (const { gatewayCode, status, expectedCode } of cases) {
    const { send } = played(() => Response.json(
      { error: { code: gatewayCode, message: `Refused with ${gatewayCode}` } },
      { status },
    ));
    const access = planAccess({ gateway: GATEWAY, send, bearer: bearerHeaders() });
    const expected = { status, code: expectedCode, message: `TensorPass: Refused with ${gatewayCode}` };

    await assert.rejects(access.subscription(), (error: unknown) => assertPlanError(error, expected));
    await assert.rejects(access.billingPage('pro'), (error: unknown) => assertPlanError(error, expected));
  }
});

test('unknown and non-string gateway error codes fall back to HTTP status failure codes', async () => {
  const cases: Array<{ status: number; code: unknown; expectedCode: WalletFailureCode }> = [
    { status: 401, code: 'plan_unknown', expectedCode: 'account_signed_out' },
    { status: 402, code: 402, expectedCode: 'account_no_credit' },
    { status: 404, code: null, expectedCode: 'model_unavailable' },
    { status: 429, code: 'other_limit', expectedCode: 'account_limit' },
    { status: 500, code: { nested: true }, expectedCode: 'provider_down' },
    { status: 503, code: undefined, expectedCode: 'provider_down' },
    { status: 400, code: 'plan_unknown', expectedCode: 'provider_refused' },
    { status: 403, code: 403, expectedCode: 'provider_refused' },
  ];

  for (const { status, code, expectedCode } of cases) {
    const { send } = played(() => Response.json(
      { error: { code, message: `Status ${status}` } },
      { status },
    ));
    const access = planAccess({ gateway: GATEWAY, send, bearer: bearerHeaders() });
    const expected = { status, code: expectedCode, message: `TensorPass: Status ${status}` };

    await assert.rejects(access.subscription(), (error: unknown) => assertPlanError(error, expected));
    await assert.rejects(access.billingPage('pro'), (error: unknown) => assertPlanError(error, expected));
  }
});

test('error messages prefer error_description over error.message and fall back on non-JSON replies', async () => {
  const cases: Array<{ reply: () => Response; expected: ExpectedPlanError }> = [
    {
      reply: () => Response.json(
        { error_description: 'Token expired', error: { message: 'Ignored nested message' } },
        { status: 401 },
      ),
      expected: { status: 401, code: 'account_signed_out', message: 'TensorPass: Token expired' },
    },
    {
      reply: () => Response.json(
        { error_description: 123, error: { message: 'Nested gateway reason' } },
        { status: 400 },
      ),
      expected: { status: 400, code: 'provider_refused', message: 'TensorPass: Nested gateway reason' },
    },
    {
      reply: () => new Response('<html>502 Bad Gateway</html>', {
        status: 502,
        headers: { 'Content-Type': 'text/html' },
      }),
      expected: { status: 502, code: 'provider_down', message: 'TensorPass: the plan answered 502' },
    },
  ];

  for (const { reply, expected } of cases) {
    const { send } = played(reply);
    const access = planAccess({ gateway: GATEWAY, send, bearer: bearerHeaders() });

    await assert.rejects(access.subscription(), (error: unknown) => assertPlanError(error, expected));
    await assert.rejects(access.billingPage('pro'), (error: unknown) => assertPlanError(error, expected));
  }
});

test('a bearer rejection propagates without sending a request to the gateway', async () => {
  const authError = new WalletRequestError('TensorPass: not signed in', 401, undefined, 'account_signed_out');
  const { send, calls } = played(() => Response.json({}));
  const access = planAccess({
    gateway: GATEWAY,
    send,
    bearer: async () => {
      throw authError;
    },
  });

  await assert.rejects(access.subscription(), (error: unknown) => error === authError);
  await assert.rejects(access.billingPage('pro'), (error: unknown) => error === authError);
  assert.equal(calls.length, 0);
});
