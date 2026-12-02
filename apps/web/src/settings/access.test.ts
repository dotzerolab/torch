import { describe, expect, it } from 'vitest';
import type { SessionWorkspace } from '../auth/useSession.ts';
import { settingsSections } from './access.ts';

const as = (role: SessionWorkspace['role']): SessionWorkspace => ({
  id: 'w1',
  name: 'Demo',
  slug: 'demo',
  memberId: 'me',
  role,
});

describe('settingsSections', () => {
  it('lists the sections a role has a tab for, in the order of the tabs', () => {
    expect(settingsSections(as('owner'))).toEqual([
      'profile',
      'teams',
      'workflow',
      'labels',
      'members',
    ]);
    expect(settingsSections(as('admin'))).toEqual([
      'profile',
      'teams',
      'workflow',
      'labels',
      'members',
    ]);
    expect(settingsSections(as('member'))).toEqual(['profile', 'teams', 'labels']);
    expect(settingsSections(as('guest'))).toEqual(['profile', 'teams']);
  });
});
