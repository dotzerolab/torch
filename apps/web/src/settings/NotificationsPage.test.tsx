// @vitest-environment jsdom
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../api.ts';
import type { SessionWorkspace } from '../auth/useSession.ts';
import { LocaleProvider } from '../design/locale.tsx';
import { settingsSections } from './access.ts';

const api = vi.hoisted(() => ({ fetchPreferences: vi.fn(), savePreferences: vi.fn() }));
vi.mock('./notifications-api.ts', () => api);

const { NotificationsPage } = await import('./NotificationsPage.tsx');

const KINDS = [
  'handoff_received',
  'handoff_done',
  'handoff_nudged',
  'mention',
  'assigned',
  'subscribed_comment',
  'subscribed_state',
];
/** What the server answers when nobody has chosen anything: every kind, in app and by email as the defaults say. */
const defaults = () =>
  KINDS.map((kind) => ({
    kind,
    inApp: true,
    email: kind.startsWith('handoff') || kind === 'mention' || kind === 'assigned',
  }));

const workspace = (role: SessionWorkspace['role']): SessionWorkspace => ({
  id: 'w1',
  name: 'Demo',
  slug: 'demo',
  memberId: 'm1',
  role,
});

function show(locale: 'en' | 'it' = 'en') {
  return render(
    <LocaleProvider locale={locale}>
      <NotificationsPage workspace={workspace('member')} />
    </LocaleProvider>,
  );
}

const row = (name: RegExp | string) => screen.getByRole('row', { name });

beforeEach(() => {
  api.fetchPreferences.mockReset().mockResolvedValue(defaults());
  api.savePreferences.mockReset();
});
afterEach(() => cleanup());

describe('the notification settings', () => {
  it('defaults render from the server answer, one row per kind with its description', async () => {
    show();
    const table = await screen.findByRole('table', { name: 'Notifications' });
    expect(within(table).getAllByRole('row')).toHaveLength(1 + KINDS.length);
    const received = row(/You received a handoff/);
    expect(
      within(received).getByRole('checkbox', { name: /You received a handoff.*In app/ }),
    ).toBeChecked();
    expect(
      within(received).getByRole('checkbox', { name: /You received a handoff.*Email/ }),
    ).toBeChecked();
    const comment = row(/Comment on an issue you follow/);
    expect(within(comment).getByRole('checkbox', { name: /Email/ })).not.toBeChecked();
    expect(within(received).getByText(/Someone sends you a handoff/)).toBeTruthy();
    expect(api.fetchPreferences).toHaveBeenCalledWith('w1');
  });

  it('toggling email off saves and survives reload', async () => {
    const user = userEvent.setup();
    api.savePreferences.mockImplementation(
      async (_w: string, prefs: { kind: string; inApp: boolean; email: boolean }[]) =>
        defaults().map((one) => prefs.find((p) => p.kind === one.kind) ?? one),
    );
    const first = show();
    const box = await screen.findByRole('checkbox', { name: /You received a handoff.*Email/ });
    await user.click(box);
    expect(box).not.toBeChecked();
    await waitFor(() =>
      expect(api.savePreferences).toHaveBeenCalledWith('w1', [
        { kind: 'handoff_received', inApp: true, email: false },
      ]),
    );
    // A reload reads what the server now holds.
    api.fetchPreferences.mockResolvedValue(
      defaults().map((one) => (one.kind === 'handoff_received' ? { ...one, email: false } : one)),
    );
    first.unmount();
    show();
    expect(
      await screen.findByRole('checkbox', { name: /You received a handoff.*Email/ }),
    ).not.toBeChecked();
    expect(screen.getByRole('checkbox', { name: /You received a handoff.*In app/ })).toBeChecked();
  });

  it('a failed save rolls the toggle back and shows the error', async () => {
    const user = userEvent.setup();
    api.savePreferences.mockRejectedValue(new ApiError(0, 'network', 'down'));
    show();
    const box = await screen.findByRole('checkbox', { name: /You received a handoff.*In app/ });
    await user.click(box);
    await waitFor(() => expect(screen.getByRole('alert')).toBeTruthy());
    expect(screen.getByRole('alert')).toHaveTextContent(/could not be saved/i);
    expect(box).toBeChecked();
    expect(box).toBeEnabled();
  });

  it('says so when the choices cannot be read, and tries again', async () => {
    const user = userEvent.setup();
    api.fetchPreferences.mockRejectedValueOnce(new ApiError(0, 'network', 'down'));
    show();
    expect(await screen.findByRole('alert')).toHaveTextContent(/could not be loaded/i);
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('table', { name: 'Notifications' })).toBeTruthy();
  });

  it('shows a kind this version does not know by its name, with both choices', async () => {
    api.fetchPreferences.mockResolvedValue([{ kind: 'brand_new_kind', inApp: true, email: false }]);
    show();
    expect(
      await screen.findByRole('checkbox', { name: /brand_new_kind.*Email/ }),
    ).not.toBeChecked();
  });

  it('is in Italian too', async () => {
    show('it');
    expect(await screen.findByRole('table', { name: 'Notifiche' })).toBeTruthy();
  });

  it('every role has the tab', () => {
    for (const role of ['owner', 'admin', 'member', 'guest'] as const) {
      expect(settingsSections(workspace(role)), role).toContain('notifications');
    }
  });
});
