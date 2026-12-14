// biome-ignore-all lint/a11y/useSemanticElements: the timeline is a windowed grid of divs: a table would need every row in the page
// biome-ignore-all lint/a11y/useFocusableInteractive: rows and cells take no focus; the grid does, and names the active row
// The roadmap: every project the person sees on one timeline. Rows are windowed (only the ones in view, plus ten above and
// below, are in the page), the name column and the axis stay put while the rest scrolls, and zoom, grouping and filters
// live in the address. Projects come from the same in-memory list as the projects screen; no shape is added.
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useMembers } from '../comments/useMembers.ts';
import { Button } from '../design/components/Button.tsx';
import { EmptyState } from '../design/components/EmptyState.tsx';
import { Input } from '../design/components/Input.tsx';
import { useLocale, useT, useTn } from '../design/locale.tsx';
import { useShortcut } from '../keys/useShortcut.ts';
import { navigate } from '../navigation.ts';
import { fetchInitiatives } from '../planning/initiatives-api.ts';
import { PROJECT_STATUS_LIST } from '../planning/types.ts';
import { useProjects } from '../planning/useProjects.ts';
import { useRemote } from '../planning/useRemote.ts';
import { useShell } from '../shell/ShellContext.ts';
import { isPerson } from '../sync/members.ts';
import {
  layoutRoadmap,
  localDay,
  type RoadmapGroup,
  type RoadmapGroupRow,
  type RoadmapProject,
  type RoadmapScale,
} from './layout.ts';
import { TimelineHeader } from './TimelineHeader.tsx';
import { rowDomId, TimelineRows } from './TimelineRows.tsx';
import {
  axisSpan,
  GROUPS,
  HEAD_H,
  LEFT_W,
  NO_LEAD,
  OVERSCAN,
  PX_PER_DAY,
  ROW_H,
  SCALES,
  useListTick,
  useMilestoneMarkers,
  useRoadmapView,
} from './useRoadmapState.ts';
import './roadmap.css';

/** The height assumed for the window before the page has been measured (and in tests, which have no layout). */
const FALLBACK_VIEWPORT_H = 600;

export function RoadmapScreen() {
  const t = useT();
  const tn = useTn();
  const locale = useLocale();
  const { workspace, teams } = useShell();
  const guest = workspace.role === 'guest';
  const { view: asked, set } = useRoadmapView();
  // Initiatives are not for guests: an address that asks to group by them shows no grouping.
  const view = useMemo(
    () => (guest && asked.group === 'initiative' ? { ...asked, group: 'none' as const } : asked),
    [guest, asked],
  );
  const store = useProjects(workspace.id);
  const { members, byId: memberById } = useMembers(workspace.id);
  // Initiatives are not for guests: they are not asked.
  const initiatives = useRemote(
    () => (guest ? Promise.resolve([]) : fetchInitiatives(workspace.id)),
    `initiatives:${workspace.id}:${guest}`,
  );

  const [today, setToday] = useState(() => new Date());
  useEffect(() => {
    const onFocus = () =>
      setToday((previous) => (localDay(previous) === localDay(new Date()) ? previous : new Date()));
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, []);

  // Every refresh of the list gives a new array: that is the clock the milestone markers are read against.
  const tick = useListTick(store.projects);
  const live = useMemo(() => store.projects.filter((p) => p.archivedAt === null), [store.projects]);
  const span = useMemo(() => axisSpan(live, today), [live, today]);
  const fromDay = localDay(span.from);
  const days = localDay(span.to) - fromDay + 1;
  const perDay = PX_PER_DAY[view.scale];
  const width = Math.round(days * perDay);

  const initiativeList = useMemo(
    () => (initiatives.data ?? []).filter((initiative) => initiative.archivedAt === null),
    [initiatives.data],
  );
  const initiativesOf = useMemo(() => {
    const map = new Map<string, string[]>();
    for (const initiative of initiativeList) {
      for (const projectId of initiative.projectIds) {
        const list = map.get(projectId);
        if (list) list.push(initiative.id);
        else map.set(projectId, [initiative.id]);
      }
    }
    return map;
  }, [initiativeList]);

  const team = teams.find((candidate) => candidate.key === view.team);
  const needle = view.q.trim().toLocaleLowerCase(locale);
  const shown = useMemo(
    () =>
      live.filter((project) => {
        if (view.status && project.status !== view.status) return false;
        if (view.team && (!team || !project.teamIds.includes(team.id))) return false;
        if (
          view.lead === NO_LEAD
            ? project.leadId !== null
            : view.lead && project.leadId !== view.lead
        )
          return false;
        return needle === '' || project.name.toLocaleLowerCase(locale).includes(needle);
      }),
    [live, view.status, view.team, view.lead, team, needle, locale],
  );
  const leads = useMemo(() => {
    const leading = new Set(live.map((project) => project.leadId));
    return members.filter((member) => isPerson(member) && leading.has(member.id));
  }, [members, live]);

  // The order of the groups and the words on their headers.
  const teamById = useMemo(
    () => new Map(teams.map((candidate) => [candidate.id, candidate])),
    [teams],
  );
  const initiativeById = useMemo(
    () => new Map(initiativeList.map((initiative) => [initiative.id, initiative])),
    [initiativeList],
  );
  const order = useMemo(() => {
    switch (view.group) {
      case 'team':
        return [...teams].sort((a, b) => (a.key < b.key ? -1 : 1)).map((candidate) => candidate.id);
      case 'lead':
        return [...members]
          .sort((a, b) => a.name.localeCompare(b.name, locale))
          .map((member) => member.id);
      case 'status':
        return [...PROJECT_STATUS_LIST];
      case 'initiative':
        return [...initiativeList]
          .sort((a, b) => a.name.localeCompare(b.name, locale))
          .map((initiative) => initiative.id);
      default:
        return [];
    }
  }, [view.group, teams, members, initiativeList, locale]);
  const labelOf = useCallback(
    (row: RoadmapGroupRow): string => {
      if (row.key === '') {
        return row.group === 'initiative'
          ? t('roadmap.group.noInitiative')
          : t('roadmap.group.noLead');
      }
      switch (row.group) {
        case 'team':
          return teamById.get(row.key)?.key ?? '';
        case 'lead':
          return memberById.get(row.key)?.name ?? '';
        case 'status':
          return t(`projects.status.${row.key as (typeof PROJECT_STATUS_LIST)[number]}`);
        case 'initiative':
          return initiativeById.get(row.key)?.name ?? '';
      }
    },
    [t, teamById, memberById, initiativeById],
  );

  const base = useMemo<RoadmapProject[]>(
    () =>
      shown.map((project) => ({
        id: project.id,
        name: project.name,
        status: project.status,
        health: project.health,
        startDate: project.startDate,
        targetDate: project.targetDate,
        leadId: project.leadId,
        teamIds: project.teamIds,
        initiativeIds: initiativesOf.get(project.id) ?? [],
        milestones: [],
      })),
    [shown, initiativesOf],
  );
  const layoutOptions = useMemo(
    () => ({
      scale: view.scale,
      from: span.from,
      to: span.to,
      group: view.group,
      today,
      width,
      order,
    }),
    [view.scale, view.group, span, today, width, order],
  );
  // The row order does not depend on milestones, so the rows in view are known before any milestone is read.
  const skeleton = useMemo(() => layoutRoadmap(base, layoutOptions), [base, layoutOptions]);

  const [range, setRange] = useState({ first: 0, last: OVERSCAN + 20 });
  const scroller = useRef<HTMLDivElement>(null);
  const measure = useCallback(() => {
    const el = scroller.current;
    if (!el) return;
    const height = el.clientHeight || FALLBACK_VIEWPORT_H;
    const first = Math.max(0, Math.floor(el.scrollTop / ROW_H) - OVERSCAN);
    const last = Math.ceil((el.scrollTop + height - HEAD_H) / ROW_H) + OVERSCAN;
    setRange((previous) =>
      previous.first === first && previous.last === last ? previous : { first, last },
    );
  }, []);
  // biome-ignore lint/correctness/useExhaustiveDependencies: the rows' count changes what the window holds
  useLayoutEffect(measure, [measure, skeleton.rows.length]);
  useEffect(() => {
    const el = scroller.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [measure]);

  // Milestones: for the project rows in view and the margin around them.
  const wanted = useMemo(() => {
    const ids: { id: string; tick: number }[] = [];
    const seen = new Set<string>();
    for (let i = range.first; i <= Math.min(range.last, skeleton.rows.length - 1); i++) {
      const row = skeleton.rows[i];
      if (row?.kind !== 'project' || seen.has(row.project.id)) continue;
      seen.add(row.project.id);
      ids.push({ id: row.project.id, tick });
    }
    return ids;
  }, [range, skeleton.rows, tick]);
  const milestones = useMilestoneMarkers(workspace.id, wanted);
  const layout = useMemo(
    () =>
      milestones.size === 0
        ? skeleton
        : layoutRoadmap(
            base.map((project) => ({ ...project, milestones: milestones.get(project.id) ?? [] })),
            layoutOptions,
          ),
    [skeleton, milestones, base, layoutOptions],
  );
  const rows = layout.rows;

  // The active row, by id so a filter or a regroup keeps it when it is still there.
  const [activeId, setActiveId] = useState<string | null>(null);
  const projectIndexes = useMemo(
    () => rows.flatMap((row, index) => (row.kind === 'project' ? [index] : [])),
    [rows],
  );
  const activeIndex = activeId === null ? -1 : rows.findIndex((row) => row.id === activeId);
  const activeRendered = activeIndex >= range.first && activeIndex <= range.last;

  const ensureVisible = (index: number) => {
    const el = scroller.current;
    if (!el || el.clientHeight === 0) return;
    const top = index * ROW_H;
    const room = el.clientHeight - HEAD_H;
    if (top < el.scrollTop) el.scrollTop = top;
    else if (top + ROW_H > el.scrollTop + room) el.scrollTop = top + ROW_H - room;
  };
  const move = (delta: number | 'first' | 'last') => {
    if (projectIndexes.length === 0) return;
    const at = projectIndexes.indexOf(activeIndex);
    let next: number;
    if (delta === 'first') next = 0;
    else if (delta === 'last') next = projectIndexes.length - 1;
    else if (at === -1) next = delta > 0 ? 0 : projectIndexes.length - 1;
    else next = Math.min(projectIndexes.length - 1, Math.max(0, at + delta));
    const index = projectIndexes[next];
    const row = index === undefined ? undefined : rows[index];
    if (index === undefined || !row) return;
    setActiveId(row.id);
    ensureVisible(index);
    // Enter then opens the row, and a screen reader follows the active descendant.
    scroller.current?.focus({ preventScroll: true });
  };
  const openActive = () => {
    const row = activeIndex === -1 ? undefined : rows[activeIndex];
    if (row?.kind === 'project') navigate(`/projects/${row.project.id}`);
  };

  // Horizontal position: today a third of the way in at first, and the middle day stays put when the zoom changes.
  const keepDay = useRef<number | null>(null);
  const placed = useRef(false);
  const scrollToToday = useCallback(
    (smooth: boolean) => {
      const el = scroller.current;
      if (!el || layout.today === null) return;
      const left = Math.max(0, layout.today - (el.clientWidth - LEFT_W) / 3);
      if (smooth && typeof el.scrollTo === 'function') el.scrollTo({ left, behavior: 'smooth' });
      else el.scrollLeft = left;
    },
    [layout.today],
  );
  // biome-ignore lint/correctness/useExhaustiveDependencies: placed again only when the axis changes
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el || width === 0) return;
    if (keepDay.current !== null) {
      el.scrollLeft = Math.max(
        0,
        (keepDay.current - fromDay) * perDay - (el.clientWidth - LEFT_W) / 2,
      );
      keepDay.current = null;
      placed.current = true;
    } else if (!placed.current) {
      scrollToToday(false);
      placed.current = true;
    }
  }, [perDay, fromDay, width]);

  const setScale = (next: RoadmapScale) => {
    const el = scroller.current;
    if (el) keepDay.current = fromDay + (el.scrollLeft + (el.clientWidth - LEFT_W) / 2) / perDay;
    set({ scale: next });
  };
  const zoom = (step: number) => {
    const at = SCALES.indexOf(view.scale) + step;
    const next = SCALES[at];
    if (next) setScale(next);
  };
  const groups: RoadmapGroup[] = GROUPS.filter((value) => value !== 'initiative' || !guest);
  const cycleGroup = () => {
    const at = groups.indexOf(view.group);
    set({ group: groups[(at + 1) % groups.length] ?? 'none' });
  };
  const filterInput = useRef<HTMLInputElement>(null);

  useShortcut(
    { id: 'roadmap.next', keys: 'j', labelKey: 'roadmap.shortcut.move', scope: 'roadmap' },
    () => move(1),
  );
  useShortcut(
    { id: 'roadmap.prev', keys: 'k', labelKey: 'roadmap.shortcut.move', scope: 'roadmap' },
    () => move(-1),
  );
  useShortcut(
    { id: 'roadmap.zoomIn', keys: '+', labelKey: 'roadmap.zoomIn', scope: 'roadmap' },
    () => zoom(-1),
  );
  useShortcut(
    { id: 'roadmap.zoomOut', keys: '-', labelKey: 'roadmap.zoomOut', scope: 'roadmap' },
    () => zoom(1),
  );
  useShortcut(
    { id: 'roadmap.today', keys: 't', labelKey: 'roadmap.shortcut.today', scope: 'roadmap' },
    () => scrollToToday(true),
  );
  // A plain `g` would swallow the `g p` and `g r` go-to sequences, so the grouping cycles on a capital G.
  useShortcut(
    { id: 'roadmap.group', keys: 'shift+g', labelKey: 'roadmap.shortcut.group', scope: 'roadmap' },
    cycleGroup,
  );
  useShortcut(
    { id: 'roadmap.filter', keys: '/', labelKey: 'roadmap.shortcut.filter', scope: 'roadmap' },
    () => filterInput.current?.focus(),
  );

  const filtered = Boolean(view.status || view.team || view.lead || view.q);

  return (
    <section className="roadmap" aria-labelledby="roadmap-title">
      <header className="roadmap__top">
        <h1 id="roadmap-title" className="roadmap__title">
          {t('roadmap.title')}
        </h1>
        <p className="roadmap__count">{tn('projects.count', shown.length)}</p>
        <Button size="sm" onClick={() => scrollToToday(true)}>
          {t('roadmap.today')}
        </Button>
        <div role="group" aria-label={t('roadmap.scale.label')} className="roadmap__scales">
          {SCALES.map((scale) => (
            <Button
              key={scale}
              size="sm"
              variant={view.scale === scale ? 'primary' : 'secondary'}
              aria-pressed={view.scale === scale}
              onClick={() => setScale(scale)}
            >
              {t(`roadmap.scale.${scale}`)}
            </Button>
          ))}
        </div>
      </header>

      <fieldset className="roadmap__filters">
        <legend className="visually-hidden">{t('roadmap.controls')}</legend>
        <select
          className="field"
          aria-label={t('roadmap.group.label')}
          value={view.group}
          onChange={(event) => set({ group: event.target.value as RoadmapGroup })}
        >
          {groups.map((value) => (
            <option key={value} value={value}>
              {t(`roadmap.group.${value}`)}
            </option>
          ))}
        </select>
        <select
          className="field"
          aria-label={t('projects.filter.status')}
          value={view.status}
          onChange={(event) => set({ status: event.target.value as typeof view.status })}
        >
          <option value="">{t('projects.filter.statusAny')}</option>
          {PROJECT_STATUS_LIST.map((value) => (
            <option key={value} value={value}>
              {t(`projects.status.${value}`)}
            </option>
          ))}
        </select>
        <select
          className="field"
          aria-label={t('projects.filter.team')}
          value={view.team}
          onChange={(event) => set({ team: event.target.value })}
        >
          <option value="">{t('projects.filter.teamAny')}</option>
          {teams.map((candidate) => (
            <option key={candidate.id} value={candidate.key}>
              {candidate.key}
            </option>
          ))}
        </select>
        <select
          className="field"
          aria-label={t('projects.filter.lead')}
          value={view.lead}
          onChange={(event) => set({ lead: event.target.value })}
        >
          <option value="">{t('projects.filter.leadAny')}</option>
          <option value={NO_LEAD}>{t('projects.filter.leadNone')}</option>
          {leads.map((member) => (
            <option key={member.id} value={member.id}>
              {member.name}
            </option>
          ))}
        </select>
        <Input
          ref={filterInput}
          type="search"
          aria-label={t('projects.filter.text')}
          placeholder={t('projects.filter.text')}
          value={view.q}
          onChange={(event) => set({ q: event.target.value })}
        />
        {filtered ? (
          <Button
            variant="ghost"
            size="sm"
            onClick={() => set({ status: '', team: '', lead: '', q: '' })}
          >
            {t('projects.filter.clear')}
          </Button>
        ) : null}
      </fieldset>

      {store.failed ? (
        <p className="roadmap__note" role="status">
          {t('projects.loadError')}
        </p>
      ) : null}

      {!store.ready ? (
        <p className="roadmap__note" aria-busy="true">
          {t('common.loading')}
        </p>
      ) : shown.length === 0 ? (
        filtered ? (
          <EmptyState title={t('projects.emptyFiltered')} />
        ) : (
          <EmptyState
            title={t('projects.empty.title')}
            description={guest ? t('projects.empty.guest') : t('projects.empty.description')}
          />
        )
      ) : (
        <div
          ref={scroller}
          role="grid"
          tabIndex={0}
          aria-label={t('roadmap.region')}
          aria-rowcount={rows.length + 1}
          aria-colcount={2}
          data-scale={view.scale}
          data-group={view.group}
          data-row-count={rows.length}
          data-window-first={range.first}
          aria-activedescendant={activeRendered && activeId ? rowDomId(activeId) : undefined}
          className="roadmap__scroller"
          onScroll={measure}
          onKeyDown={(event) => {
            if (event.target !== event.currentTarget) return;
            if (event.key === 'ArrowDown') move(1);
            else if (event.key === 'ArrowUp') move(-1);
            else if (event.key === 'Home') move('first');
            else if (event.key === 'End') move('last');
            else if (event.key === 'Enter') openActive();
            else return;
            event.preventDefault();
          }}
        >
          <div
            className="roadmap__canvas"
            style={
              {
                width: LEFT_W + layout.width,
                height: HEAD_H + rows.length * ROW_H,
                '--left-w': `${LEFT_W}px`,
              } as React.CSSProperties
            }
          >
            <div
              className="roadmap__lines"
              aria-hidden="true"
              style={{ top: HEAD_H, left: LEFT_W, width: layout.width }}
            >
              {layout.ticks.map((tick) => (
                <span
                  key={tick.date.getTime()}
                  className="roadmap__line"
                  data-major={tick.major ? 'true' : undefined}
                  style={{ left: tick.x }}
                />
              ))}
            </div>
            <TimelineHeader ticks={layout.ticks} scale={view.scale} width={layout.width} />
            <div
              role="rowgroup"
              className="roadmap__body"
              style={{ height: rows.length * ROW_H, width: LEFT_W + layout.width }}
            >
              <TimelineRows
                rows={rows}
                first={range.first}
                last={range.last}
                activeId={activeId}
                labelOf={labelOf}
                width={layout.width}
              />
            </div>
            {layout.today === null ? null : (
              <div
                className="roadmap__lines roadmap__lines--top"
                aria-hidden="true"
                style={{ top: HEAD_H, left: LEFT_W, width: layout.width }}
              >
                <span
                  className="roadmap__today"
                  data-testid="roadmap-today"
                  style={{ left: layout.today }}
                />
              </div>
            )}
          </div>
        </div>
      )}
    </section>
  );
}
