// The run of one question of a chat, from the moment it is sent to its outcome: the answer as it streams and the
// tools as they run, written into the last turn; the guard's safe answer; or the failure in the visitor's words. A
// blocked call the visitor allows anyway continues the last turn with the same run's machinery. The conversation is
// kept in `transcript` once a run ends; a run that was stopped writes nothing more.

import type { Dispatch, RefObject, SetStateAction } from 'react';
import { appendAnswer, failureCodeOf, GuardStop, runConversation, takesToolImages, toolResultsForModel } from
  '@tensorpass/aiconnect';
import type {
  AiConnect, ApprovalMemory, ApprovalSetting, ChatGuard, ChatMessage, ConnectionState, ContentPart, ConversationHooks,
  ConversationOptions, ProviderSession, ReadableParts, ToolCall, ToolSource, VerifyAction, WalletFailureCode,
} from '@tensorpass/aiconnect';
import { partsForModel, UNKNOWN_READS } from '@tensorpass/aiconnect/attachments';
import { runApproval, withActivity } from './chatApproval.ts';
import { failureText } from './messages.ts';
import type { FailureMessages, ModuleMessages } from './messages.ts';
import { withinRequestBudget } from './transcriptBudget.ts';
import type { AskedQuestion, ChatTurn, ToolActivity } from './useAiChat.ts';

function updateLast(turns: ChatTurn[], change: (turn: ChatTurn) => ChatTurn): ChatTurn[] {
  return [...turns.slice(0, -1), change(turns.at(-1)!)];
}

// The writes of one question's run. A run that was stopped, by `stop`, by `reset` or by a question sent while it
// ran, writes nothing more: the last turn may by then be another question's, and a session may end a stopped
// answer with the text it had in place of an error. The transcript keeps the exchanges of the runs that ended.
// The run flags its turn as stopped the moment it stops, when that turn is still the last: a question sent while
// it ran stops it before adding its own turn.
interface RunWrites {
  updateTurn: (change: (turn: ChatTurn) => ChatTurn) => void;
  keep: (messages: ChatMessage[]) => void;
}

function runWrites(
  signal: AbortSignal, setTurns: Dispatch<SetStateAction<ChatTurn[]>>, transcript: RefObject<ChatMessage[]>,
): RunWrites {
  signal.addEventListener('abort', () => {
    setTurns((current) => updateLast(current, (turn) => ({ ...turn, stopped: true })));
  }, { once: true });
  return {
    updateTurn: (change) => {
      if (!signal.aborted) {
        setTurns((current) => updateLast(current, change));
      }
    },
    keep: (messages) => {
      if (!signal.aborted) {
        transcript.current = [...transcript.current, ...messages];
      }
    },
  };
}

// Writes the conversation's progress into the last turn, as the answer streams and the tools run. The
// words the model writes after a tool call start a paragraph of their own: `appendAnswer` joins them after
// the same tool calls as the answer guard does, so the guard reads the answer as the turn shows it. A call the
// visitor approved on a card keeps its activity, which the card opened.
function lastTurnHooks(updateTurn: RunWrites['updateTurn'], guard: ChatGuard): ConversationHooks & {
  // A call the visitor saw on a card or as a block, which did not run: the text after it opens a paragraph too.
  callShown: () => void;
} {
  let newStep = false;
  return {
    callShown: () => {
      newStep = true;
    },
    onText: (delta) => {
      const opensStep = newStep;
      newStep = false;
      updateTurn((turn) => ({ ...turn, answer: appendAnswer(turn.answer, delta, opensStep) }));
    },
    onToolCall: (call) => {
      newStep = true;
      updateTurn((turn) => withActivity(turn, call, (activity) => ({ ...activity, result: null }),
        guard.toolVisible(call.name)));
    },
    onToolResult: (call, result) => updateTurn((turn) => ({
      ...turn, tools: turn.tools.map((activity) => (activity.call.id === call.id ? { ...activity, result } : activity)),
    })),
  };
}

// What a chat with approval keeps across its questions: the site's setting, the conversation's memory and the way
// a blocked call is allowed anyway.
export interface ChatApproval {
  setting: ApprovalSetting;
  memory: ApprovalMemory;
  allowAnyway: (call: ToolCall) => void;
}

interface QuestionRun {
  session: ProviderSession;
  // Whether the tools' images reach the model of this question.
  toolImages: boolean;
  tools?: ToolSource;
  guard: ChatGuard;
  transcript: RefObject<ChatMessage[]>;
  // The visitor's message, or null for a run that continues the last turn.
  asked: ChatMessage | null;
  signal: AbortSignal;
  writes: RunWrites;
  approval?: ChatApproval;
  verifyAction?: VerifyAction;
}

// The options every run of the chat gives the conversation loop. The tools' images of earlier questions count in the
// request as the model will read them, so they give way before the visitor's attachments do.
function conversationOf(run: QuestionRun, messages: ChatMessage[]): ConversationOptions {
  const { session, tools, guard, toolImages, signal, writes, approval, verifyAction } = run;
  const { callShown, ...hooks } = lastTurnHooks(writes.updateTurn, guard);
  return {
    session, tools, guard, toolImages, signal, verifyAction,
    messages: withinRequestBudget(toolResultsForModel(messages, toolImages)),
    approval: approval && runApproval({ ...approval, guard, updateTurn: writes.updateTurn, callShown }),
    ...hooks,
  };
}

// Shows the safe answer in place of what a guard stopped: the site's own, or the module's words for a
// stopped question or answer. A stopped answer stays in the transcript as the safe answer, so the model
// reads the exchange without the text it should not have written; a stopped question never reaches it.
function showStop(stop: GuardStop, run: QuestionRun, copy: ModuleMessages) {
  const safeAnswer = run.guard.policy.safeAnswer ?? (stop.stage === 'question' ? copy.guardQuestion : copy.guardAnswer);
  run.writes.updateTurn((turn) => ({ ...turn, answer: safeAnswer, blocked: stop.stage }));
  if (stop.stage === 'answer') {
    run.writes.keep([...(run.asked ? [run.asked] : []), { role: 'assistant', content: safeAnswer }]);
  }
}

// An answer that failed: its words, and its code (failures.ts of the core), by which the module offers what
// fits, such as the plans for a TensorPass account signed in on the page that has none. `cause` is what the answer
// failed with, as the wallet, the provider or the conversation loop threw it, the way `Error.cause` holds an error:
// the developer reads its message and stack, and the visitor reads `text` alone.
export interface AnswerFailure {
  text: string;
  code: WalletFailureCode | null;
  cause: unknown;
}

// What a question's run needs from the hook besides the question.
export interface SendContext {
  connection: Extract<ConnectionState, { status: 'connected' }>;
  // The site allows the tools' images.
  toolImages: boolean;
  guard: ChatGuard;
  tools?: ToolSource;
  approval?: ChatApproval;
  verifyAction?: VerifyAction;
  transcript: RefObject<ChatMessage[]>;
  abort: RefObject<AbortController | null>;
  setTurns: Dispatch<SetStateAction<ChatTurn[]>>;
  setFailure: Dispatch<SetStateAction<AnswerFailure | null>>;
  setBusy: Dispatch<SetStateAction<boolean>>;
  copy: ModuleMessages;
  failures: { client: AiConnect; messages: FailureMessages };
}

// The words of a failed answer, from its code. An account signed in on the page answers with no wallet.
function answerFailure(reason: unknown, { connection, failures }: SendContext): AnswerFailure {
  const host = connection.account ? null : failures.client.walletHost;
  return {
    text: failureText(reason, { account: connection.providerName, host, messages: failures.messages }),
    code: failureCodeOf(reason),
    cause: reason,
  };
}

// The visitor's message: the text, then the attachments as the account that answers reads them.
async function askedMessage(
  question: AskedQuestion, reads: ReadableParts, updateTurn: RunWrites['updateTurn'],
): Promise<ChatMessage> {
  if (question.attachments.length === 0) {
    return { role: 'user', content: question.text };
  }
  const { parts, unread } = await partsForModel(question.attachments, reads);
  if (unread) {
    updateTurn((turn) => ({ ...turn, unread }));
  }
  const text: ContentPart[] = question.text ? [{ type: 'text', text: question.text }] : [];
  return { role: 'user', content: [...text, ...parts] };
}

// What the model of the question reads, once the client knows it: an account signed in on the page looks it up in
// its provider's catalog, and the question waits for that lookup, so its files and its tools' images go as the model
// reads them. A stop ends the wait at once. The run takes the session and the tools' images of that state. A state
// that left `connected` meanwhile, as after a sign out, keeps the connection the question was sent on, whose session
// then answers why it cannot.
async function settledReads(run: QuestionRun, context: SendContext): Promise<ReadableParts> {
  const settled = await context.failures.client.settledState(run.signal);
  const connection = settled.status === 'connected' ? settled : context.connection;
  run.session = connection.session;
  run.toolImages = context.toolImages && takesToolImages(connection);
  return connection.reads ?? UNKNOWN_READS;
}

// Runs `work` as the chat's one running answer and writes its outcome: the answer, the guard's safe answer, or the
// failure. Starting a run stops the one that runs, as `stop` does: it would otherwise go on writing into the new
// run's turn, and join the transcript after it once it ends. `turns` gives the turns the run starts from.
async function runOnChat(context: SendContext, turns: (current: ChatTurn[]) => ChatTurn[],
  work: (run: QuestionRun) => Promise<void>): Promise<void> {
  const {
    connection, guard, tools, approval, verifyAction, transcript, abort, setTurns, setFailure, setBusy, copy,
  } = context;
  abort.current?.abort();
  const controller = new AbortController();
  const { signal } = controller;
  abort.current = controller;
  setBusy(true);
  setFailure(null);
  setTurns(turns);
  const run: QuestionRun = { session: connection.session, toolImages: false, tools, guard, transcript, signal,
    writes: runWrites(signal, setTurns, transcript), asked: null, approval, verifyAction };
  try {
    await work(run);
  } catch (reason) {
    if (reason instanceof GuardStop) {
      showStop(reason, run, copy);
    } else if (!signal.aborted) {
      // An answer the site stopped itself ends without an error.
      run.writes.updateTurn((turn) => ({ ...turn, failed: true }));
      setFailure(answerFailure(reason, context));
    }
  } finally {
    // A run started after a stop has taken over; its own end clears `busy`. A run that ended is no longer the one
    // `stop` or the next question stops.
    if (abort.current === controller) {
      abort.current = null;
      setBusy(false);
    }
  }
}

// A call stays allowed anyway from the last turn alone, so the turns before a new question lose the offer.
const withoutAllowAnyway = (turn: ChatTurn): ChatTurn => (turn.tools.some((activity) => activity.allowAnyway)
  ? { ...turn, tools: turn.tools.map((activity): ToolActivity => ({ ...activity, allowAnyway: undefined })) }
  : turn);

// Sends one question and keeps the exchange in the transcript. A question that was stopped or failed adds nothing.
export function sendQuestion(question: AskedQuestion, context: SendContext): Promise<void> {
  const turn: ChatTurn = { question: question.text, attachments: question.attachments, answer: '', tools: [] };
  return runOnChat(context, (current) => [...current.map(withoutAllowAnyway), turn], async (run) => {
    run.asked = { role: 'user', content: question.text };
    const reads = await settledReads(run, context);
    run.asked = await askedMessage(question, reads, run.writes.updateTurn);
    // A question stopped while its files were read asks the model nothing.
    run.signal.throwIfAborted();
    const added = await runConversation(conversationOf(run, [...context.transcript.current, run.asked]));
    run.writes.keep([run.asked, ...added]);
  });
}

// Runs a call the Auto classifier blocked, once, because the visitor allowed it anyway, and continues the last turn
// with the model's answer to its result.
export function allowCall(call: ToolCall, context: SendContext): Promise<void> {
  const allowed = (turn: ChatTurn) => withActivity({ ...turn, stopped: false, failed: false }, call, (activity) => ({
    ...activity, approval: { ...activity.approval, status: 'approved' }, allowAnyway: undefined,
  }), context.guard.toolVisible(call.name));
  return runOnChat(context, (current) => updateLast(current, allowed), async (run) => {
    await settledReads(run, context);
    const added = await runConversation({
      ...conversationOf(run, context.transcript.current), allowedCall: call,
    });
    run.writes.keep(added);
  });
}
