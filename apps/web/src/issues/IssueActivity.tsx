// The history of an issue, newest last, one sentence per row. The text of a description is never in it.
import { useMemo } from 'react';
import { useLocale, useT } from '../design/locale.tsx';
import type { SyncedActivity } from '../sync/collections.ts';
import type { TeamData } from './data.ts';
import {
  describeActivity,
  type ImportedDetails as ImportedDetailsData,
  importedDetails,
} from './model/detail.ts';

export function IssueActivity({
  activity,
  data,
}: {
  activity: SyncedActivity[];
  data: Pick<TeamData, 'statesById' | 'membersById' | 'labelsById'>;
}) {
  const t = useT();
  const locale = useLocale();
  const lines = useMemo(
    () =>
      activity.map((row) => {
        const { key, vars } = describeActivity(
          row,
          {
            member: (id) => data.membersById.get(id)?.name,
            state: (id) => data.statesById.get(id)?.name,
            label: (id) => data.labelsById.get(id)?.name,
            priority: (value) => t(`issue.priority.${value}`),
            none: '–',
            someone: t('issue.activity.someone'),
          },
          (field) => t(`issue.field.${field}`),
        );
        return {
          row,
          text: t(key, vars),
          // What an imported issue remembers of the other tool: text, shown as text.
          imported: row.type === 'issue.imported' ? importedDetails(row.to_value) : null,
        };
      }),
    [activity, data, t],
  );
  if (lines.length === 0) return null;
  return (
    <section className="issue-section-block" aria-label={t('issue.activity')}>
      <h3 className="issue-section-block__title">{t('issue.activity')}</h3>
      <ol className="issue-section-block__list">
        {lines.map(({ row, text, imported }) => (
          <li key={row.id} data-testid="activity-row">
            {text}{' '}
            <span className="issue-section-block__meta">
              <time dateTime={row.created_at}>
                {new Intl.DateTimeFormat(locale, {
                  dateStyle: 'medium',
                  timeStyle: 'short',
                }).format(new Date(row.created_at))}
              </time>
              {row.client ? ` · ${t('issue.activity.client', { client: viaName(row) })}` : ''}
            </span>
            {imported ? <ImportedDetails details={imported} /> : null}
          </li>
        ))}
      </ol>
    </section>
  );
}

/** What follows "via": the connected app's name when the change came through one, else the way in. */
const viaName = (row: SyncedActivity): string =>
  row.client === 'mcp' && row.client_name ? row.client_name : row.client;

/** The author, the earlier identifiers and the states of an imported issue, closed until asked for. Every word is text. */
function ImportedDetails({ details }: { details: ImportedDetailsData }) {
  const t = useT();
  const locale = useLocale();
  const day = (iso: string) =>
    new Intl.DateTimeFormat(locale, { dateStyle: 'medium' }).format(new Date(iso));
  const created =
    details.createdAt && details.author
      ? t('issue.activity.imported.createdOnBy', {
          date: day(details.createdAt),
          author: details.author,
        })
      : details.createdAt
        ? t('issue.activity.imported.createdOn', { date: day(details.createdAt) })
        : details.author
          ? t('issue.activity.imported.createdBy', { author: details.author })
          : null;
  return (
    <details className="issue-imported">
      <summary>{t('issue.activity.imported.details')}</summary>
      {created ? <p className="issue-imported__line">{created}</p> : null}
      {details.previousIdentifiers.length > 0 ? (
        <p className="issue-imported__line">
          {t('issue.activity.imported.previous', { ids: details.previousIdentifiers.join(', ') })}
        </p>
      ) : null}
      {details.states.length > 0 ? (
        <>
          <p className="issue-imported__line">{t('issue.activity.imported.states')}</p>
          <ul className="issue-imported__states">
            {details.states.map((span, index) => (
              // The same state can come twice in a row, so the position is part of the key.
              // biome-ignore lint/suspicious/noArrayIndexKey: a fixed list read once from one row
              <li key={`${index}-${span.name}`}>
                {span.from
                  ? span.to
                    ? t('issue.activity.imported.stateSpan', {
                        state: span.name,
                        from: day(span.from),
                        to: day(span.to),
                      })
                    : t('issue.activity.imported.stateSince', {
                        state: span.name,
                        from: day(span.from),
                      })
                  : span.name}
              </li>
            ))}
          </ul>
        </>
      ) : null}
    </details>
  );
}
