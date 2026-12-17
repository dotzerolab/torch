// Settings: Notifications. One row per kind of notification, two switches: in the app and by email. A switch saves as soon
// as it is pressed (optimistic): if the server refuses, it goes back to how it was and the error is shown. The server
// answers every kind with its default for the ones never chosen, so what is shown is what will happen. Every role has it.
import { useCallback, useEffect, useState } from 'react';
import type { SessionWorkspace } from '../auth/useSession.ts';
import { Button } from '../design/components/Button.tsx';
import { useT } from '../design/locale.tsx';
import {
  fetchPreferences,
  type NotificationPreference,
  savePreferences,
} from './notifications-api.ts';

const KNOWN = new Set([
  'handoff_received',
  'handoff_done',
  'handoff_nudged',
  'mention',
  'assigned',
  'subscribed_comment',
  'subscribed_state',
]);

type Channel = 'inApp' | 'email';

export function NotificationsPage({ workspace }: { workspace: SessionWorkspace }) {
  const t = useT();
  const workspaceId = workspace.id;
  const [prefs, setPrefs] = useState<NotificationPreference[] | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [saving, setSaving] = useState<ReadonlySet<string>>(new Set());
  const [saveFailed, setSaveFailed] = useState(false);

  // biome-ignore lint/correctness/useExhaustiveDependencies: `attempt` is the reason to read again
  useEffect(() => {
    let current = true;
    setLoadFailed(false);
    fetchPreferences(workspaceId).then(
      (list) => current && setPrefs(list),
      () => current && setLoadFailed(true),
    );
    return () => {
      current = false;
    };
  }, [workspaceId, attempt]);

  const toggle = useCallback(
    async (kind: string, channel: Channel) => {
      const before = prefs?.find((one) => one.kind === kind);
      if (!before) return;
      const after = { ...before, [channel]: !before[channel] };
      setSaveFailed(false);
      setPrefs((list) => list?.map((one) => (one.kind === kind ? after : one)) ?? list);
      setSaving((set) => new Set(set).add(kind));
      try {
        const saved = await savePreferences(workspaceId, [after]);
        const mine = saved.find((one) => one.kind === kind);
        if (mine) setPrefs((list) => list?.map((one) => (one.kind === kind ? mine : one)) ?? list);
      } catch {
        setPrefs((list) => list?.map((one) => (one.kind === kind ? before : one)) ?? list);
        setSaveFailed(true);
      } finally {
        setSaving((set) => {
          const next = new Set(set);
          next.delete(kind);
          return next;
        });
      }
    },
    [prefs, workspaceId],
  );

  const nameOf = (kind: string) =>
    KNOWN.has(kind) ? t(`settings.notifications.kind.${kind}`) : kind;

  return (
    <section className="settings-notifications" aria-label={t('settings.notifications.title')}>
      <h2>{t('settings.notifications.title')}</h2>
      <p>{t('settings.notifications.intro')}</p>
      {loadFailed ? (
        <p role="alert">
          {t('settings.notifications.loadError')}{' '}
          <Button size="sm" variant="ghost" onClick={() => setAttempt((n) => n + 1)}>
            {t('inbox.retry')}
          </Button>
        </p>
      ) : null}
      {saveFailed ? <p role="alert">{t('settings.notifications.saveError')}</p> : null}
      {prefs === null ? (
        loadFailed ? null : (
          <p aria-busy="true">{t('common.loading')}</p>
        )
      ) : (
        <table className="report__table" aria-label={t('settings.notifications.title')}>
          <thead>
            <tr>
              <th scope="col">{t('settings.notifications.col.kind')}</th>
              <th scope="col">{t('settings.notifications.col.inApp')}</th>
              <th scope="col">{t('settings.notifications.col.email')}</th>
            </tr>
          </thead>
          <tbody>
            {prefs.map((pref) => (
              <tr key={pref.kind}>
                <th scope="row">
                  <span>{nameOf(pref.kind)}</span>
                  {KNOWN.has(pref.kind) ? (
                    <span className="report__note">
                      {' '}
                      {t(`settings.notifications.desc.${pref.kind}`)}
                    </span>
                  ) : null}
                </th>
                {(['inApp', 'email'] as const).map((channel) => (
                  <td key={channel}>
                    <input
                      type="checkbox"
                      checked={pref[channel]}
                      disabled={saving.has(pref.kind)}
                      aria-label={`${nameOf(pref.kind)}: ${t(`settings.notifications.col.${channel}`)}`}
                      onChange={() => void toggle(pref.kind, channel)}
                    />
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}
