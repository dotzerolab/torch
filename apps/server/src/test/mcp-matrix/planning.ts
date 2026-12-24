import type { MatrixGroup } from './types.ts';

// Projects, cycles and the notification list (P3f). The sub-phase fills the rows and removes `todo`.
export const PLANNING: MatrixGroup = {
  name: 'planning',
  tools: [
    'project_list',
    'project_get',
    'project_update_post',
    'cycle_list',
    'cycle_get',
    'inbox_list',
  ],
  todo: true,
  rows: [],
};
