import type { MatrixGroup } from './types.ts';

// Issues, comments, labels and saved views.
export const ISSUES: MatrixGroup = {
  name: 'issues',
  tools: [
    'issue_search',
    'issue_get',
    'issue_create',
    'issue_update',
    'comment_add',
    'label_list',
    'view_list',
    'view_run',
  ],
  todo: true,
  rows: [],
};
