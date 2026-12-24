import type { MatrixGroup } from './types.ts';

// Handoffs, the team load and the upload line (P3g). The sub-phase fills the rows and removes `todo`.
export const HANDOFFS: MatrixGroup = {
  name: 'handoffs',
  tools: [
    'handoff_send',
    'handoff_inbox',
    'handoff_sent',
    'handoff_get',
    'handoff_set_status',
    'handoff_nudge',
    'handoff_cancel',
    'handoff_close_for',
    'handoff_read_file',
    'attachment_upload_url',
    'team_list',
    'team_load',
    'handoff_report',
  ],
  todo: true,
  rows: [],
};
