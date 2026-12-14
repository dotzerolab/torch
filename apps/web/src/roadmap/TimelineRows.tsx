// biome-ignore-all lint/a11y/useSemanticElements: the timeline is a windowed grid of divs: a table would need every row in the page
// biome-ignore-all lint/a11y/useFocusableInteractive: rows and cells take no focus; the grid does, and names the active row
import { memo } from 'react';
import { useT, useTn } from '../design/locale.tsx';
import { AppLink } from '../planning/AppLink.tsx';
import { Bar, MilestoneMark, UnscheduledDot } from './Bar.tsx';
import type { RoadmapGroupRow, RoadmapProjectRow, RoadmapRow } from './layout.ts';
import { LEFT_W, ROW_H } from './useRoadmapState.ts';

/** The id a row has in the page, so the grid can name the active one. */
export const rowDomId = (id: string) => `roadmap-row-${id}`;

const GroupRowView = memo(function GroupRowView({
  row,
  index,
  label,
  width,
}: {
  row: RoadmapGroupRow;
  index: number;
  label: string;
  width: number;
}) {
  const tn = useTn();
  return (
    <div
      role="row"
      id={rowDomId(row.id)}
      aria-rowindex={index + 2}
      className="roadmap-group"
      style={{ top: index * ROW_H, height: ROW_H, width: LEFT_W + width }}
    >
      <div role="rowheader" className="roadmap-group__name" style={{ width: LEFT_W }}>
        <span className="roadmap-group__label">{label}</span>
        <span className="roadmap-group__count">{tn('projects.count', row.count)}</span>
      </div>
      <div role="gridcell" className="roadmap-group__fill" style={{ width }} />
    </div>
  );
});

const ProjectRowView = memo(function ProjectRowView({
  row,
  index,
  active,
  width,
}: {
  row: RoadmapProjectRow;
  index: number;
  active: boolean;
  width: number;
}) {
  const t = useT();
  const { project } = row;
  return (
    <div
      role="row"
      id={rowDomId(row.id)}
      aria-rowindex={index + 2}
      className="roadmap-row"
      data-active={active ? 'true' : undefined}
      data-project={project.id}
      style={{ top: index * ROW_H, height: ROW_H, width: LEFT_W + width }}
    >
      <div role="rowheader" className="roadmap-row__name" style={{ width: LEFT_W }}>
        <AppLink
          href={`/projects/${project.id}`}
          className="roadmap-row__link"
          testId={`roadmap-name-${project.id}`}
        >
          {project.name}
        </AppLink>
      </div>
      <div role="gridcell" className="roadmap-row__track" style={{ width }}>
        {row.bar ? <Bar row={row} /> : null}
        {row.unscheduled ? <UnscheduledDot row={row} /> : null}
        {row.offscreen ? (
          <span
            className="roadmap-row__off"
            data-side={row.offscreen}
            title={t(
              row.offscreen === 'before' ? 'roadmap.offscreen.before' : 'roadmap.offscreen.after',
            )}
            aria-hidden="true"
          >
            {row.offscreen === 'before' ? '←' : '→'}
          </span>
        ) : null}
        {row.milestones.map((marker) => (
          <MilestoneMark key={marker.id} marker={marker} />
        ))}
      </div>
    </div>
  );
});

/** Only the rows from `first` to `last` are drawn: the body is as tall as the whole list, the rows sit where they belong. */
export const TimelineRows = memo(function TimelineRows({
  rows,
  first,
  last,
  activeId,
  labelOf,
  width,
}: {
  rows: readonly RoadmapRow[];
  first: number;
  last: number;
  activeId: string | null;
  labelOf: (row: RoadmapGroupRow) => string;
  width: number;
}) {
  const shown: React.ReactNode[] = [];
  for (let index = Math.max(0, first); index <= Math.min(rows.length - 1, last); index++) {
    const row = rows[index];
    if (!row) continue;
    shown.push(
      row.kind === 'group' ? (
        <GroupRowView key={row.id} row={row} index={index} label={labelOf(row)} width={width} />
      ) : (
        <ProjectRowView
          key={row.id}
          row={row}
          index={index}
          active={row.id === activeId}
          width={width}
        />
      ),
    );
  }
  return <>{shown}</>;
});
