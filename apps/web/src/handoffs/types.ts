// What the team load and the report routes answer, as the web reads it (mirrors the server's DTOs; the browser never
// imports server code). Titles and numbers only: neither view ever carries a body, a message or a file name.
import type { PersonRef } from '../inbox/types.ts';

export type OpenHandoff = {
  handoffId: string;
  number: number;
  title: string;
  sender: PersonRef;
  createdAt: string;
  status: 'new' | 'downloaded' | 'working';
};

export type TeamLoadPerson = PersonRef & { open: OpenHandoff[] };

export type AttentionReason = 'old' | 'nudged' | 'stuck';

export type ReportRow = {
  handoffId: string;
  number: number;
  title: string;
  project: string | null;
  sender: PersonRef;
  recipients: PersonRef[];
  /** When it was released (sent) or finished (closed). */
  at: string;
  closedBySender?: boolean;
};

export type HandoffReport = {
  /** `until` is where the range ends, not included. */
  period: { from: string; until: string };
  totals: {
    sent: number;
    recipientsReached: number;
    done: number;
    closedBySender: number;
    open: number;
    canceled: number;
  };
  perPerson: { person: PersonRef; received: number; done: number; open: number }[];
  perProject: { project: string | null; sent: number; done: number; open: number }[];
  toLookAt: {
    handoffId: string;
    number: number;
    title: string;
    reason: AttentionReason;
    recipient: PersonRef;
  }[];
  closed: ReportRow[];
  sent: ReportRow[];
};
