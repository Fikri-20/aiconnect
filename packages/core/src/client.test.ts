// Core lifecycle of AiConnect: server render safety, wallet discovery and host reporting, live link updates and
// capabilities, connection refusals, disconnect and reconnect resilience, settledState waits, and SDK fetch errors.

import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { AiConnect } from './client.ts';
import type { ConnectionState } from './connectionState.ts';
import type { DictationEvent, DictationRequest, DictationSession } from './dictation.ts';
import type { ChatRequest, ChatResponse, ChatStart, WalletLink } from './types.ts';
import { WalletRequestError } from './walletProvider.ts';
import type { ChatEvent, WalletHost, WalletProvider } from './walletProvider.ts';
import { WEB_ACCOUNT_KEY } from './webAccounts/webAccountStore.ts';

const GLOBALS = ['window', 'location', 'localStorage', 'aiwallet'];
const ANNOUNCE_WAIT_MS = 300;
const CHAT_URL = 'https://api.openai.com/v1/chat/completions';
const CHAT_INIT: RequestInit = {
  method: 'POST',
  body: JSON.stringify({ messages: [{ role: 'user', content: 'Hi' }] }),
};
const LINK_CLAUDE: Extract<WalletLink, { connected: true }> = {
  connected: true, providerName: 'Claude', model: 'claude-sonnet',
};

interface RecordedRequest {
  method: string;
  params: unknown;
  onEvent?: (event: ChatEvent) => void;
  signal?: AbortSignal;
}

interface WalletStubOptions {
  host?: WalletHost;
  status?: WalletLink | (() => Promise<WalletLink>);
  connect?: WalletLink | (() => Promise<WalletLink>);
  chat?: (params: unknown, onEvent?: (event: ChatEvent) => void, signal?: AbortSignal) => Promise<ChatResponse>;
  withDictate?: boolean;
}

interface WalletStub {
  wallet: WalletProvider;
  asked: RecordedRequest[];
  emitLink(link: WalletLink): void;
  dictateThis: unknown[];
}

// A minimal browser page with isolated storage and an EventTarget window.
function installPage(stored = new Map<string, string>()): EventTarget {
  const localStorage = {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => void stored.set(key, value),
    removeItem: (key: string) => void stored.delete(key),
  };
  const win = Object.assign(new EventTarget(), { localStorage });
  const values = {
    window: win,
    location: { href: 'https://shop.example/', origin: 'https://shop.example' },
    localStorage,
  };
  for (const [name, value] of Object.entries(values)) {
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  }
  return win;
}

// Builds a fake wallet provider whose status, connect, chat, link updates, and dictation are controlled by the test.
function makeWallet(options: WalletStubOptions = {}): WalletStub {
  const asked: RecordedRequest[] = [];
  const linkListeners = new Set<(link: WalletLink) => void>();
  const dictateThis: unknown[] = [];
  const answer = (reply: WalletLink | (() => Promise<WalletLink>) | undefined): Promise<WalletLink> => {
    if (typeof reply === 'function') {
      return reply();
    }
    return Promise.resolve(reply ?? { connected: false });
  };
  const wallet: WalletProvider = {
    isAIWallet: true,
    ...(options.host !== undefined ? { host: options.host } : {}),
    onLink(listener) {
      linkListeners.add(listener);
      return () => linkListeners.delete(listener);
    },
    request(method, params, onEvent, signal) {
      asked.push({ method, params, onEvent, signal });
      if (method === 'status') {
        return answer(options.status);
      }
      if (method === 'connect') {
        return answer(options.connect);
      }
      if (method === 'chat' && options.chat) {
        return options.chat(params, onEvent, signal);
      }
      return Promise.resolve({ connected: false });
    },
  };
  if (options.withDictate) {
    wallet.dictate = function dictate(
      request: DictationRequest, onEvent: (event: DictationEvent) => void,
    ): DictationSession {
      dictateThis.push(this);
      onEvent({ kind: 'final', text: request.language });
      return { sendFrame: () => undefined, finish: async () => request.language };
    };
  }
  return {
    wallet,
    asked,
    dictateThis,
    emitLink: (link) => linkListeners.forEach((listener) => listener(link)),
  };
}

function installWallet(options: WalletStubOptions = {}): WalletStub {
  const stub = makeWallet(options);
  Object.defineProperty(globalThis, 'aiwallet', { value: stub.wallet, configurable: true, writable: true });
  return stub;
}

function announce(target: EventTarget, detail: unknown): void {
  target.dispatchEvent(new CustomEvent('aiwallet:announce', { detail }));
}

async function flush(): Promise<void> {
  for (let step = 0; step < 4; step += 1) {
    await Promise.resolve();
  }
}

async function openAiError(client: AiConnect): Promise<{ status: number; message: string; code: string | null }> {
  const response = await client.fetch(CHAT_URL, CHAT_INIT);
  const body = (await response.json()) as { error: { message: string; code: string | null } };
  return { status: response.status, message: body.error.message, code: body.error.code };
}

afterEach(() => {
  for (const name of GLOBALS) {
    delete (globalThis as Record<string, unknown>)[name];
  }
});

test('during server render, the client stays checking, reports no host, and fetch answers 401', async () => {
  assert.equal(typeof window, 'undefined');
  const client = new AiConnect();
  assert.deepEqual(client.state, { status: 'checking' });
  assert.equal(client.walletHost, null);
  assert.equal(client.planAccess(), null);
  let draftCalls = 0;
  const stop = client.onCarriedQuestion(() => {
    draftCalls += 1;
  });
  stop();
  await flush();
  assert.equal(draftCalls, 0);
  const failure = await openAiError(client);
  assert.equal(failure.status, 401);
  assert.equal(failure.message, 'AI Wallet answers in the browser only');
});

test('a pre-existing wallet reports its host immediately and defaults omitted or unknown hosts to extension',
  async () => {
    const cases: Array<[WalletHost | undefined, WalletHost]> = [
      ['extension', 'extension'],
      ['app', 'app'],
      ['local', 'local'],
      [undefined, 'extension'],
      ['desktop' as WalletHost, 'extension'],
    ];
    for (const [host, expected] of cases) {
      installPage();
      installWallet({ host, status: LINK_CLAUDE });
      const client = new AiConnect();
      assert.equal(client.walletHost, expected);
      const state = await client.settledState();
      assert.equal(state.status, 'connected');
      assert.equal(client.walletHost, expected);
    }
  },
);

test('a global aiwallet without isAIWallet is ignored and reports no host', async (context) => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  installPage();
  Object.defineProperty(globalThis, 'aiwallet', { value: { host: 'app' }, configurable: true, writable: true });
  const client = new AiConnect();
  assert.equal(client.walletHost, null);
  context.mock.timers.tick(ANNOUNCE_WAIT_MS);
  assert.deepEqual(await client.settledState(), { status: 'noWallet' });
  assert.equal(client.walletHost, null);
});

test('a wallet announced before the wait expires connects and reports its host', async (context) => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const win = installPage();
  const stub = makeWallet({ host: 'local', status: LINK_CLAUDE });
  win.addEventListener('aiwallet:request', () => announce(win, stub.wallet));
  const client = new AiConnect();
  const state = await client.settledState();
  assert.equal(state.status, 'connected');
  assert.equal(client.walletHost, 'local');
  context.mock.timers.tick(ANNOUNCE_WAIT_MS);
});

test('a wallet announced after noWallet connects the site and ignores invalid or duplicate announcements',
  async (context) => {
    context.mock.timers.enable({ apis: ['setTimeout'] });
    const win = installPage();
    const client = new AiConnect();
    context.mock.timers.tick(ANNOUNCE_WAIT_MS);
    assert.deepEqual(await client.settledState(), { status: 'noWallet' });
    assert.equal(client.walletHost, null);

    announce(win, null);
    announce(win, { isAIWallet: false, host: 'app' });
    await flush();
    assert.deepEqual(client.state, { status: 'noWallet' });
    assert.equal(client.walletHost, null);

    const first = makeWallet({ host: 'app', status: LINK_CLAUDE });
    announce(win, first.wallet);
    await flush();
    assert.equal(client.state.status, 'connected');
    assert.equal(client.walletHost, 'app');

    const second = makeWallet({ host: 'local', status: LINK_CLAUDE });
    announce(win, second.wallet);
    await flush();
    assert.equal(client.walletHost, 'app');
    assert.deepEqual(second.asked, []);
  },
);

test('a late wallet announcement is ignored while a web account is connected', async (context) => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const stored = new Map([[WEB_ACCOUNT_KEY, JSON.stringify({
    account: 'tensorpass', accessToken: 'tok-1', refreshToken: 'ref-1', expiresAt: Date.now() + 600_000,
  })]]);
  const win = installPage(stored);
  const client = new AiConnect({ siteKey: 'tpk_site' });
  context.mock.timers.tick(ANNOUNCE_WAIT_MS);
  const state = await client.settledState();
  assert.equal(state.status, 'connected');
  assert.equal(state.status === 'connected' && state.account, 'tensorpass');

  const late = makeWallet({ host: 'app', status: LINK_CLAUDE });
  announce(win, late.wallet);
  await flush();
  assert.equal(client.walletHost, null);
  assert.equal(client.state.status === 'connected' && client.state.account, 'tensorpass');
  assert.deepEqual(late.asked, []);
});

test('live onLink updates map reads, dictation with bound this, toolImages, and disconnection', async () => {
  installPage();
  const stub = installWallet({ status: { connected: false }, withDictate: true });
  const client = new AiConnect();
  assert.deepEqual(await client.settledState(), { status: 'disconnected' });

  stub.emitLink({
    connected: true, providerName: 'Claude', model: 'sonnet',
    reads: { image: true, pdf: false }, dictation: 'live', toolImages: true,
  });
  assert.equal(client.state.status, 'connected');
  if (client.state.status !== 'connected') {
    return;
  }
  assert.deepEqual(client.state.reads, { image: true, pdf: false });
  assert.equal(client.state.toolImages, true);
  assert.equal(client.state.dictation?.mode, 'live');
  const events: DictationEvent[] = [];
  const start = client.state.dictation?.start;
  assert.ok(start);
  const session = start({ language: 'en-US' }, (event) => events.push(event));
  assert.equal(await session.finish(), 'en-US');
  assert.deepEqual(events, [{ kind: 'final', text: 'en-US' }]);
  assert.deepEqual(stub.dictateThis, [stub.wallet]);

  stub.emitLink({ connected: true, providerName: 'OpenAI', model: 'gpt-4o', dictation: 'file', toolImages: false });
  assert.equal(client.state.status === 'connected' && 'reads' in client.state, false);
  assert.equal(client.state.status === 'connected' && client.state.dictation?.mode, 'file');
  assert.equal(client.state.status === 'connected' && 'toolImages' in client.state, false);

  stub.emitLink({ connected: true, providerName: 'OpenAI', model: 'gpt-4o', dictation: 'none' });
  assert.equal(client.state.status === 'connected' && 'dictation' in client.state, false);

  stub.emitLink({ connected: false });
  assert.deepEqual(client.state, { status: 'disconnected' });
});

test('a wallet without dictate omits dictation even when the link advertises live or file mode', async () => {
  installPage();
  const stub = installWallet({ status: { connected: false } });
  const client = new AiConnect();
  await client.settledState();

  for (const dictation of ['live', 'file'] as const) {
    stub.emitLink({ ...LINK_CLAUDE, dictation });
    assert.equal(client.state.status, 'connected');
    assert.equal(client.state.status === 'connected' && 'dictation' in client.state, false);
  }
});

test('walletSession.chat forwards messages, tools, options, signal, and streams start and text events', async () => {
  installPage();
  const reply: ChatResponse = {
    message: { role: 'assistant', content: 'Hello world' },
    finishReason: 'stop',
    model: 'claude-sonnet',
  };
  const stub = installWallet({
    status: { connected: true, providerName: 'Claude' },
    chat: async (_params, onEvent) => {
      onEvent?.({ kind: 'start', providerName: 'Claude', model: 'claude-sonnet' });
      onEvent?.({ kind: 'text', delta: 'Hello' });
      onEvent?.({ kind: 'text', delta: ' world' });
      return reply;
    },
  });
  const client = new AiConnect();
  const initial = await client.settledState();
  assert.equal(initial.status, 'connected');
  if (initial.status !== 'connected') {
    return;
  }
  assert.equal(initial.session.providerId, 'aiwallet');
  assert.equal(initial.session.model, '');

  stub.emitLink(LINK_CLAUDE);
  assert.equal(client.state.status === 'connected' && client.state.session.model, 'claude-sonnet');
  const controller = new AbortController();
  const starts: ChatStart[] = [];
  const deltas: string[] = [];
  const request: ChatRequest = {
    messages: [{ role: 'user', content: 'Hi' }],
    tools: [{ name: 'lookup', description: 'Look up', inputSchema: { type: 'object' } }],
    options: { temperature: 0.2, maxTokens: 50 },
    signal: controller.signal,
    onStart: (start) => starts.push(start),
    onText: (delta) => deltas.push(delta),
  };
  const response = await (client.state.status === 'connected' ? client.state.session.chat(request) : Promise.reject());
  assert.deepEqual(response, reply);
  assert.deepEqual(starts, [{ providerName: 'Claude', model: 'claude-sonnet' }]);
  assert.deepEqual(deltas, ['Hello', ' world']);
  const chatCall = stub.asked.find((call) => call.method === 'chat');
  assert.deepEqual(chatCall?.params, {
    messages: request.messages, tools: request.tools, options: request.options,
  });
  assert.equal(chatCall?.signal, controller.signal);
});

test('connect without a wallet falls back to noWallet', async (context) => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  installPage();
  const client = new AiConnect();
  const connecting = client.connect();
  context.mock.timers.tick(ANNOUNCE_WAIT_MS);
  await connecting;
  assert.deepEqual(client.state, { status: 'noWallet' });
});

test('connect maps wallet refusals, drops unknown reasons, infers codes, and handles non-Error throws', async () => {
  const cases: Array<[unknown, ConnectionState]> = [
    [
      new WalletRequestError('Declined', 403, 'declined'),
      { status: 'error', message: 'Declined', reason: 'declined', code: 'site_declined' },
    ],
    [
      new WalletRequestError('Closed', 403, 'closed'),
      { status: 'error', message: 'Closed', reason: 'closed', code: 'wallet_window_closed' },
    ],
    [
      new WalletRequestError('Stopped', 500, 'interrupted'),
      { status: 'error', message: 'Stopped', reason: 'interrupted', code: 'wallet_stopped' },
    ],
    [
      Object.assign(new Error('Locked'), { reason: 'unknown', code: 'wallet_locked' }),
      { status: 'error', message: 'Locked', code: 'wallet_locked' },
    ],
    [
      Object.assign(new Error('Updated'), { status: 410 }),
      { status: 'error', message: 'Updated', code: 'wallet_updated' },
    ],
    [
      Object.assign(new Error('Rate limited'), { status: 429 }),
      { status: 'error', message: 'Rate limited', code: 'account_limit' },
    ],
    [
      Object.assign(new Error('Down'), { status: 503 }),
      { status: 'error', message: 'Down', code: 'provider_down' },
    ],
    [
      'extension crashed',
      { status: 'error', message: 'extension crashed' },
    ],
  ];
  for (const [thrown, expected] of cases) {
    installPage();
    installWallet({ status: { connected: false }, connect: () => Promise.reject(thrown) });
    const client = new AiConnect();
    await client.settledState();
    await client.connect();
    assert.deepEqual(client.state, expected);
  }
});

test('disconnect notifies a connected wallet and falls back to noWallet when no wallet is present', async (context) => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  installPage();
  const stub = installWallet({ status: LINK_CLAUDE });
  const connected = new AiConnect();
  await connected.settledState();
  await connected.disconnect();
  assert.deepEqual(connected.state, { status: 'disconnected' });
  assert.deepEqual(stub.asked.map((call) => call.method), ['status', 'disconnect']);

  delete (globalThis as Record<string, unknown>).aiwallet;
  installPage();
  const missing = new AiConnect();
  const disconnecting = missing.disconnect();
  context.mock.timers.tick(ANNOUNCE_WAIT_MS);
  await disconnecting;
  assert.deepEqual(missing.state, { status: 'noWallet' });
});

test('a status check that rejects on startup falls back to disconnected', async () => {
  installPage();
  installWallet({ status: () => Promise.reject(new Error('status unavailable')) });
  const client = new AiConnect();
  assert.deepEqual(await client.settledState(), { status: 'disconnected' });
});

test('settledState waits for checking to finish and rejects promptly when its signal aborts', async () => {
  installPage();
  let resolveStatus!: (link: WalletLink) => void;
  installWallet({
    status: () => new Promise<WalletLink>((resolve) => {
      resolveStatus = resolve;
    }),
  });
  const client = new AiConnect();
  assert.equal(client.state.status, 'checking');

  const alreadyStopped = new AbortController();
  alreadyStopped.abort(new Error('already stopped'));
  await assert.rejects(client.settledState(alreadyStopped.signal), { message: 'already stopped' });

  const pending = new AbortController();
  const abortedWait = client.settledState(pending.signal);
  pending.abort(new Error('cancelled while checking'));
  await assert.rejects(abortedWait, { message: 'cancelled while checking' });

  const waiting = client.settledState();
  resolveStatus(LINK_CLAUDE);
  const state = await waiting;
  assert.equal(state.status, 'connected');
  assert.equal((await client.settledState()).status, 'connected');
});

test('fetch returns 401 when noWallet, disconnected, or in an error state with or without a code', async (context) => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  installPage();
  const missing = new AiConnect();
  context.mock.timers.tick(ANNOUNCE_WAIT_MS);
  assert.deepEqual(await openAiError(missing), {
    status: 401,
    message: 'AI Wallet is not installed in this browser, and no account is signed in on this site',
    code: 'site_not_connected',
  });

  installPage();
  let connectError: unknown = new WalletRequestError('Wallet locked', 403, undefined, 'wallet_locked');
  installWallet({ status: { connected: false }, connect: () => Promise.reject(connectError) });
  const client = new AiConnect();
  await client.settledState();
  assert.deepEqual(await openAiError(client), {
    status: 401,
    message: 'AI Wallet is not connected on this site',
    code: 'site_not_connected',
  });

  await client.connect();
  assert.deepEqual(await openAiError(client), {
    status: 401,
    message: 'Wallet locked',
    code: 'wallet_locked',
  });

  connectError = new Error('Could not reach wallet');
  await client.connect();
  assert.deepEqual(await openAiError(client), {
    status: 401,
    message: 'Could not reach wallet',
    code: 'site_not_connected',
  });
});

test('subscribe stops notifying after unsubscribe, sdkOptions exposes fetch, and planAccess is null without TensorPass',
  async () => {
    installPage();
    const stub = installWallet({ status: { connected: false } });
    const client = new AiConnect();
    await client.settledState();

    const first: string[] = [];
    const second: string[] = [];
    const unsubscribe = client.subscribe((state) => first.push(state.status));
    client.subscribe((state) => second.push(state.status));

    stub.emitLink(LINK_CLAUDE);
    unsubscribe();
    stub.emitLink({ connected: false });

    assert.deepEqual(first, ['connected']);
    assert.deepEqual(second, ['connected', 'disconnected']);
    assert.equal(client.sdkOptions.apiKey, 'aiwallet');
    assert.equal(client.sdkOptions.dangerouslyAllowBrowser, true);
    assert.equal(client.sdkOptions.fetch, client.fetch);
    assert.equal(client.planAccess(), null);
  },
);
