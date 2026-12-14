// The words of tool approval in the interface modules, in each built in language: the card that asks the visitor to
// approve a call, how each call was settled, and the line of a call the Auto classifier blocked. The modules' copy
// (moduleMessages.ts) holds them, so a site sets its own through `moduleMessages`.

import type { Locale } from './pickerMessages.ts';

export interface ApprovalMessages {
  // The card's heading.
  approvalTitle: string;
  approve: string;
  decline: string;
  // Approves the tool for the rest of the conversation.
  approveKind: string;
  // The name of an action whose tool the site keeps out of `visibleTools` and gives no label.
  approvalAction: string;
  // The settled call's word beside its tool: waiting, approved, declined, not answered in time, not answered before
  // the answer stopped.
  approvalWaiting: string;
  approvalApproved: string;
  approvalDeclined: string;
  approvalExpired: string;
  approvalUnanswered: string;
  // The line of a call the classifier blocked, with its reason under it, and the button that runs it once.
  approvalBlocked: string;
  allowAnyway: string;
  // Shown on the cards once Auto switched to Ask after too many blocks.
  approvalFellBack: string;
  // The card's heading and primary button when a rule requires a second factor, and the status while it runs.
  verifyTitle: string;
  verify: string;
  verifying: string;
}

const en: ApprovalMessages = {
  approvalTitle: 'Approve this action?',
  approve: 'Approve',
  decline: 'Decline',
  approveKind: 'Always approve in this chat',
  approvalAction: 'This action',
  approvalWaiting: 'Waiting for you',
  approvalApproved: 'Approved',
  approvalDeclined: 'Declined',
  approvalExpired: 'Not answered in time',
  approvalUnanswered: 'Not answered',
  approvalBlocked: 'Action blocked',
  allowAnyway: 'Allow anyway',
  approvalFellBack: 'Too many actions were blocked. This chat now asks you before each action.',
  verifyTitle: 'Verify this action?',
  verify: 'Verify',
  verifying: 'Verifying',
};

const fr: ApprovalMessages = {
  approvalTitle: 'Valider cette action ?',
  approve: 'Valider',
  decline: 'Refuser',
  approveKind: 'Toujours valider dans cette conversation',
  approvalAction: 'Cette action',
  approvalWaiting: 'En attente de votre réponse',
  approvalApproved: 'Validée',
  approvalDeclined: 'Refusée',
  approvalExpired: 'Sans réponse à temps',
  approvalUnanswered: 'Sans réponse',
  approvalBlocked: 'Action bloquée',
  allowAnyway: 'Autoriser quand même',
  approvalFellBack: 'Trop d\'actions ont été bloquées. Cette conversation vous demande maintenant votre accord avant '
    + 'chaque action.',
  verifyTitle: 'Vérifier cette action\u00a0?',
  verify: 'Vérifier',
  verifying: 'Vérification en cours',
};

const he: ApprovalMessages = {
  approvalTitle: 'לאשר את הפעולה?',
  approve: 'אישור',
  decline: 'דחייה',
  approveKind: 'לאשר תמיד בשיחה הזו',
  approvalAction: 'הפעולה הזו',
  approvalWaiting: 'ממתין לתשובתך',
  approvalApproved: 'אושר',
  approvalDeclined: 'נדחה',
  approvalExpired: 'לא נענה בזמן',
  approvalUnanswered: 'לא נענה',
  approvalBlocked: 'הפעולה נחסמה',
  allowAnyway: 'לאפשר בכל זאת',
  approvalFellBack: 'יותר מדי פעולות נחסמו. מעכשיו השיחה הזו תבקש את אישורך לפני כל פעולה.',
  verifyTitle: 'לאמת את הפעולה?',
  verify: 'אימות',
  verifying: 'מאמת',
};

const ar: ApprovalMessages = {
  approvalTitle: 'هل توافق على هذا الإجراء؟',
  approve: 'موافقة',
  decline: 'رفض',
  approveKind: 'الموافقة دائمًا في هذه المحادثة',
  approvalAction: 'هذا الإجراء',
  approvalWaiting: 'بانتظار ردك',
  approvalApproved: 'تمت الموافقة',
  approvalDeclined: 'مرفوض',
  approvalExpired: 'لم يتم الرد في الوقت المحدد',
  approvalUnanswered: 'لم يتم الرد',
  approvalBlocked: 'تم حظر الإجراء',
  allowAnyway: 'السماح على أي حال',
  approvalFellBack: 'تم حظر عدد كبير من الإجراءات. ستطلب هذه المحادثة موافقتك الآن قبل كل إجراء.',
  verifyTitle: 'هل تريد التحقق من هذا الإجراء؟',
  verify: 'تحقق',
  verifying: 'جارٍ التحقق',
};

const zh: ApprovalMessages = {
  approvalTitle: '批准此操作？',
  approve: '批准',
  decline: '拒绝',
  approveKind: '在本次对话中始终批准',
  approvalAction: '此操作',
  approvalWaiting: '等待你的回复',
  approvalApproved: '已批准',
  approvalDeclined: '已拒绝',
  approvalExpired: '未及时回复',
  approvalUnanswered: '未回复',
  approvalBlocked: '操作已被拦截',
  allowAnyway: '仍然允许',
  approvalFellBack: '被拦截的操作过多。此对话现在会在每次操作前征求你的同意。',
  verifyTitle: '验证此操作？',
  verify: '验证',
  verifying: '正在验证',
};

export const builtInApprovalMessages: Record<Locale, ApprovalMessages> = { en, fr, he, ar, zh };
