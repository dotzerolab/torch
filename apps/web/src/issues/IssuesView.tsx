// One list of issues with its toolbar: the filter, the display options, the count, and what to say when nothing shows.
// The rows and the reference data come from the screen (a team, My Issues); the view state is the address and the device.
import type { IssueUpdateInput } from '@torch/shared/mutations/issue';
import { ORDERS, type ViewDisplay } from '@torch/shared/views';
import { type ReactNode, useEffect, useMemo, useRef } from 'react';
import { Button } from '../design/components/Button.tsx';
import { useT } from '../design/locale.tsx';
import { BulkBar, type BulkHandlers } from './BulkBar.tsx';
import { DisplayMenu, planningGroups, planningProperties, TEAM_GROUPS } from './DisplayMenu.tsx';
import { estimatesOff, type TeamData } from './data.ts';
import { FilterBar } from './FilterBar.tsx';
import { IssueBoard } from './IssueBoard.tsx';
import { IssueList } from './IssueList.tsx';
import type { DropPatch } from './model/drop.ts';
import { buildSections, type IssueRow, type Section } from './model/engine.ts';
import { SelectionProvider } from './SelectionContext.tsx';
import type { ViewState } from './useViewState.ts';

/** A board has a column per state, assignee or priority; any other grouping of the list shows as columns by state. */
const BOARD_GROUPS = ['state', 'assignee', 'priority'] as const;
const onBoard = (group: ViewDisplay['group']) =>
  (BOARD_GROUPS as readonly string[]).includes(group);

export function IssuesView({
  rows,
  data,
  meId,
  today,
  teamKey,
  teamName,
  names,
  view,
  groups,
  error,
  emptyText,
  initialRect,
  revealId,
  aside,
  peekOpen,
  renderHeaderAction,
  header,
  toolbarExtra,
  onBulkUpdate,
  onBulkArchive,
  onDropIssue,
  onOpen,
  onPeek,
  onClosePeek,
  onRename,
  onUpdate,
}: {
  rows: IssueRow[];
  data: TeamData;
  meId: string;
  today: string;
  teamKey: string;
  /** Names the region for assistive technology. */
  teamName: string;
  /** Names of members and teams, to order and title the groups; members' names by default. */
  names?: ReadonlyMap<string, string>;
  view: ViewState;
  groups?: readonly ViewDisplay['group'][];
  error: string | null;
  /** What a view with no issue at all says; the team text by default. */
  emptyText?: string;
  initialRect?: { width: number; height: number };
  revealId?: string;
  /** A side panel drawn beside the list (the issue preview). */
  aside?: ReactNode;
  peekOpen?: boolean;
  /** The "+" of a section or column (an issue added to that group). */
  renderHeaderAction?: (section: Section) => ReactNode;
  /** What comes above the toolbar (the line of a saved view). */
  header?: ReactNode;
  /** What the toolbar holds after the display options ("Save view"). */
  toolbarExtra?: ReactNode;
  /** One change to every selected issue: both reject with the server's refusal. Without them there is no bulk bar. */
  onBulkUpdate?: BulkHandlers['onUpdate'];
  onBulkArchive?: BulkHandlers['onArchive'];
  /** An issue was moved by dragging: the patch of the one write (group field and order). Without it nothing can be dragged. */
  onDropIssue?: (row: IssueRow, patch: DropPatch) => void;
  onOpen: (row: IssueRow) => void;
  onPeek?: (row: IssueRow) => void;
  onClosePeek?: () => void;
  onRename: (row: IssueRow, title: string) => void;
  onUpdate: (row: IssueRow, patch: IssueUpdateInput) => void;
}) {
  const t = useT();
  const { filter, display: chosen } = view;
  const board = chosen.layout === 'board';
  const hasCycles = data.cycles !== undefined;
  const hasProjects = data.projects !== undefined;
  const noEstimates = estimatesOff(data);
  // A link or a saved view may ask for what this team does not have (cycles) or what is not known yet (projects): it falls
  // back to the state grouping and leaves the property out, instead of drawing a column nobody can read.
  const display = useMemo<ViewDisplay>(() => {
    const offered =
      (chosen.group === 'project' && !hasProjects) || (chosen.group === 'cycle' && !hasCycles);
    const properties = chosen.properties.filter(
      (property) =>
        (property !== 'project' || hasProjects) &&
        (property !== 'cycle' || hasCycles) &&
        (property !== 'estimate' || !noEstimates),
    );
    // Ordering by estimate means nothing once estimates are off: the manual order stands in.
    const order = chosen.order === 'estimate' && noEstimates ? ('manual' as const) : chosen.order;
    const base =
      offered || properties.length !== chosen.properties.length || order !== chosen.order
        ? { ...chosen, group: offered ? ('state' as const) : chosen.group, properties, order }
        : chosen;
    return board && !onBoard(base.group) ? { ...base, group: 'state' } : base;
  }, [board, chosen, hasCycles, hasProjects, noEstimates]);
  const menuGroups = useMemo(() => {
    const offered = planningGroups(groups ?? TEAM_GROUPS, hasCycles, hasProjects);
    return board ? offered.filter(onBoard) : offered;
  }, [board, groups, hasCycles, hasProjects]);
  const menuProperties = useMemo(
    () => planningProperties(hasCycles, !noEstimates, hasProjects),
    [hasCycles, noEstimates, hasProjects],
  );
  const menuOrders = useMemo(
    () => ORDERS.filter((order) => order !== 'estimate' || !noEstimates),
    [noEstimates],
  );
  const groupNames = useMemo(
    () => names ?? new Map([...data.membersById].map(([id, member]) => [id, member.name])),
    [names, data.membersById],
  );
  const sections = useMemo(
    () =>
      buildSections(rows, filter, display, {
        meId,
        today,
        states: data.statesById,
        names: groupNames,
        cycles: data.cyclesById,
      }),
    [rows, filter, display, meId, today, data.statesById, groupNames, data.cyclesById],
  );
  const shown = useMemo(
    () => sections.reduce((sum, section) => sum + section.rows.length, 0),
    [sections],
  );
  const total = useMemo(
    () => rows.filter((row) => display.showArchived || row.issue.archived_at === null).length,
    [rows, display.showArchived],
  );
  const filtering = Object.keys(filter).length > 0;
  const bulk = Boolean(onBulkUpdate && onBulkArchive);

  // The list and the board each keep where they were scrolled while the other is shown.
  const host = useRef<HTMLDivElement>(null);
  const scrolled = useRef<Record<string, { top: number; left: number }>>({});
  const layout = display.layout;
  const empty = shown === 0;
  // biome-ignore lint/correctness/useExhaustiveDependencies: `empty` re-attaches when the scrolling element appears
  useEffect(() => {
    const element = host.current?.querySelector<HTMLElement>(
      layout === 'board' ? '.board' : '.issue-list',
    );
    if (!element) return;
    const saved = scrolled.current[layout];
    if (saved) {
      element.scrollTop = saved.top;
      element.scrollLeft = saved.left;
    }
    const remember = () => {
      scrolled.current[layout] = { top: element.scrollTop, left: element.scrollLeft };
    };
    element.addEventListener('scroll', remember, { passive: true });
    return () => element.removeEventListener('scroll', remember);
  }, [layout, empty]);

  return (
    <SelectionProvider>
      <section className="issues" aria-label={teamName}>
        {header}
        <div className="issues__toolbar">
          <FilterBar filter={filter} onChange={view.setFilter} data={data} meId={meId} />
          <DisplayMenu
            display={chosen}
            onChange={view.setDisplay}
            groups={menuGroups}
            properties={menuProperties}
            orders={menuOrders}
          />
          {toolbarExtra}
        </div>
        {filtering ? (
          <p className="issues__count" data-testid="issue-total">
            {t('issues.total', { shown: String(shown), total: String(total) })}
          </p>
        ) : null}
        {error && (
          <p className="issues__error" role="alert" data-testid="mutation-error">
            {error}
          </p>
        )}
        <div className="issues__stage">
          {shown === 0 ? (
            <div className="issues__note">
              {filtering ? (
                <>
                  <p>{t('issues.noMatch')}</p>
                  <Button size="sm" onClick={() => view.setFilter({})}>
                    {t('filter.clear')}
                  </Button>
                </>
              ) : (
                <p>{emptyText ?? t('workspace.noIssues')}</p>
              )}
            </div>
          ) : (
            <div ref={host} className="issues__body">
              {board ? (
                <IssueBoard
                  sections={sections}
                  display={display}
                  data={data}
                  meId={meId}
                  today={today}
                  teamKey={teamKey}
                  names={groupNames}
                  initialRect={initialRect}
                  revealId={revealId}
                  onOpen={onOpen}
                  onPeek={onPeek}
                  peekOpen={peekOpen}
                  renderHeaderAction={renderHeaderAction}
                  bulk={bulk}
                  onDropIssue={onDropIssue}
                  onClosePeek={onClosePeek}
                  onRename={onRename}
                  onUpdate={onUpdate}
                />
              ) : (
                <IssueList
                  sections={sections}
                  display={display}
                  data={data}
                  meId={meId}
                  today={today}
                  teamKey={teamKey}
                  names={groupNames}
                  initialRect={initialRect}
                  revealId={revealId}
                  onOpen={onOpen}
                  onPeek={onPeek}
                  peekOpen={peekOpen}
                  renderHeaderAction={renderHeaderAction}
                  bulk={bulk}
                  onDropIssue={onDropIssue}
                  onClosePeek={onClosePeek}
                  onRename={onRename}
                  onUpdate={onUpdate}
                />
              )}
            </div>
          )}
          {aside}
        </div>
        {onBulkUpdate && onBulkArchive ? (
          <BulkBar
            rows={rows}
            data={data}
            meId={meId}
            today={today}
            onUpdate={onBulkUpdate}
            onArchive={onBulkArchive}
          />
        ) : null}
      </section>
    </SelectionProvider>
  );
}
