// The conversation a module runs: the chat on the visitor's AI with the site's tools, plus the
// question a visitor asks before their AI is connected, with its attachments. That question opens the
// connect window and stays on screen; it goes out on its own once the wallet connects the site or the
// visitor signs in on the page, and stays with the connection step while a sign in waits. Signing out of a
// web account starts the conversation again from the connection step. Another iPhone browser's hand over to
// Safari carries that question, which comes back in Safari as a draft in the question box (useDraftText.ts). The
// conversation is kept for the tab's visit under a key named after the module's form (savedConversation.ts).

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { WalletRequestError } from '@tensorpass/aiconnect';
import type { ApprovalSetting, ConnectionState, GuardPolicy, ToolSource, VerifyAction } from '@tensorpass/aiconnect';
import { useAiConnect } from '../../AiConnectProvider.tsx';
import { useChatKeptUnder } from '../../useAiChat.ts';
import { useConversationKey } from '../../useKeptConversation.ts';
import type { ChatVariant } from '../../savedConversation.ts';
import type { AskedQuestion } from '../../useAiChat.ts';

export interface ModuleChatOptions {
  system: string;
  tools?: ToolSource;
  mcp?: string;
  guards?: GuardPolicy;
  toolImages?: boolean;
  approval?: ApprovalSetting;
  verifyAction?: VerifyAction;
  // The module's form, which names the key its conversation is kept under, or null for one that keeps none.
  variant: ChatVariant | null;
}

// The states in which the connection is still settling on its own, without the visitor.
const SETTLING = new Set<ConnectionState['status']>(['checking', 'connecting']);

// The status of a question whose site's tools could not be loaded.
const TOOLS_FAILED_STATUS = 502;

// The site's MCP tools, loaded and connected on the first question: a page whose visitor asks
// nothing never downloads the MCP client and its schema library. The module also renders on the
// server, where a relative address has no page to resolve against. A failed load is forgotten, so the
// next question loads the client again.
function mcpTools(url: string): ToolSource {
  let source: Promise<ToolSource> | null = null;
  const connected = () => {
    source ??= import('@tensorpass/aiconnect/mcp').then(({ McpToolSource }) => new McpToolSource(url), (error) => {
      source = null;
      throw error;
    });
    return source;
  };
  return {
    listTools: async (options) => {
      try {
        return await (await connected()).listTools(options);
      } catch (error) {
        throw toolsFailed(error);
      }
    },
    callTool: async (name, args, options) => (await connected()).callTool(name, args, options),
  };
}

// Tools that cannot be loaded stop the question with their code, which the module words for the visitor; their
// own message stays for the site's developer. A tool that fails once called answers the model, which says so.
function toolsFailed(error: unknown): WalletRequestError {
  const message = error instanceof Error ? error.message : String(error);
  return new WalletRequestError(`The site's MCP tools failed: ${message}`, TOOLS_FAILED_STATUS, undefined,
    'site_tools_failed');
}

// The states in which asking a question asks the wallet to connect.
const READY_TO_CONNECT = new Set<ConnectionState['status']>(['disconnected', 'error']);

// Keeps the question asked before the connection and sends it once the site is connected. Asking is
// the visitor's one action: it asks the wallet to connect at once, or as soon as the first wallet
// check ends, and without the wallet the module's own install step shows with the question kept.
function usePendingQuestion(send: (question: AskedQuestion) => Promise<void>) {
  const { client } = useAiConnect();
  const pending = useRef<AskedQuestion | null>(null);
  const connectAfterCheck = useRef(false);
  const [pendingQuestion, setPendingQuestion] = useState<AskedQuestion | null>(null);

  const keep = useCallback((question: AskedQuestion | null) => {
    pending.current = question;
    client.carryQuestion(question?.text ?? '');
    setPendingQuestion(question);
  }, [client]);

  useEffect(() => client.subscribe((next) => {
    const question = pending.current;
    if (question === null || SETTLING.has(next.status)) {
      return;
    }
    const afterCheck = connectAfterCheck.current;
    connectAfterCheck.current = false;
    if (next.status === 'connected') {
      keep(null);
      void send(question);
    } else if (afterCheck && next.status === 'disconnected') {
      void client.connect();
    }
  }), [client, keep, send]);

  const ask = useCallback((question: string, attachments: AskedQuestion['attachments'] = []) => {
    const asked = { text: question.trim(), attachments };
    if (!asked.text && attachments.length === 0) {
      return;
    }
    const { status } = client.state;
    if (status === 'connected') {
      void send(asked);
      return;
    }
    keep(asked);
    if (READY_TO_CONNECT.has(status)) {
      void client.connect();
    } else if (status === 'checking') {
      connectAfterCheck.current = true;
    }
  }, [client, keep, send]);

  const forget = useCallback(() => keep(null), [keep]);
  return { pendingQuestion, ask, forget };
}

// The question a hand over carried to this page, which arrives once the module is mounted: the server render
// and the first render show an empty box, and the client gives the question to the first module that listens.
function useCarriedDraft(): string {
  const { client } = useAiConnect();
  const [draft, setDraft] = useState('');
  useEffect(() => client.onCarriedQuestion(setDraft), [client]);
  return draft;
}

// Starts the conversation again when the web account that answered it signs out, by the visitor or because
// its credential stopped opening the account: its answers and errors belong to that account.
function useResetOnSignOut(reset: () => void) {
  const { client } = useAiConnect();
  const previous = useRef<ConnectionState>(client.state);
  useEffect(() => client.subscribe((next) => {
    const before = previous.current;
    previous.current = next;
    if (before.status === 'connected' && before.account && next.status !== 'connected') {
      reset();
    }
  }), [client, reset]);
}

export function useModuleChat({
  system, tools, mcp, guards, toolImages, approval, verifyAction, variant,
}: ModuleChatOptions) {
  const toolSource = useMemo(() => tools ?? (mcp ? mcpTools(mcp) : undefined), [tools, mcp]);
  const keptAs = useConversationKey(variant, system);
  const chat = useChatKeptUnder({ system, tools: toolSource, guards, toolImages, approval, verifyAction }, keptAs);
  const { pendingQuestion, ask, forget } = usePendingQuestion(chat.send);
  const draft = useCarriedDraft();
  const { turns, reset: resetChat, dropFailedTurn } = chat;

  const reset = useCallback(() => {
    resetChat();
    forget();
  }, [resetChat, forget]);
  useResetOnSignOut(reset);

  // Asks the last question again in place of its failed turn.
  const retry = useCallback(() => {
    const last = turns.at(-1);
    if (last) {
      dropFailedTurn();
      ask(last.question, last.attachments);
    }
  }, [turns, ask, dropFailedTurn]);

  return { ...chat, ask, reset, retry, pendingQuestion, draft, keptAs };
}

export type ModuleChat = ReturnType<typeof useModuleChat>;
