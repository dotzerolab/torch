import { describe, expect, it } from 'vitest';
import type { SessionWorkspace } from '../auth/useSession.ts';
import { canSeeTemplateSettings, settingsSections } from './access.ts';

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
      'notifications',
      'teams',
      'workflow',
      'labels',
      'templates',
      'members',
      'import',
      'connect-app',
    ]);
    expect(settingsSections(as('admin'))).toEqual([
      'profile',
      'notifications',
      'teams',
      'workflow',
      'labels',
      'templates',
      'members',
      'import',
      'connect-app',
    ]);
    expect(settingsSections(as('member'))).toEqual([
      'profile',
      'notifications',
      'teams',
      'labels',
      'connect-app',
    ]);
    expect(settingsSections(as('guest'))).toEqual([
      'profile',
      'notifications',
      'teams',
      'connect-app',
    ]);
  });
});

describe('canSeeTemplateSettings', () => {
  it('is for owners and admins: a member and a guest use templates and do not manage them', () => {
    expect(canSeeTemplateSettings(as('owner'))).toBe(true);
    expect(canSeeTemplateSettings(as('admin'))).toBe(true);
    expect(canSeeTemplateSettings(as('member'))).toBe(false);
    expect(canSeeTemplateSettings(as('guest'))).toBe(false);
  });
});
