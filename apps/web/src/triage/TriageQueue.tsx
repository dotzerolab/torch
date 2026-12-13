// The rows of one team's triage queue, oldest first, and the keys that work them: j and k move, a accepts, d declines
// (with an optional comment), m marks a duplicate (a picker of the team's issues), Enter opens the issue, ? lists them.
// An action takes the row out at once; if the server refuses it the row comes back with the reason. The rows come from the
// live issues shape of the team, the one the team's issue list reads, so this screen adds no connection of its own.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ApiError } from '../api.ts';
import { Button } from '../design/components/Button.tsx';
import { EmptyState } from '../design/components/EmptyState.tsx';
import { type useLocale, useT } from '../design/locale.tsx';
import { mutationErrorMessage } from '../errors.ts';
import { useIssueRows, useTeamData } from '../issues/data.ts';
import type { IssueRow } from '../issues/model/engine.ts';
import { useShortcut } from '../keys/useShortcut.ts';
import { navigate } from '../navigation.ts';
import type { SyncedTeam } from '../sync/collections.ts';
import { useShape } from '../sync/shapes.ts';
import { TriageBar } from './TriageBar.tsx';
import { DeclineDialog, DuplicateDialog } from './TriageDialogs.tsx';
import { sendTriage, type TriageBody } from './triage-api.ts';
import { refreshTriageCounts } from './useTriageCounts.ts';
import './triage.css';

const byAge = (a: IssueRow, b: IssueRow) =>
  a.issue.created_at < b.issue.created_at
    ? -1
    : a.issue.created_at > b.issue.created_at
      ? 1
      : a.issue.number - b.issue.number;

type Done = 'accept' | 'decline' | 'duplicate';

export function TriageQueue({
  workspaceId,
  team,
  locale,
}: {
  workspaceId: string;
  team: SyncedTeam;
  locale: ReturnType<typeof useLocale>;
}) {
  const t = useT();
  const issues = useShape({ kind: 'issues', workspaceId, teamId: team.id });
  const data = useTeamData(workspaceId, team.id);
  const { rows: all, ready } = useIssueRows(workspaceId, team);

  // The issues an action took out of the queue: hidden at once, and kept hidden until the shape shows them gone.
  const [leaving, setLeaving] = useState<ReadonlySet<string>>(new Set());
  const inFlight = useRef(new Set<string>());
  const inTriage = useMemo(
    () =>
      all.filter(
        (row) =>
          !row.pending &&
          row.issue.archived_at === null &&
          data.statesById.get(row.issue.state_id)?.type === 'triage',
      ),
    [all, data.statesById],
  );
  const queue = useMemo(
    () => inTriage.filter((row) => !leaving.has(row.id)).sort(byAge),
    [inTriage, leaving],
  );
  useEffect(() => {
    const waiting = new Set(inTriage.map((row) => row.id));
    setLeaving((previous) => {
      const kept = [...previous].filter((id) => inFlight.current.has(id) || waiting.has(id));
      return kept.length === previous.size ? previous : new Set(kept);
    });
  }, [inTriage]);

  const [activeId, setActiveId] = useState<string | null>(null);
  const current = queue.find((row) => row.id === activeId) ?? queue[0] ?? null;
  const [error, setError] = useState<string | null>(null);
  const [announcement, setAnnouncement] = useState('');
  const [declining, setDeclining] = useState<IssueRow | null>(null);
  const [duplicating, setDuplicating] = useState<IssueRow | null>(null);
  const elements = useRef(new Map<string, HTMLElement>());
  const focusWanted = useRef<string | null>(null);
  useEffect(() => {
    const wanted = focusWanted.current;
    if (wanted && current?.id === wanted) {
      focusWanted.current = null;
      elements.current.get(wanted)?.focus();
    }
  });

  // The first j or k only puts the keyboard on the current row; after that they step.
  const move = useCallback(
    (step: 1 | -1) => {
      if (!current) return;
      const onRow = [...elements.current.values()].some((element) =>
        element.contains(document.activeElement),
      );
      const target = onRow ? queue[queue.indexOf(current) + step] : current;
      if (!target) return;
      setActiveId(target.id);
      focusWanted.current = target.id;
      elements.current.get(target.id)?.focus();
    },
    [current, queue],
  );

  const messageOf = useCallback(
    (failure: unknown) =>
      failure instanceof ApiError &&
      (failure.code === 'not_in_triage' || failure.code === 'no_target_state')
        ? t(`triage.error.${failure.code}`)
        : mutationErrorMessage(locale, failure),
    [locale, t],
  );

  const act = useCallback(
    async (row: IssueRow, body: TriageBody, done: Done) => {
      setError(null);
      // The keys go on to the row that comes next.
      const next = queue[queue.indexOf(row) + 1] ?? queue[queue.indexOf(row) - 1];
      if (next) {
        setActiveId(next.id);
        focusWanted.current = next.id;
      }
      inFlight.current.add(row.id);
      setLeaving((previous) => new Set(previous).add(row.id));
      try {
        await sendTriage(workspaceId, row.id, body, issues);
        setAnnouncement(t(`triage.done.${done}`, { identifier: row.identifier }));
        refreshTriageCounts();
      } catch (failure) {
        // Back in the queue, with what the server said.
        setLeaving((previous) => {
          const remaining = new Set(previous);
          remaining.delete(row.id);
          return remaining;
        });
        setError(messageOf(failure));
      } finally {
        inFlight.current.delete(row.id);
      }
    },
    [queue, workspaceId, issues, t, messageOf],
  );

  const accept = () => current && void act(current, { action: 'accept' }, 'accept');
  const decline = () => current && setDeclining(current);
  const duplicate = () => current && setDuplicating(current);

  // The keys are the screen's while no dialog is open; a dialog has its own.
  const keys = { enabled: declining === null && duplicating === null };
  useShortcut(
    { id: 'issues.next', keys: 'j', labelKey: 'shortcuts.issues.next', scope: 'issues' },
    () => move(1),
    keys,
  );
  useShortcut(
    { id: 'issues.prev', keys: 'k', labelKey: 'shortcuts.issues.prev', scope: 'issues' },
    () => move(-1),
    keys,
  );
  useShortcut(
    { id: 'triage.accept', keys: 'a', labelKey: 'shortcuts.triage.accept', scope: 'issues' },
    accept,
    keys,
  );
  useShortcut(
    { id: 'triage.decline', keys: 'd', labelKey: 'shortcuts.triage.decline', scope: 'issues' },
    decline,
    keys,
  );
  useShortcut(
    { id: 'triage.duplicate', keys: 'm', labelKey: 'shortcuts.triage.duplicate', scope: 'issues' },
    duplicate,
    keys,
  );

  const dateFormat = useMemo(
    () => new Intl.DateTimeFormat(locale, { dateStyle: 'medium' }),
    [locale],
  );

  if (!ready || !data.statesReady) {
    return (
      <p className="issues__note" aria-busy="true">
        {t('common.loading')}
      </p>
    );
  }
  return (
    <section className="triage" aria-label={t('triage.region', { team: team.name })}>
      <TriageBar
        teamName={team.name}
        count={queue.length}
        currentIdentifier={current?.identifier ?? null}
        announcement={announcement}
        onAccept={accept}
        onDecline={decline}
        onDuplicate={duplicate}
      />
      {error ? (
        <p className="issues__error" role="alert" data-testid="triage-error">
          {error}
        </p>
      ) : null}
      {queue.length === 0 ? (
        <EmptyState title={t('triage.empty.title')} description={t('triage.empty.body')} />
      ) : (
        <ul className="triage__list">
          {queue.map((row) => {
            const isCurrent = row.id === current?.id;
            const reporter =
              data.membersById.get(row.issue.creator_id)?.name ?? t('triage.reporter.unknown');
            return (
              <li
                key={row.id}
                className="triage__row"
                data-testid={`triage-row-${row.id}`}
                aria-current={isCurrent ? 'true' : undefined}
                tabIndex={isCurrent ? 0 : -1}
                ref={(element) => {
                  if (element) elements.current.set(row.id, element);
                  else elements.current.delete(row.id);
                }}
                onFocus={() => setActiveId(row.id)}
                onKeyDown={(event) => {
                  // Enter on the row itself (not on a button inside it) opens the issue.
                  if (
                    event.key === 'Enter' &&
                    event.target === event.currentTarget &&
                    row.identifier
                  ) {
                    navigate(`/issues/${row.identifier}`);
                  }
                }}
              >
                <span className="triage__id">{row.identifier}</span>
                <button
                  type="button"
                  className="triage__open"
                  tabIndex={-1}
                  data-testid={`triage-title-${row.id}`}
                  aria-label={t('triage.open', { identifier: row.identifier })}
                  onClick={() => row.identifier && navigate(`/issues/${row.identifier}`)}
                >
                  {row.issue.title}
                </button>
                <span className="triage__meta" data-testid={`triage-reporter-${row.id}`}>
                  {t('triage.reporter', { name: reporter })}
                </span>
                <time className="triage__date" dateTime={row.issue.created_at}>
                  {dateFormat.format(new Date(row.issue.created_at))}
                </time>
                <span className="triage__row-actions">
                  <Button
                    size="sm"
                    variant="ghost"
                    aria-label={t('triage.action.accept', { identifier: row.identifier })}
                    onClick={() => void act(row, { action: 'accept' }, 'accept')}
                  >
                    {t('triage.accept')}
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    aria-label={t('triage.action.decline', { identifier: row.identifier })}
                    onClick={() => setDeclining(row)}
                  >
                    {t('triage.decline')}
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    aria-label={t('triage.action.duplicate', { identifier: row.identifier })}
                    onClick={() => setDuplicating(row)}
                  >
                    {t('triage.duplicate')}
                  </Button>
                </span>
              </li>
            );
          })}
        </ul>
      )}
      {declining ? (
        <DeclineDialog
          row={declining}
          onDecline={(comment) =>
            void act(
              declining,
              comment ? { action: 'decline', comment } : { action: 'decline' },
              'decline',
            )
          }
          onClose={() => setDeclining(null)}
        />
      ) : null}
      {duplicating ? (
        <DuplicateDialog
          row={duplicating}
          rows={all}
          onChoose={(original) =>
            void act(
              duplicating,
              { action: 'duplicate', duplicateOfIssueId: original.id },
              'duplicate',
            )
          }
          onClose={() => setDuplicating(null)}
        />
      ) : null}
    </section>
  );
}
