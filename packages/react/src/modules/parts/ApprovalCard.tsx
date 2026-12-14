// The card of a call that needs the visitor, for a chat with `approval`. While the call waits, the card names the
// action, shows what it will do (the site's own `approvalDetails`, or the call's arguments as labelled fields) and
// offers Approve, Decline and, unless a rule of the site asks for this tool, "Always approve in this chat". A call the
// Auto classifier blocked shows the classifier's reason and "Allow anyway", which runs it once after the answer
// ended. A declined call, a card left past its delay and a card the answer's Stop left open keep a line that says so.
// Answering moves the focus to the turn's list of tools, since the buttons leave with the answer.

import { useId } from 'react';
import type { MouseEvent, ReactNode } from 'react';
import type { ApprovalAnswer, ToolCall } from '@tensorpass/aiconnect';
import type { ToolActivity } from '../../useAiChat.ts';
import { useModuleCopy } from '../../ModuleCopyContext.ts';

// What a call will do, drawn by the site from its own data, such as the book and the price of an order.
export type ApprovalDetails = (call: ToolCall) => ReactNode;

const fieldText = (value: unknown): string => (typeof value === 'string' ? value : JSON.stringify(value));

function ArgumentFields({ args }: { args: Record<string, unknown> }) {
  const fields = Object.entries(args).filter(([, value]) => value !== undefined && value !== null && value !== '');
  if (fields.length === 0) {
    return null;
  }
  return (
    <dl className="aic-approval-fields">
      {fields.map(([name, value]) => (
        <div key={name}>
          <dt>{name}</dt>
          <dd>{fieldText(value)}</dd>
        </div>
      ))}
    </dl>
  );
}

// Moves the focus to the turn's tools, which hold the call's settled line once the buttons are gone.
function answered(event: MouseEvent<HTMLButtonElement>, act: () => void) {
  const list = event.currentTarget.closest<HTMLElement>('.aic-tools');
  act();
  list?.focus();
}

interface CardProps {
  activity: ToolActivity;
  // The action's name as the visitor reads it.
  label: string;
  // Whether the answer of the turn is still coming.
  live: boolean;
  details?: ReactNode;
}

function CardButtons({ activity }: { activity: ToolActivity }) {
  const { moduleMessages: copy } = useModuleCopy();
  const verify = activity.approval?.factor === 'verify';
  const answer = (value: ApprovalAnswer) => (event: MouseEvent<HTMLButtonElement>) => answered(event,
    () => activity.decide?.(value));
  return (
    <div className="aic-approval-actions">
      <button type="button" className="aic-approval-button" data-primary="" onClick={answer('approve')}>
        {verify ? copy.verify : copy.approve}
      </button>
      <button type="button" className="aic-approval-button" onClick={answer('decline')}>{copy.decline}</button>
      {!verify && activity.approval?.offersKind ? (
        <button type="button" className="aic-approval-button" data-quiet="" onClick={answer('approveKind')}>
          {copy.approveKind}
        </button>
      ) : null}
    </div>
  );
}

function PendingCard({ activity, label, live, details }: CardProps) {
  const { moduleMessages: copy } = useModuleCopy();
  const titleId = useId();
  const verify = activity.approval?.factor === 'verify';
  const open = live && Boolean(activity.decide);
  const verifying = live && Boolean(activity.approval?.verifying);
  return (
    <div className="aic-approval" role="group" aria-labelledby={titleId} data-state="pending">
      <p className="aic-approval-title" id={titleId}>
        {verify ? copy.verifyTitle : copy.approvalTitle} <span className="aic-approval-action">{label}</span>
      </p>
      {activity.approval?.fellBack ? <p className="aic-approval-note">{copy.approvalFellBack}</p> : null}
      {details ?? <ArgumentFields args={activity.call.arguments} />}
      {open ? <CardButtons activity={activity} /> : (
        <p className="aic-approval-status">{verifying ? copy.verifying : copy.approvalUnanswered}</p>
      )}
    </div>
  );
}

function BlockedCard({ activity, label, live }: CardProps) {
  const { moduleMessages: copy } = useModuleCopy();
  const titleId = useId();
  const { allowAnyway } = activity;
  return (
    <div className="aic-approval" role="group" aria-labelledby={titleId} data-state="blocked">
      <p className="aic-approval-title" id={titleId}>
        {copy.approvalBlocked} <span className="aic-approval-action">{label}</span>
      </p>
      {activity.approval?.reason ? <p className="aic-approval-reason">{activity.approval.reason}</p> : null}
      {!live && allowAnyway ? (
        <div className="aic-approval-actions">
          <button type="button" className="aic-approval-button"
            onClick={(event) => answered(event, allowAnyway)}>{copy.allowAnyway}</button>
        </div>
      ) : null}
    </div>
  );
}

function SettledLine({ activity, label }: Pick<CardProps, 'activity' | 'label'>) {
  const { moduleMessages: copy } = useModuleCopy();
  const word = activity.approval?.status === 'expired' ? copy.approvalExpired : copy.approvalDeclined;
  return (
    <div className="aic-approval" data-state={activity.approval?.status}>
      <p className="aic-approval-title">
        <span className="aic-approval-action">{label}</span> <span className="aic-approval-status">{word}</span>
      </p>
    </div>
  );
}

// The card of a call whose approval is not settled by a run, or null for a call that ran.
export function ApprovalCard(props: CardProps) {
  switch (props.activity.approval?.status) {
    case 'pending':
      return <PendingCard {...props} />;
    case 'blocked':
      return <BlockedCard {...props} />;
    case 'declined':
    case 'expired':
      return <SettledLine {...props} />;
    default:
      return null;
  }
}
