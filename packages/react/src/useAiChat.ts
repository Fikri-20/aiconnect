// A conversation with the visitor's own model, using the site's tools. The site renders `turns`:
// what the visitor asked, the answer as it streams, and every tool call with its raw result, so
// tool results can be shown as the site's own cards. `stop` ends the answer in the wallet too, and
// the turn keeps the text streamed so far. Every conversation runs under its guards, tuned with
// `guards`: a question or an answer they stop shows the site's safe answer in its place, and
// `linkAllowed` tells the interface which links of an answer it may draw. A question may carry the files
// the visitor attached, which reach the model as the account that answers reads them, and the images the site's
// tools return reach a model that reads them unless the site sets `toolImages: false`. With `approval`, a call shows
// its card in the turn's tool activity, which the site answers with `decide` (chatApproval.ts). The conversation is
// kept for the rest of the tab's visit, so the next page of the site takes it back (savedConversation.ts). The kinds
// of call the visitor approved and the classifier's blocks are kept until `reset` or the next page.

import { useCallback, useEffect, useRef, useState } from 'react';
import type { RefObject } from 'react';
import { createApprovalMemory, createChatGuard } from '@tensorpass/aiconnect';
import type {
  ApprovalAnswer, ApprovalMemory, ApprovalSetting, ChatGuard, ChatMessage, GuardPolicy, ToolCall, ToolSource,
  VerifyAction,
} from '@tensorpass/aiconnect';
import { UNKNOWN_READS } from '@tensorpass/aiconnect/attachments';
import type { PreparedAttachment } from '@tensorpass/aiconnect/attachments';
import { useAiConnect } from './AiConnectProvider.tsx';
import type { ToolApproval } from './chatApproval.ts';
import { allowCall, sendQuestion } from './chatRun.ts';
import type { AnswerFailure, ChatApproval, SendContext } from './chatRun.ts';
import { useConversationKey, useKeptConversation } from './useKeptConversation.ts';

export type { AnswerFailure } from './chatRun.ts';

export interface ToolActivity {
  call: ToolCall;
  result: string | null;
  // False for a tool the site keeps out of the `visibleTools` of its guards, whose activity the
  // interface does not show.
  visible?: boolean;
  // How the call was approved, for a chat with `approval`: a card that waits, a call approved, declined, left to
  // expire or blocked by the Auto classifier with its reason. A call that ran with no card has none.
  approval?: ToolApproval;
  // Answers the card while it waits.
  decide?: (answer: ApprovalAnswer) => void;
  // Runs a blocked call once, the visitor having allowed it anyway. It is offered on the last turn alone.
  allowAnyway?: () => void;
}

// A question as the visitor sends it: the text they typed or dictated and the files they attached.
export interface AskedQuestion {
  text: string;
  attachments: PreparedAttachment[];
}

export interface ChatTurn {
  question: string;
  // The files the visitor attached to the question.
  attachments?: PreparedAttachment[];
  // The attached images and pages the answering model does not read, such as images for a text only model.
  unread?: number;
  answer: string;
  tools: ToolActivity[];
  // The guard stopped the question before it left the page, or the answer as it came; `answer` then
  // holds the site's safe answer.
  blocked?: 'question' | 'answer';
  // The answer was stopped before its end, by `stop` or by a question sent while it ran; `answer` keeps the
  // words written until then.
  stopped?: boolean;
  // The answer failed; the hook's `error` says why while it is the last turn. A failed turn adds nothing to the
  // conversation the model reads.
  failed?: boolean;
}

export interface UseAiChatOptions {
  system: string;
  tools?: ToolSource;
  // The site's own values for the guards every conversation runs under, read at the conversation's first
  // question.
  guards?: GuardPolicy;
  // Whether the images the site's tools return reach a model that reads them; on unless `false`. The guards read
  // text only, so a site whose tools return images it does not control turns them off.
  toolImages?: boolean;
  // Tool approval, off unless the site sets it: `ask`, `auto`, `trust`, or a policy with the site's rules
  // (@tensorpass/aiconnect/approval). A site that sets nothing runs every tool as soon as the model asks.
  approval?: ApprovalSetting;
  // Runs the site's own second factor for a call whose rule asks for `verify`, and resolves to the proof its server
  // checks.
  verifyAction?: VerifyAction;
}

// Before the first question there is no answer, so no link to draw.
const NO_LINKS = () => false;

// Whether the chat left the page, as on a route change or when its element is removed. Leaving stops the answer it
// runs, and a question sent after it, as one queued while the visitor connected, asks nothing: either would go on
// streaming on the visitor's account, and run the site's tools, for a turn no one sees. The cleanup reads the answer
// running at that moment, as `stop` does. StrictMode's second run of the effect finds the chat on the page again.
function useLeftPage(stop: () => void): RefObject<boolean> {
  const left = useRef(false);
  useEffect(() => {
    left.current = false;
    return () => {
      left.current = true;
      stop();
    };
  }, [stop]);
  return left;
}

// The state of a chat: its transcript, the answer it runs, the conversation's guard and approvals, and its turns.
// The guard is created at the conversation's first question and kept until `reset`, in a ref for the questions and in
// the state for the links the interface draws.
function useChatState(system: string) {
  const transcriptRef = useRef<ChatMessage[]>([{ role: 'system', content: system }]);
  const abortRef = useRef<AbortController | null>(null);
  const activeGuardRef = useRef<ChatGuard | null>(null);
  const [guard, setGuard] = useState<ChatGuard | null>(null);
  const [turns, setTurns] = useState<ChatTurn[]>([]);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<AnswerFailure | null>(null);
  const approvalMemoryRef = useRef<ApprovalMemory>(createApprovalMemory());
  return {
    transcriptRef, abortRef, activeGuardRef, approvalMemoryRef, guard, setGuard, turns, setTurns, busy, setBusy,
    failure, setFailure,
  };
}

type ChatState = ReturnType<typeof useChatState>;

// The context of a run on the connection, read when the run starts, with the conversation's guard. A blocked call
// the visitor allows anyway runs on the connection of that moment, unless an answer runs or the chat left the page.
function useRunContext(options: UseAiChatOptions, chat: ChatState, left: RefObject<boolean>) {
  const { client, moduleMessages, failureMessages } = useAiConnect();
  const { tools, guards, toolImages = true, approval, verifyAction } = options;
  const { transcriptRef, abortRef, activeGuardRef, approvalMemoryRef, setGuard, setTurns, setFailure, setBusy } = chat;
  return useCallback(function contextOf(connection: SendContext['connection']): SendContext {
    activeGuardRef.current ??= createChatGuard(guards);
    setGuard(activeGuardRef.current);
    const allowAnyway = (call: ToolCall) => {
      const now = client.state;
      if (!abortRef.current && !left.current && now.status === 'connected') {
        void allowCall(call, contextOf(now));
      }
    };
    const chatApproval: ChatApproval | undefined = approval
      ? { setting: approval, memory: approvalMemoryRef.current, allowAnyway }
      : undefined;
    return { connection, toolImages, guard: activeGuardRef.current, tools, approval: chatApproval, verifyAction,
      transcript: transcriptRef, abort: abortRef, setTurns, setFailure, setBusy, copy: moduleMessages,
      failures: { client, messages: failureMessages } };
  }, [client, tools, guards, toolImages, approval, verifyAction, moduleMessages, failureMessages, left, transcriptRef,
    abortRef, activeGuardRef, approvalMemoryRef, setGuard, setTurns, setFailure, setBusy]);
}

// The chat, with its conversation kept under `key` (useKeptConversation.ts), or under none when it is null. The
// modules give a key of their own form.
export function useChatKeptUnder(options: UseAiChatOptions, key: string | null) {
  const { system, guards } = options;
  const { client, state } = useAiConnect();
  const chat = useChatState(system);
  const { transcriptRef, abortRef, activeGuardRef, approvalMemoryRef, setGuard, setTurns, setFailure } = chat;
  const { turns, busy } = chat;
  const stop = useCallback(() => abortRef.current?.abort(), [abortRef]);
  const left = useLeftPage(stop);
  const { restored, forget } = useKeptConversation({ key, client, system, guards, transcript: transcriptRef,
    activeGuard: activeGuardRef, setGuard, setTurns, running: { turns, busy } });
  const contextOf = useRunContext(options, chat, left);

  // The session is read from the client when the question is sent, so a question kept while the
  // wallet connected the site goes out as soon as the client is connected.
  const send = useCallback(async (question: string | AskedQuestion) => {
    const connection = client.state;
    const asked = typeof question === 'string' ? { text: question, attachments: [] } : question;
    const text = asked.text.trim();
    if (left.current || connection.status !== 'connected' || (!text && asked.attachments.length === 0)) {
      return;
    }
    await sendQuestion({ ...asked, text }, contextOf(connection));
  }, [client, contextOf, left]);

  const reset = useCallback(() => {
    abortRef.current?.abort();
    transcriptRef.current = [{ role: 'system', content: system }];
    activeGuardRef.current = null;
    approvalMemoryRef.current = createApprovalMemory();
    setGuard(null);
    setTurns([]);
    setFailure(null);
    forget();
  }, [system, forget, abortRef, transcriptRef, activeGuardRef, approvalMemoryRef, setGuard, setTurns, setFailure]);

  // Takes back the last turn when it failed before any text of its answer, so asking it again does not repeat it.
  // The tool cards it shows go with it, since the question asked again runs its tools again.
  const dropFailedTurn = useCallback(() => {
    setTurns((current) => {
      const last = current.at(-1);
      return last && !last.answer ? current.slice(0, -1) : current;
    });
    setFailure(null);
  }, [setTurns, setFailure]);

  return {
    turns, send, stop, reset, dropFailedTurn, busy, error: chat.failure?.text ?? null,
    refusal: chat.failure?.code ?? null,
    // The last answer's failure, whose `cause` the site logs and the visitor never sees.
    failure: chat.failure,
    connected: state.status === 'connected',
    reads: (state.status === 'connected' ? state.reads : undefined) ?? UNKNOWN_READS,
    dictation: (state.status === 'connected' ? state.dictation : undefined) ?? null,
    linkAllowed: chat.guard?.linkAllowed ?? NO_LINKS,
    // The page took back the conversation an earlier page kept.
    restored,
  };
}

export function useAiChat(options: UseAiChatOptions) {
  return useChatKeptUnder(options, useConversationKey('hook', options.system));
}
