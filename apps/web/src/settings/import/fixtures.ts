// Shapes the import screens are tested with: invented names (`example.test`), keys made at run time, never a real value.
import { randomBytes } from 'node:crypto';
import {
  IMPORT_KINDS,
  type ImportConnectAnswer,
  type ImportConnectionView,
  type ImportOptions,
  type ImportReport,
  type ImportRunView,
  type ImportSourceTeam,
} from '@torch/shared/import-access';

/** A key that looks like one and matches no real format: made fresh in every run. */
export const makeKey = () => `k${randomBytes(24).toString('hex')}`;

export const sourceTeam = (over: Partial<ImportSourceTeam> = {}): ImportSourceTeam => ({
  id: '11111111-1111-4111-8111-111111111111',
  key: 'ENG',
  name: 'Engineering',
  visibility: 'public',
  issues: 120,
  members: 8,
  retired: false,
  ...over,
});

export const OPS = sourceTeam({
  id: '22222222-2222-4222-8222-222222222222',
  key: 'OPS',
  name: 'Operations',
  visibility: 'private',
  issues: 1,
  members: 3,
});

export const connection = (over: Partial<ImportConnectionView> = {}): ImportConnectionView => ({
  id: 'c1',
  orgName: 'Example Org',
  orgUrlKeys: ['example-org'],
  keyOwnerName: 'Kim Key',
  createdAt: '2026-12-25T10:00:00.000Z',
  expiresAt: '2026-12-26T10:00:00.000Z',
  keyPresent: true,
  mine: true,
  ...over,
});

export const connectAnswer = (
  teams: ImportSourceTeam[] = [sourceTeam(), OPS],
): ImportConnectAnswer => ({
  connection: connection(),
  teams,
  keyOwnerIsAdmin: false,
});

export const options = (over: Partial<ImportOptions> = {}): ImportOptions => ({
  teamIds: [sourceTeam().id],
  privateTeamIds: [],
  emailOverrides: {},
  workspaceDocumentsTeamId: null,
  conflicts: 'keep_local',
  confirmExposure: false,
  ...over,
});

export const run = (over: Partial<ImportRunView> = {}): ImportRunView => ({
  id: 'r1',
  kind: 'dry_run',
  status: 'done',
  phase: 'plan',
  errorCode: null,
  retry: null,
  dryRunId: null,
  options: options(),
  progress: {
    done: 10,
    total: 10,
    files: { ready: 0, pending: 0, failed: 0, bytes: 0 },
    waitingUntil: null,
  },
  createdAt: '2026-12-25T10:00:00.000Z',
  startedAt: '2026-12-25T10:00:01.000Z',
  finishedAt: '2026-12-25T10:01:00.000Z',
  mine: true,
  ...over,
});

const zero = { found: 0, create: 0, update: 0, same: 0, conflict: 0, skipped: 0 };
export const emptyCounts = (): ImportReport['counts'] =>
  Object.fromEntries(IMPORT_KINDS.map((kind) => [kind, { ...zero }])) as ImportReport['counts'];

export const report = (over: Partial<ImportReport> = {}): ImportReport => ({
  counts: emptyCounts(),
  teams: [],
  hiddenTeams: 0,
  people: [],
  peopleTotal: 0,
  exposure: [],
  files: { count: 0 },
  blockers: 0,
  noteCounts: [],
  ...over,
});

type AnyMock = {
  mockResolvedValue: (value: unknown) => unknown;
  mockResolvedValueOnce: (value: unknown) => unknown;
  mockRejectedValue: (error: unknown) => unknown;
  mockRejectedValueOnce: (error: unknown) => unknown;
  mockImplementation: (fn: () => unknown) => unknown;
  mockImplementationOnce: (fn: () => unknown) => unknown;
};

/**
 * Makes every mocked call answer late, by `MOCK_DELAY_MS` milliseconds (nothing when it is not set), so a test that reads a list
 * before the answer is there fails here as it would on a slow machine. The tests of this folder are run once with 30.
 */
export function slowMocks(mocks: Record<string, unknown>) {
  const ms = Number(process.env.MOCK_DELAY_MS ?? 0);
  if (!(ms > 0)) return;
  const later = <T>(
    settle: (resolve: (value: T) => void, reject: (error: unknown) => void) => void,
  ) => new Promise<T>((resolve, reject) => setTimeout(() => settle(resolve, reject), ms));
  for (const mock of Object.values(mocks) as AnyMock[]) {
    mock.mockResolvedValue = (value) =>
      mock.mockImplementation(() => later((resolve) => resolve(value)));
    mock.mockResolvedValueOnce = (value) =>
      mock.mockImplementationOnce(() => later((resolve) => resolve(value)));
    mock.mockRejectedValue = (error) =>
      mock.mockImplementation(() => later((_, reject) => reject(error)));
    mock.mockRejectedValueOnce = (error) =>
      mock.mockImplementationOnce(() => later((_, reject) => reject(error)));
  }
}
