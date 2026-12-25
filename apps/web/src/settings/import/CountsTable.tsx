import { IMPORT_KINDS, type ImportReport } from '@torch/shared/import-access';
import { useT } from '../../design/locale.tsx';

/** What the other tool holds, per kind of object: how much is found, new, changed, the same, or left out. */
export function CountsTable({
  counts,
  caption,
}: {
  counts: ImportReport['counts'];
  caption: string;
}) {
  const t = useT();
  const rows = IMPORT_KINDS.filter((kind) => counts[kind] && counts[kind].found > 0);
  if (rows.length === 0) return null;
  return (
    <div className="table-wrap">
      <table className="table import-counts" aria-label={caption}>
        <thead>
          <tr>
            <th scope="col">{t('import.counts.object')}</th>
            <th scope="col" className="import-num">
              {t('import.counts.found')}
            </th>
            <th scope="col" className="import-num">
              {t('import.counts.create')}
            </th>
            <th scope="col" className="import-num">
              {t('import.counts.update')}
            </th>
            <th scope="col" className="import-num">
              {t('import.counts.same')}
            </th>
            <th scope="col" className="import-num">
              {t('import.counts.skipped')}
            </th>
          </tr>
        </thead>
        <tbody>
          {rows.map((kind) => {
            const row = counts[kind];
            return (
              <tr key={kind}>
                <th scope="row">{t(`import.kind.${kind}`)}</th>
                <td className="import-num">{row.found}</td>
                <td className="import-num">{row.create}</td>
                {/* A field changed on both sides is a change too: its own count is in the table of conflicts. */}
                <td className="import-num">{row.update + row.conflict}</td>
                <td className="import-num">{row.same}</td>
                <td className="import-num">{row.skipped}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
