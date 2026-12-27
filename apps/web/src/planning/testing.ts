// Plain objects for the tests of the planning screens.
import type { SyncedTeam } from '../sync/collections.ts';
import type { ProjectDto } from './types.ts';

export const makeProject = (n: number, extra: Partial<ProjectDto> = {}): ProjectDto => ({
  id: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`,
  name: `Project ${n}`,
  icon: null,
  summary: '',
  leadId: null,
  status: 'started',
  startDate: null,
  targetDate: null,
  health: null,
  healthAt: null,
  createdBy: 'me',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  archivedAt: null,
  teamIds: [makeTeam('ENG').id],
  memberIds: [],
  progress: { issues: 0, done: 0, points: 0, donePoints: 0 },
  canEdit: true,
  ...extra,
});

/** A team id that is a real-looking UUID, as the server's ids are (the shared input rules check the shape). */
const teamId = (key: string) =>
  `00000000-0000-4000-9000-${[...key]
    .map((c) => c.charCodeAt(0).toString(16))
    .join('')
    .padStart(12, '0')
    .slice(0, 12)}`;

export const makeTeam = (key: string, extra: Partial<SyncedTeam> = {}): SyncedTeam => ({
  id: teamId(key),
  workspace_id: 'w',
  key,
  name: `Team ${key}`,
  private: false,
  cycles_enabled: false,
  triage_enabled: false,
  estimate_scale: 'fibonacci',
  moving_from: null,
  ...extra,
});
