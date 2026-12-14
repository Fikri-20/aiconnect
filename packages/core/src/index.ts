// The site's side of AI Connect: the connection to the visitor's AI through the AI Wallet or, without it,
// through an account the visitor signs in to on the page, the conversation loop that runs the site's tools
// under the chat's guards, the site's tools read from its MCP server, and the `fetch` that lets the AI SDK a
// site already uses answer through the same connection. Tool approval has its own entry, `./approval`, and its
// main pieces are here too.

export {
  APPROVAL_INSTRUCTIONS, approvalPolicyOf, CONFIRMED_ACTIONS, createApprovalMemory, decideApproval,
  DEFAULT_APPROVAL_TIMEOUT_MS,
} from './approval/index.ts';
export type {
  ApprovalAnswer, ApprovalDecision, ApprovalEffect, ApprovalMemory, ApprovalMode, ApprovalPolicy, ApprovalRequest,
  ApprovalRule, ApprovalSetting, ApprovalStatus, ApprovalUpdate, ConfirmedAction, ConversationApproval, VerifyAction,
} from './approval/index.ts';
export type { AttachmentPolicy } from './attachments/attachmentPolicy.ts';
export {
  attachedText, contentParts, dataUrl, decodeBase64Text, encodeBase64Text, fileText, inlineData, isTextFile, PDF_TYPE,
  textOf,
} from './chatContent.ts';
export type { InlineData } from './chatContent.ts';
export { AiConnect } from './client.ts';
export type {
  ActiveWebKey, AiConnectOptions, ConnectedState, ConnectionState, SdkOptions, WebSignInFailure,
} from './client.ts';
export { takesToolImages } from './connectionState.ts';
export type { LocalAccess } from './localConnection/localAccess.ts';
export { DICTATION_SAMPLE_RATE } from './dictation.ts';
export type {
  Dictation, DictationEvent, DictationRequest, DictationSession, DictationStart,
} from './dictation.ts';
export * from './guards/index.ts';
export {
  AI_CATALOG_PATH, AI_CATALOG_TYPE, cardEntriesOf, discoverMcpServer, MCP_LINK_REL, SERVER_CARD_TYPE, serverOfCard,
} from './mcpDiscovery.ts';
export type { CatalogCardEntry, DiscoveredMcpServer, McpDiscoveryOptions } from './mcpDiscovery.ts';
export { McpToolSource } from './mcpToolSource.ts';
export type { McpFetch, McpToolSourceOptions } from './mcpToolSource.ts';
export {
  BROWSER_NAMES, browserOf, visitorBrowser, walletInstallUrl, walletStore, WALLET_STORES,
} from './visitorBrowser.ts';
export type { BrowserSignals, VisitorBrowser, WalletStore } from './visitorBrowser.ts';
export {
  androidBrowserOf, iosBrowserOf, safariLink, visitorWalletRoute, walletAppLink, walletRouteOf,
} from './walletRoute.ts';
export type { AndroidBrowser, WalletRoute } from './walletRoute.ts';
export { appendAnswer } from './answerSteps.ts';
export { isToolError, toolError } from './toolError.ts';
export { finalAnswer, runConversation } from './toolLoop.ts';
export { TOOL_IMAGE_LIMITS, toolResultsForModel, toolResultStandIn } from './toolResults.ts';
export type { ConversationHooks, ConversationOptions } from './toolLoop.ts';
export type * from './types.ts';
export { WalletRequestError } from './walletProvider.ts';
export { WALLET_FAILURE_CODES, failureCodeOf, isFailureCode, refusalCodeOf } from './failures.ts';
export type { WalletFailureCode } from './failures.ts';
export type { ChatEvent, WalletChatParams, WalletHost, WalletProvider, WalletRefusal } from './walletProvider.ts';
export type { WalletFetch } from './wireProtocols/walletFetch.ts';
export { finishSignIn } from './webAccounts/finishSignIn.ts';
export type { SignInReturn } from './webAccounts/finishSignIn.ts';
export { isSignInReturn } from './webAccounts/signInWindow.ts';
export { PLAN_GATEWAY } from './webAccounts/tensorPassAccount.ts';
export type { PlanAccess, PlanOffer, PlanPrice, PlanSubscription } from './webAccounts/tensorPassPlan.ts';
export type { PlanLevel } from './webAccounts/tensorPassAccount.ts';
export { WEB_ACCOUNT_NAMES } from './webAccounts/webAccount.ts';
export type { WebAccountId } from './webAccounts/webAccountStore.ts';
