// @vitest-environment jsdom

import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { TeamSettings } from '@torch/shared/planning/team-settings';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionWorkspace } from '../auth/useSession.ts';
import { ToastProvider } from '../design/components/Toast.tsx';
import { LocaleProvider } from '../design/locale.tsx';

const api = { getTeamSettings: vi.fn(), updateTeamSettings: vi.fn() };
vi.mock('./admin-api.ts', () => ({ adminApi: api }));
const awaitSynced = vi.fn(async () => undefined);
vi.mock('../sync/collections.ts', () => ({ awaitSynced }));
vi.mock('../sync/shapes.ts', () => ({ teamsCollection: () => ({}) }));

const { TeamSettingsDialog } = await import('./TeamSettingsDialog.tsx');

const saved: TeamSettings = {
  timezone: 'Europe/Rome',
  cyclesEnabled: true,
  cycleWeeks: 1,
  cycleStartWeekday: 1,
  cycleStartMinute: 0,
  cycleUpcoming: 2,
  triageEnabled: false,
  estimateScale: 'fibonacci',
};
const workspace = (role: SessionWorkspace['role']): SessionWorkspace => ({
  id: 'w1',
  name: 'Demo',
  slug: 'demo',
  memberId: 'm1',
  role,
});
const team = { id: 'team-eng', key: 'ENG', name: 'Engineering' };

function open(
  role: SessionWorkspace['role'] = 'admin',
  onClose = vi.fn(),
  activeCycleEndsAt?: Date,
) {
  render(
    <LocaleProvider locale="en">
      <ToastProvider>
        <TeamSettingsDialog
          workspace={workspace(role)}
          team={team}
          now={new Date('2027-03-18T12:00:00Z')}
          activeCycleEndsAt={activeCycleEndsAt}
          onClose={onClose}
        />
      </ToastProvider>
    </LocaleProvider>,
  );
  return onClose;
}

beforeEach(() => {
  api.getTeamSettings.mockReset().mockResolvedValue({ settings: saved });
  api.updateTeamSettings.mockReset().mockResolvedValue({ txid: 7 });
  awaitSynced.mockClear();
});
afterEach(cleanup);

describe('TeamSettingsDialog', () => {
  it('a member opening the page sees NoAccess', async () => {
    open('member');
    expect(await screen.findByTestId('no-access')).toBeVisible();
    expect(api.getTeamSettings).not.toHaveBeenCalled();
  });

  it.each(['owner', 'admin'] as const)('%s reaches the form', async (role) => {
    open(role);
    expect(await screen.findByTestId('team-settings-form')).toBeVisible();
    expect(screen.queryByTestId('no-access')).toBeNull();
  });

  it('the preview for Europe/Rome, weekly, Monday shows 2027-03-22 to 2027-03-29', async () => {
    open();
    const preview = await screen.findByTestId('cycle-preview');
    const rows = within(preview).getAllByRole('listitem');
    expect(rows).toHaveLength(3);
    const times = within(rows[0] as HTMLElement).getAllByRole('time');
    expect(times.map((el) => el.getAttribute('datetime'))).toEqual(['2027-03-22', '2027-03-29']);
  });

  it('chains the preview from the active cycle and says it keeps its dates', async () => {
    api.getTeamSettings.mockResolvedValue({ settings: { ...saved, cycleWeeks: 2 } });
    open('admin', vi.fn(), new Date('2027-03-23T23:00:00Z'));
    const preview = await screen.findByTestId('cycle-preview');
    const first = within(within(preview).getAllByRole('listitem')[0] as HTMLElement).getAllByRole(
      'time',
    );
    expect(first.map((el) => el.getAttribute('datetime'))).toEqual(['2027-03-24', '2027-04-07']);
    expect(screen.getByTestId('active-keeps-dates')).toHaveTextContent('keeps its dates');
  });

  it('turning cycles on again ignores a leftover active cycle: it counts from the next weekday', async () => {
    api.getTeamSettings.mockResolvedValue({ settings: { ...saved, cyclesEnabled: false } });
    open('admin', vi.fn(), new Date('2027-03-23T23:00:00Z'));
    await userEvent.click(await screen.findByRole('switch', { name: 'Cycles' }));
    const preview = await screen.findByTestId('cycle-preview');
    const first = within(within(preview).getAllByRole('listitem')[0] as HTMLElement).getAllByRole(
      'time',
    );
    expect(first[0]?.getAttribute('datetime')).toBe('2027-03-22');
    expect(screen.queryByTestId('active-keeps-dates')).toBeNull();
  });

  it('saving sends only changed keys', async () => {
    open();
    await userEvent.click(await screen.findByRole('switch', { name: 'Triage' }));
    await userEvent.click(screen.getByTestId('team-settings-save'));
    await waitFor(() => expect(api.updateTeamSettings).toHaveBeenCalled());
    expect(api.updateTeamSettings).toHaveBeenCalledWith('w1', 'team-eng', { triageEnabled: true });
    await waitFor(() => expect(awaitSynced).toHaveBeenCalled());
  });

  it('keeps Save off while nothing has changed', async () => {
    open();
    expect(await screen.findByTestId('team-settings-save')).toBeDisabled();
  });

  it('an invalid timezone cannot be typed (list only)', async () => {
    open();
    const box = await screen.findByRole('combobox', { name: 'Time zone' });
    await userEvent.clear(box);
    await userEvent.type(box, 'Mars/Olympus');
    expect(screen.queryAllByRole('option')).toHaveLength(0);
    expect(screen.getByText('No time zone matches.')).toBeVisible();
    // Leaving the field brings the chosen zone back; nothing typed is ever saved.
    await userEvent.tab();
    expect(box).toHaveValue('Europe/Rome');
    expect(screen.getByTestId('team-settings-save')).toBeDisabled();
  });

  it('picking a zone from the list changes it and moves the preview', async () => {
    open();
    const box = await screen.findByRole('combobox', { name: 'Time zone' });
    await userEvent.clear(box);
    await userEvent.type(box, 'Los_Angeles');
    await userEvent.click(await screen.findByRole('option', { name: 'America/Los_Angeles' }));
    expect(box).toHaveValue('America/Los_Angeles');
    await userEvent.click(screen.getByTestId('team-settings-save'));
    await waitFor(() =>
      expect(api.updateTeamSettings).toHaveBeenCalledWith('w1', 'team-eng', {
        timezone: 'America/Los_Angeles',
      }),
    );
  });

  it('turning cycles off warns that the active cycle will close at its end', async () => {
    open();
    expect(screen.queryByTestId('cycles-off-warning')).toBeNull();
    await userEvent.click(await screen.findByRole('switch', { name: 'Cycles' }));
    expect(screen.getByTestId('cycles-off-warning')).toHaveTextContent(
      'The active cycle will close at its end',
    );
  });

  it('turning cycles on for a team still on the default zone proposes the browser zone', async () => {
    api.getTeamSettings.mockResolvedValue({
      settings: { ...saved, cyclesEnabled: false, timezone: 'UTC' },
    });
    const spy = vi
      .spyOn(Intl.DateTimeFormat.prototype, 'resolvedOptions')
      .mockReturnValue({ timeZone: 'Europe/Rome' } as Intl.ResolvedDateTimeFormatOptions);
    open();
    await userEvent.click(await screen.findByRole('switch', { name: 'Cycles' }));
    expect(screen.getByRole('combobox', { name: 'Time zone' })).toHaveValue('Europe/Rome');
    spy.mockRestore();
  });

  it('shows the server refusal and keeps the dialog open', async () => {
    api.updateTeamSettings.mockRejectedValue(new Error('boom'));
    const onClose = open();
    await userEvent.click(await screen.findByRole('switch', { name: 'Triage' }));
    await userEvent.click(screen.getByTestId('team-settings-save'));
    expect(await screen.findByRole('alert')).toBeVisible();
    expect(onClose).not.toHaveBeenCalled();
  });
});
