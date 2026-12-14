// The agent loop run in the browser: the user's model answers or asks for tools, the site's tools
// run, their results go back to the model, until it answers in plain text. A tool runs only when the
// loop offered it to the model at that step: a call to any other name gets a tool error and stays out of
// the site's tools. With the conversation's guards, the loop stops a question that tries to take over
// the model before it leaves the page, sends the instructions and the tool results in their salted
// envelopes, and checks the answer at each piece it streams: from the first piece that trips a guard,
// the text stops reaching the page, the model's answer is cut, and the loop throws a `GuardStop`. The
// pieces before that one already reached the page, and the visitor's browser holds the whole answer:
// what must stay out of a visitor's reach is held back on the site's server (see `checkToolResult`). An answer
// that reached its token limit while it wrote tool calls runs none of them and ends with `answer_interrupted`,
// as does an answer that ends without any text where the visitor expects one. A tool's images reach the model
// only with `toolImages`, drawn again and within one budget per request (toolResults.ts); without it, the model
// reads a text stand in for each one, and so does `onToolResult`. With `approval`, each call the loop may run passes
// the approval gate first (approval/approvalGate.ts), and the model reads the SDK's approval instructions after the
// site's own.

import { answerPiece } from './answerSteps.ts';
import { DENIED, gateToolCall, memoryOf } from './approval/approvalGate.ts';
import type { ConversationApproval } from './approval/approvalGate.ts';
import { withApprovalInstructions } from './approval/approvalInstructions.ts';
import { noteApproval } from './approval/approvalMemory.ts';
import { checkApprovalPolicy } from './approval/approvalPolicy.ts';
import type { VerifyAction } from './approval/approvalPolicy.ts';
import type { ApprovalMemory } from './approval/approvalMemory.ts';
import { GuardStop } from './guards/chatGuard.ts';
import type { ChatGuard } from './guards/chatGuard.ts';
import type { AnswerStop } from './guards/policy.ts';
import { toolError } from './toolError.ts';
import { drawnToolResult, hasImages, toolResultsForModel, toolResultStandIn } from './toolResults.ts';
import type {
  ActionProof, AssistantMessage, ChatMessage, ChatResponse, ProviderSession, ToolCall, ToolDefinition, ToolMessage,
  ToolResultPart, ToolSource,
} from './types.ts';
import { untilStopped } from './untilStopped.ts';
import { WalletRequestError } from './walletProvider.ts';

const DEFAULT_MAX_STEPS = 6;
// The tool calls run for one answer of the model. The calls past it get a tool error.
const DEFAULT_MAX_TOOL_CALLS = 8;
const NOT_OFFERED = toolError('this tool is not available');
// Added to the id of a blocked call the visitor allowed anyway, for the second time it reaches the model.
const ALLOWED_SUFFIX = '_allowed';
const TOO_MANY_CALLS = toolError('too many tool calls in one answer');
// The status of an answer that stopped in its middle, as a web account gives it (openAiCompatibleSession.ts).
const INTERRUPTED_STATUS = 502;

export interface ConversationHooks {
  onText?: (delta: string) => void;
  onToolCall?: (call: ToolCall) => void;
  // The tool's own result, outside the envelope the model reads: its text, as the site's tool returned it, or for a
  // result with images, the JSON document of `toolResultStandIn`, which describes each image.
  onToolResult?: (call: ToolCall, result: string) => void;
}

export interface ConversationOptions extends ConversationHooks {
  session: ProviderSession;
  messages: ChatMessage[];
  tools?: ToolSource;
  maxSteps?: number;
  maxToolCalls?: number;
  signal?: AbortSignal;
  // The guards of the conversation, from `createChatGuard`, kept for all its questions.
  guard?: ChatGuard;
  // Whether the images of the tool results reach the model: true when the site allows them and the connection
  // takes them (`takesToolImages`).
  toolImages?: boolean;
  // Tool approval: the site's policy, the card the interface shows and the conversation's memory. Without it, every
  // call the model was offered runs as soon as the model asks.
  approval?: ConversationApproval;
  // Runs the site's own second factor for a call whose rule asks for `verify`, and resolves to the proof its server
  // checks. Passed to the tool call as `approvalProof`.
  verifyAction?: VerifyAction;
  // A call the Auto classifier blocked that the visitor allowed anyway: the run runs it once, then asks the model.
  allowedCall?: ToolCall;
}

// The answer's text as it streams, checked with everything streamed before it in the question.
interface StreamWatch {
  onText: (delta: string) => void;
  // A tool call the page is shown: the text after it opens a paragraph of its own.
  toolCalled: () => void;
  stopped: () => AnswerStop | null;
}

interface ConversationRun {
  options: ConversationOptions;
  // The messages the model reads before the run's own: the site's, with the approval instructions when it has any.
  history: ChatMessage[];
  added: ChatMessage[];
  approvalMemory?: ApprovalMemory;
  signal?: AbortSignal;
  watch?: StreamWatch;
}

// The text is joined as the page joins it, with `answerPiece` and the same tool calls. Read end to end, a
// step that ended on an address ran into the next one's first word, as `https://shop.example` and `Here`
// read as the host `shop.examplehere`, and stopped an answer the guard allows. The answer has a guard of its
// own, which reads each piece once: checked whole at every piece, a 40 KB answer cost over 10,000 reads of
// the text so far.
function watchStream(guard: ChatGuard, onText: ConversationHooks['onText'], cut: () => void): StreamWatch {
  const answer = guard.answerStream();
  let streamed = '';
  let opensStep = false;
  let stop: AnswerStop | null = null;
  return {
    onText: (delta) => {
      if (stop) {
        return;
      }
      const piece = answerPiece(streamed, delta, opensStep);
      streamed += piece;
      opensStep = false;
      const verdict = answer.add(piece);
      if (!verdict.ok) {
        stop = verdict.reason;
        cut();
        return;
      }
      onText?.(delta);
    },
    toolCalled: () => {
      opensStep = true;
    },
    stopped: () => stop,
  };
}

// The guarded run of a question: its question checked, and a signal that also cuts the model's answer
// when the stream trips a guard.
function startRun(options: ConversationOptions): ConversationRun {
  const { guard, approval } = options;
  if (approval) {
    checkApprovalPolicy(approval.policy);
  }
  const history = approval ? withApprovalInstructions(options.messages) : options.messages;
  const approvalMemory = approval ? memoryOf(approval) : undefined;
  if (!guard) {
    return { options, history, added: [], approvalMemory, signal: options.signal };
  }
  guard.remember(options.messages);
  const question = options.messages.findLast((message) => message.role === 'user');
  const verdict = question ? guard.checkQuestion(question.content) : { ok: true as const };
  if (!verdict.ok) {
    throw new GuardStop('question', verdict.reason);
  }
  const cut = new AbortController();
  const signal = options.signal ? AbortSignal.any([options.signal, cut.signal]) : cut.signal;
  const watch = watchStream(guard, options.onText, () => cut.abort());
  return { options, history, added: [], approvalMemory, signal, watch };
}

// The model receives each tool's name, description and input schema. A tool's title and annotations are for the
// site's interface and the approval gate, so they never reach the wallet or a provider.
function modelTools(tools?: ToolDefinition[]): ToolDefinition[] | undefined {
  return tools?.map((tool) => ({
    name: tool.name,
    description: tool.description,
    inputSchema: tool.inputSchema,
  }));
}

async function askModel(run: ConversationRun, tools?: ToolDefinition[]): Promise<ChatResponse> {
  const { options, signal, watch } = run;
  const messages = toolResultsForModel([...run.history, ...run.added], options.toolImages === true);
  let response: ChatResponse;
  try {
    response = await options.session.chat({
      messages: options.guard ? options.guard.forModel(messages) : messages,
      tools: modelTools(tools),
      signal,
      onText: watch ? watch.onText : options.onText,
    });
  } catch (error) {
    const stop = watch?.stopped();
    throw stop ? new GuardStop('answer', stop) : error;
  }
  const stop = watch?.stopped();
  if (stop) {
    throw new GuardStop('answer', stop);
  }
  // A provider that answers in one piece streams nothing, so the whole answer is checked as well.
  const verdict = options.guard?.checkAnswer(response.message.content);
  if (verdict && !verdict.ok) {
    throw new GuardStop('answer', verdict.reason);
  }
  return response;
}

// An answer that stopped in its middle, which the visitor can ask again.
function interrupted(message: string): WalletRequestError {
  return new WalletRequestError(message, INTERRUPTED_STATUS, undefined, 'answer_interrupted');
}

// An answer that reached its token limit with tool calls was cut while it wrote them, so the arguments of the
// last one at least are unfinished. None of its calls runs.
function refuseCutToolCalls({ message, finishReason }: ChatResponse): void {
  if (finishReason === 'length' && message.toolCalls?.length) {
    throw interrupted('The answer reached its token limit in the middle of a tool call');
  }
}

// An answer that ends without any text leaves the visitor a blank turn: the token limit cut it before its text,
// as it cuts a reasoning model that spent its tokens thinking, or the provider's filter stopped it. A model that
// ends normally once its tools ran may add nothing, since the site shows the tools' results. An answer the
// visitor stopped ends as they asked.
function refuseEmptyAnswer(run: ConversationRun, { message, finishReason }: ChatResponse): void {
  if (message.content.trim() || run.options.signal?.aborted) {
    return;
  }
  const toolsRan = run.added.some((added) => added.role === 'tool');
  if (finishReason !== 'stop' || !toolsRan) {
    throw interrupted(`The answer ended without any text, with the finish reason ${finishReason}`);
  }
}

// The tool's result as the conversation keeps it: its images drawn again when the model reads them, and their stand
// in otherwise. A result whose images none could be drawn reads as the stand in of the whole result, one JSON
// document, as for a model that reads no images.
async function keptResult(result: string | ToolResultPart[], images: boolean): Promise<string | ToolResultPart[]> {
  const drawn = images ? await drawnToolResult(result) : result;
  return images && hasImages(drawn) ? drawn : toolResultStandIn(result);
}

// Runs one call with the run's signal. A failing tool answers the model with a tool error, while a stopped
// run ends the conversation, so Stop does not wait for a tool that hangs.
async function runToolCall(
  tools: ToolSource, call: ToolCall, run: ConversationRun, approvalProof?: ActionProof,
): Promise<ToolMessage> {
  const { options: hooks, signal } = run;
  const images = hooks.toolImages === true;
  hooks.onToolCall?.(call);
  let content: string | ToolResultPart[];
  try {
    const callOptions = approvalProof !== undefined ? { signal, images, approvalProof } : { signal, images };
    const result = await untilStopped(tools.callTool(call.name, call.arguments, callOptions), signal);
    content = await untilStopped(keptResult(result, images), signal);
  } catch (error) {
    signal?.throwIfAborted();
    content = toolError(error instanceof Error ? error.message : String(error));
  }
  hooks.onToolResult?.(call, toolResultStandIn(content));
  return { role: 'tool', toolCallId: call.id, name: call.name, content };
}

// The tools of one step: the site's source and the definitions the model was offered at that step.
interface OfferedTools {
  source: ToolSource;
  definitions: ToolDefinition[];
}

// The tool error a call gets in place of its run: its tool was not offered, or the answer already ran
// its share of tools. The words are fixed, since a name the model wrote is no tool result for an answer
// to repeat.
function refusalOf(call: ToolCall, offered: ToolDefinition[], hasRoom: boolean): ChatMessage | null {
  const refuse = (content: string): ChatMessage => ({ role: 'tool', toolCallId: call.id, name: call.name, content });
  if (!offered.some((definition) => definition.name === call.name)) {
    return refuse(NOT_OFFERED);
  }
  return hasRoom ? null : refuse(TOO_MANY_CALLS);
}

type ApprovalGateResult = { refusal: ChatMessage } | { refusal: null; proof?: ActionProof };

// The tool error the approval gate gives a call in place of its run, or `{ refusal: null }` with any second factor
// proof. The gate reads the conversation as the site gave it, the calls of this answer included.
async function approvalGate(
  run: ConversationRun, call: ToolCall, tools: OfferedTools, results: ChatMessage[],
): Promise<ApprovalGateResult> {
  const { options, approvalMemory } = run;
  if (!options.approval || !approvalMemory) {
    return { refusal: null };
  }
  const outcome = await gateToolCall({
    approval: options.approval, memory: approvalMemory, session: options.session, offered: tools.definitions,
    messages: [...options.messages, ...run.added, ...results], verifyAction: options.verifyAction, signal: run.signal,
  }, call);
  if (outcome.refusal === null) {
    return outcome;
  }
  // A call the visitor saw on a card or as a block opens a paragraph, as the page opens one on its update. A call a
  // rule denied stays out of the page, as a call to a tool not offered does.
  if (outcome.refusal !== DENIED) {
    run.watch?.toolCalled();
  }
  return { refusal: { role: 'tool', toolCallId: call.id, name: call.name, content: outcome.refusal } };
}

// Answers every call of one model answer, so each call keeps its result in the conversation. A stopped
// conversation runs no further tool.
async function answerToolCalls(run: ConversationRun, calls: ToolCall[], tools: OfferedTools): Promise<ChatMessage[]> {
  const { options } = run;
  const limit = options.maxToolCalls ?? DEFAULT_MAX_TOOL_CALLS;
  const results: ChatMessage[] = [];
  let ran = 0;
  for (const call of calls) {
    run.signal?.throwIfAborted();
    const quickRefusal = refusalOf(call, tools.definitions, ran < limit);
    if (quickRefusal) {
      results.push(quickRefusal);
      continue;
    }
    const gated = await approvalGate(run, call, tools, results);
    if (gated.refusal) {
      results.push(gated.refusal);
      continue;
    }
    ran += 1;
    // A refused call never reaches `onToolCall`, so the page opens no paragraph for it, and nor does the guard.
    run.watch?.toolCalled();
    const result = await runToolCall(tools.source, call, run, gated.proof);
    options.guard?.remember([result]);
    results.push(result);
  }
  return results;
}

// The answer that ends the conversation. Tool calls made when no tool was offered are left out, so the
// conversation ends on the model's text and a provider accepts it as it is.
function concluding(message: AssistantMessage): AssistantMessage {
  return message.toolCalls?.length ? { role: 'assistant', content: message.content } : message;
}

// The call a safety check blocked and the visitor allowed anyway, run once with the arguments the visitor saw. The
// conversation already holds the block under the call's id, so the run adds the call again under an id of its own,
// which providers require to be unique, while the interface's hooks see the call it showed.
async function runAllowedCall(run: ConversationRun, tools: ToolSource, call: ToolCall): Promise<void> {
  const sent = { ...call, id: `${call.id}${ALLOWED_SUFFIX}` };
  run.added.push({ role: 'assistant', content: '', toolCalls: [sent] });
  run.watch?.toolCalled();
  const result = await runToolCall(tools, call, run);
  run.options.guard?.remember([result]);
  run.added.push({ ...result, toolCallId: sent.id });
  if (run.approvalMemory) {
    noteApproval(run.approvalMemory);
  }
}

// Returns the messages the conversation gained: assistant turns and tool results, ending with
// the final assistant answer.
export async function runConversation(options: ConversationOptions): Promise<ChatMessage[]> {
  const run = startRun(options);
  const { tools } = options;
  if (tools && options.allowedCall) {
    await runAllowedCall(run, tools, options.allowedCall);
  }
  const maxSteps = options.maxSteps ?? DEFAULT_MAX_STEPS;
  // The catalog is read once, at the first step that offers tools. A run of one step never reads it, so
  // a catalog that cannot be read does not stop an answer that could not have used it.
  let catalog: Promise<ToolDefinition[]> | undefined;

  for (let step = 0; step < maxSteps; step += 1) {
    // The last step offers no tools, so the model has to conclude.
    const offered = tools && step < maxSteps - 1
      ? await untilStopped(catalog ??= tools.listTools({ signal: run.signal }), run.signal)
      : undefined;
    const response = await askModel(run, offered);
    refuseCutToolCalls(response);
    const { message } = response;
    if (!tools || !offered || !message.toolCalls?.length) {
      refuseEmptyAnswer(run, response);
      run.added.push(concluding(message));
      return run.added;
    }
    run.added.push(message);
    run.added.push(...await answerToolCalls(run, message.toolCalls, { source: tools, definitions: offered }));
  }
  return run.added;
}

export function finalAnswer(messages: ChatMessage[]): AssistantMessage | null {
  const last = messages.at(-1);
  return last?.role === 'assistant' ? last : null;
}
