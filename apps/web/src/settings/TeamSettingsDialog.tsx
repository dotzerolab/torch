import { canManageTeams } from '@torch/shared/permissions';
import { localDay } from '@torch/shared/planning/calendar';
import type { TeamSettings } from '@torch/shared/planning/team-settings';
import { type KeyboardEvent, useId, useMemo, useState } from 'react';
import type { SessionWorkspace } from '../auth/useSession.ts';
import { Button } from '../design/components/Button.tsx';
import { Dialog } from '../design/components/Dialog.tsx';
import { Input } from '../design/components/Input.tsx';
import { Select } from '../design/components/Select.tsx';
import { useToast } from '../design/components/Toast.tsx';
import { useLocale, useT, useTn } from '../design/locale.tsx';
import { adminFailureMessage } from '../errors.ts';
import { awaitSynced } from '../sync/collections.ts';
import { teamsCollection } from '../sync/shapes.ts';
import { actorOf } from './access.ts';
import { adminApi } from './admin-api.ts';
import { NoAccess } from './NoAccess.tsx';
import {
  browserTimezone,
  closesActiveCycle,
  ESTIMATE_SCALE_CHOICES,
  minuteToTime,
  previewWindows,
  settingsChanges,
  timeToMinute,
  timezoneChoices,
} from './team-settings-model.ts';
import { useRest } from './useRest.ts';

const MAX_LISTED_ZONES = 60;

/**
 * A zone picker that only takes a zone from the list: typing narrows the list and never becomes the value, and leaving
 * the field puts the chosen zone back.
 */
function TimezoneField({
  value,
  zones,
  onChange,
}: {
  value: string;
  zones: string[];
  onChange: (zone: string) => void;
}) {
  const t = useT();
  const ids = useId();
  const [query, setQuery] = useState<string | null>(null);
  const [active, setActive] = useState(0);
  const open = query !== null;
  const needle = (query ?? '')
    .trim()
    .toLowerCase()
    .replace(/[\s_]+/g, '_');
  const shown = useMemo(
    () => zones.filter((zone) => zone.toLowerCase().includes(needle)).slice(0, MAX_LISTED_ZONES),
    [zones, needle],
  );

  function choose(zone: string) {
    onChange(zone);
    setQuery(null);
  }

  function onKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      if (!open) setQuery('');
      setActive((index) => Math.min(index + 1, Math.max(shown.length - 1, 0)));
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      setActive((index) => Math.max(index - 1, 0));
    } else if (event.key === 'Enter' && open) {
      event.preventDefault();
      const zone = shown[active];
      if (zone) choose(zone);
    } else if (event.key === 'Escape' && open) {
      // The dialog would close on Escape: this one only closes the list.
      event.stopPropagation();
      setQuery(null);
    }
  }

  return (
    <div className="tz-field">
      <Input
        role="combobox"
        aria-label={t('settings.teams.settings.timezone')}
        aria-expanded={open}
        aria-controls={`${ids}-list`}
        aria-autocomplete="list"
        autoComplete="off"
        spellCheck={false}
        value={query ?? value}
        onFocus={(event) => event.target.select()}
        onChange={(event) => {
          setQuery(event.target.value);
          setActive(0);
        }}
        onBlur={() => setQuery(null)}
        onKeyDown={onKeyDown}
      />
      {open ? (
        <div id={`${ids}-list`} role="listbox" className="tz-field__list">
          {shown.length === 0 ? (
            <div className="tz-field__none">{t('settings.teams.settings.timezoneNone')}</div>
          ) : (
            shown.map((zone, index) => (
              <div
                key={zone}
                role="option"
                tabIndex={-1}
                aria-selected={zone === value}
                data-active={index === active ? 'true' : undefined}
                className="tz-field__option"
                // Pick on mouse down: the blur of the field would close the list before a click lands.
                onMouseDown={(event) => {
                  event.preventDefault();
                  choose(zone);
                }}
              >
                {zone}
              </div>
            ))
          )}
        </div>
      ) : null}
    </div>
  );
}

function weekdayNames(locale: string): string[] {
  // 2024-01-01 is a Monday; the zone is fixed so the name does not depend on the viewer's.
  const format = new Intl.DateTimeFormat(locale, { weekday: 'long', timeZone: 'UTC' });
  return Array.from({ length: 7 }, (_, i) => format.format(new Date(Date.UTC(2024, 0, 1 + i))));
}

function SettingsForm({
  workspaceId,
  team,
  saved,
  now,
  activeCycleEndsAt,
  onClose,
}: {
  workspaceId: string;
  team: { id: string; name: string };
  saved: TeamSettings;
  now: Date;
  activeCycleEndsAt: Date | undefined;
  onClose: () => void;
}) {
  const t = useT();
  const tn = useTn();
  const locale = useLocale();
  const toast = useToast();
  const ids = useId();
  const [draft, setDraft] = useState<TeamSettings>(saved);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const zones = useMemo(() => timezoneChoices(), []);
  const changes = settingsChanges(saved, draft);
  const dirty = Object.keys(changes).length > 0;
  // A team whose cycles stay on keeps its active cycle as it is; the windows after it chain from its end. Turning cycles on
  // (or on again) starts from the next chosen weekday.
  const chained = saved.cyclesEnabled && draft.cyclesEnabled ? activeCycleEndsAt : undefined;
  const windows = previewWindows(draft, now, { activeEndsAt: chained });
  const dayFormat = useMemo(
    () => new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeZone: 'UTC' }),
    [locale],
  );
  const dayLabel = (day: string) => dayFormat.format(new Date(`${day}T00:00:00Z`));
  const set = <K extends keyof TeamSettings>(key: K, value: TeamSettings[K]) =>
    setDraft((current) => ({ ...current, [key]: value }));

  function switchCycles(on: boolean) {
    setDraft((current) => ({
      ...current,
      cyclesEnabled: on,
      // A team that never chose a zone (the server default) starts from the browser's when it turns cycles on.
      timezone:
        on && !saved.cyclesEnabled && current.timezone === 'UTC' && saved.timezone === 'UTC'
          ? browserTimezone()
          : current.timezone,
    }));
  }

  async function submit(event: { preventDefault(): void }) {
    event.preventDefault();
    if (busy || !dirty) return;
    setBusy(true);
    setError(null);
    try {
      const { txid } = await adminApi.updateTeamSettings(workspaceId, team.id, changes);
      await awaitSynced(teamsCollection(workspaceId), txid);
      toast.show({ message: t('settings.teams.settings.saved', { team: team.name }) });
      onClose();
    } catch (failure) {
      setError(adminFailureMessage(locale, failure));
      setBusy(false);
    }
  }

  const weekdays = weekdayNames(locale);
  return (
    <form className="form" onSubmit={submit} noValidate data-testid="team-settings-form">
      <section className="form__group">
        <label className="switch">
          <input
            type="checkbox"
            role="switch"
            aria-checked={draft.cyclesEnabled}
            checked={draft.cyclesEnabled}
            aria-label={t('settings.teams.settings.cycles')}
            onChange={(event) => switchCycles(event.target.checked)}
          />
          <span className="switch__track" aria-hidden="true" />
          <span className="switch__label" aria-hidden="true">
            {t('settings.teams.settings.cycles')}
          </span>
        </label>
        <p className="form__hint">{t('settings.teams.settings.cyclesHint')}</p>
        {closesActiveCycle(saved, draft) ? (
          <p className="settings-note" role="status" data-testid="cycles-off-warning">
            {t('settings.teams.settings.cyclesOffWarning')}
          </p>
        ) : null}
      </section>

      {draft.cyclesEnabled ? (
        <section className="form__group">
          <div className="form__grid">
            <div className="form__row">
              <span className="form__label">{t('settings.teams.settings.weeks')}</span>
              <Select
                label={t('settings.teams.settings.weeks')}
                value={String(draft.cycleWeeks)}
                onValueChange={(value) => set('cycleWeeks', Number(value))}
                options={Array.from({ length: 8 }, (_, i) => ({
                  value: String(i + 1),
                  label: tn('settings.teams.settings.weeks', i + 1),
                }))}
              />
            </div>
            <div className="form__row">
              <span className="form__label">{t('settings.teams.settings.weekday')}</span>
              <Select
                label={t('settings.teams.settings.weekday')}
                value={String(draft.cycleStartWeekday)}
                onValueChange={(value) => set('cycleStartWeekday', Number(value))}
                options={weekdays.map((name, i) => ({ value: String(i + 1), label: name }))}
              />
            </div>
            <div className="form__row">
              <label className="form__label" htmlFor={`${ids}-time`}>
                {t('settings.teams.settings.time')}
              </label>
              <Input
                id={`${ids}-time`}
                type="time"
                value={minuteToTime(draft.cycleStartMinute)}
                onChange={(event) => {
                  const minute = timeToMinute(event.target.value);
                  if (minute !== null) set('cycleStartMinute', minute);
                }}
              />
            </div>
            <div className="form__row">
              <span className="form__label">{t('settings.teams.settings.upcoming')}</span>
              <Select
                label={t('settings.teams.settings.upcoming')}
                value={String(draft.cycleUpcoming)}
                onValueChange={(value) => set('cycleUpcoming', Number(value))}
                options={Array.from({ length: 6 }, (_, i) => ({
                  value: String(i + 1),
                  label: tn('settings.teams.settings.upcoming', i + 1),
                }))}
              />
            </div>
          </div>
          <div className="form__row">
            <span className="form__label">{t('settings.teams.settings.timezone')}</span>
            <TimezoneField
              value={draft.timezone}
              zones={zones}
              onChange={(zone) => set('timezone', zone)}
            />
            <p className="form__hint">{t('settings.teams.settings.timezoneHint')}</p>
          </div>
          <p className="form__hint">{t('settings.teams.settings.startHint')}</p>
          <div className="form__row" data-testid="cycle-preview">
            <span className="form__label">{t('settings.teams.settings.preview')}</span>
            {chained ? (
              <p className="form__hint" data-testid="active-keeps-dates">
                {t('settings.teams.settings.activeKeeps', {
                  date: dayLabel(localDay(chained, draft.timezone)),
                })}
              </p>
            ) : null}
            {windows.length === 0 ? (
              <p className="form__hint">{t('settings.teams.settings.previewEmpty')}</p>
            ) : (
              <ul className="preview-list">
                {windows.map((window) => (
                  <li key={window.from}>
                    <time dateTime={window.from}>{dayLabel(window.from)}</time>
                    {' – '}
                    <time dateTime={window.to}>{dayLabel(window.to)}</time>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </section>
      ) : null}

      <section className="form__group">
        <label className="switch">
          <input
            type="checkbox"
            role="switch"
            aria-checked={draft.triageEnabled}
            checked={draft.triageEnabled}
            aria-label={t('settings.teams.settings.triage')}
            onChange={(event) => set('triageEnabled', event.target.checked)}
          />
          <span className="switch__track" aria-hidden="true" />
          <span className="switch__label" aria-hidden="true">
            {t('settings.teams.settings.triage')}
          </span>
        </label>
        <p className="form__hint">{t('settings.teams.settings.triageHint')}</p>
      </section>

      <section className="form__group">
        <div className="form__row">
          <span className="form__label">{t('settings.teams.settings.estimates')}</span>
          <Select
            label={t('settings.teams.settings.estimates')}
            value={draft.estimateScale}
            onValueChange={(value) => set('estimateScale', value as TeamSettings['estimateScale'])}
            options={ESTIMATE_SCALE_CHOICES.map((scale) => ({
              value: scale,
              label: t(`settings.teams.settings.estimates.${scale}`),
            }))}
          />
          <p className="form__hint">{t('settings.teams.settings.estimatesHint')}</p>
        </div>
      </section>

      {error ? (
        <p className="form__error" role="alert" data-testid="team-settings-error">
          {error}
        </p>
      ) : null}
      <div className="form__actions">
        <Button onClick={onClose}>{t('common.cancel')}</Button>
        <Button
          type="submit"
          variant="primary"
          loading={busy}
          disabled={!dirty}
          data-testid="team-settings-save"
        >
          {t('settings.teams.settings.save')}
        </Button>
      </div>
    </form>
  );
}

function SettingsLoader({
  workspaceId,
  team,
  now,
  activeCycleEndsAt,
  onClose,
}: {
  workspaceId: string;
  team: { id: string; name: string };
  now: Date;
  activeCycleEndsAt: Date | undefined;
  onClose: () => void;
}) {
  const t = useT();
  const locale = useLocale();
  const { state } = useRest(() => adminApi.getTeamSettings(workspaceId, team.id));
  if (state.status === 'error') {
    return (
      <p className="form__error" role="alert">
        {adminFailureMessage(locale, state.error)}
      </p>
    );
  }
  if (state.status === 'loading') {
    return (
      <p className="settings-note" aria-busy="true">
        {t('settings.teams.settings.loading')}
      </p>
    );
  }
  return (
    <SettingsForm
      workspaceId={workspaceId}
      team={team}
      saved={state.data.settings}
      now={now}
      activeCycleEndsAt={activeCycleEndsAt}
      onClose={onClose}
    />
  );
}

/**
 * The planning settings of one team: cycles, triage and the estimate scale. For owners and admins; anybody else gets
 * the no-access note (the server refuses the calls too). A save sends only the keys that changed.
 */
export function TeamSettingsDialog({
  workspace,
  team,
  onClose,
  now,
  activeCycleEndsAt,
}: {
  workspace: SessionWorkspace;
  team: { id: string; key: string; name: string };
  onClose: () => void;
  /** The moment the preview counts from; the current time unless a test fixes it. */
  now?: Date;
  /** The end of the team's active cycle, when it has one: the preview chains the windows after it. */
  activeCycleEndsAt?: Date | undefined;
}) {
  const t = useT();
  const [opened] = useState(() => now ?? new Date());
  const allowed = canManageTeams(actorOf(workspace));
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title={t('settings.teams.settings.title', { team: team.name })}
    >
      {allowed ? (
        <SettingsLoader
          workspaceId={workspace.id}
          team={team}
          now={opened}
          activeCycleEndsAt={activeCycleEndsAt}
          onClose={onClose}
        />
      ) : (
        <NoAccess />
      )}
    </Dialog>
  );
}
