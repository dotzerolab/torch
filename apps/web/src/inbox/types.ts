// What the handoff and notification routes answer, as the web reads it. These mirror the server's DTOs (the browser never
// imports server code); a field the web does not use is left out.
import type { HandoffStatus } from '@torch/shared/handoff';

export type PersonRef = { id: string; name: string; handle: string };

/** Status, nudges and reachability are `null` for a recipient the viewer may not read them of. */
export type RecipientDto = {
  member: PersonRef;
  status: HandoffStatus | null;
  statusChangedAt: string | null;
  closedBySender: boolean | null;
  nudgeCount: number | null;
  lastNudgedAt: string | null;
  unreachable: boolean | null;
};

export type HandoffFile = { id: string; path: string; size: number; contentType: string };

export type HandoffDto = {
  id: string;
  number: number;
  title: string;
  body: string;
  message: string | null;
  project: string | null;
  sender: PersonRef;
  replyToId: string | null;
  issue: { id: string; identifier: string; title: string } | null;
  createdAt: string;
  releaseAt: string;
  releasedAt: string | null;
  canceledAt: string | null;
  recipients: RecipientDto[];
  attachments: HandoffFile[];
};

export type NotificationDto = {
  id: string;
  kind: string;
  createdAt: string;
  readAt: string | null;
  actor: PersonRef | null;
  issue: { id: string; identifier: string; title: string } | null;
  handoff: { id: string; number: number; title: string } | null;
  comment: { id: string } | null;
  state: { id: string; name: string } | null;
};

/** One line of the Inbox: a handoff somebody sent me, or a notification. `createdAt` is when it reached me. */
export type InboxItem =
  | { kind: 'handoff'; key: string; id: string; createdAt: string; handoff: HandoffDto }
  | {
      kind: 'notification';
      key: string;
      id: string;
      createdAt: string;
      notification: NotificationDto;
    };
