# Cycles: how they are scheduled and rolled over

A cycle is a window of time a team plans its work in. Cycles are automatic: nobody creates one, a scheduler does. This page
explains the rules in plain words; the calls are in [the cycles API](api/cycles.md).

## The calendar

- A team turns cycles on in its settings and picks a **length** (1 to 8 weeks), a **start weekday**, a **start minute of
  the day** and a **time zone**, and how many **upcoming** cycles to keep ahead (1 to 6).
- **Cycles are contiguous.** The next cycle starts at the instant the one before ends. The weekday and the minute decide
  only the first cycle after cycles are switched on (the first such moment from then on); every later cycle follows from
  the one before it.
- **A cycle is a whole number of wall-clock weeks in the team's zone.** A week that crosses a daylight saving change lasts
  167 or 169 hours, never "168 hours". A cycle that starts on Monday at 00:00 in Rome ends the next Monday at 00:00 in Rome.
- **A wall time that does not happen (a clock moved forward) moves forward by the gap; one that happens twice (a clock
  moved back) takes the first occurrence.** The wall time the chain keeps stays the configured one, so a start moved by a
  gap does not drift the boundaries after it.
- A cycle **stores its two instants and the zone it was planned in**, so history never moves when a setting changes.
- The scheduler keeps the **upcoming** number of cycles that have not started after the running one. It never deletes a
  cycle: lowering the number only stops new ones from being made.

## What changes when settings change

Only cycles that have **not started** are rebuilt. They are moved in place (same number, same id, same issues) so that each
starts where the one before it ends, counting from the end of the running cycle, in the new zone and with the new length. The
running cycle and the completed ones keep their instants. If the team has no running cycle yet, the first one moves to the
new weekday and minute.

A change in the rules of a zone (a government moves a daylight saving date) works the same way: the next scheduler run sees
that the upcoming windows no longer match the rules and moves them; the running and completed cycles are not touched.

## The scheduler

Every process that serves the API runs the scheduler once a minute (and once at startup). For each team that has something
to do it runs one transaction that, in this order:

1. **closes** every cycle whose end has passed, oldest first, and moves what was not finished (below);
2. **starts** the cycle whose window contains now;
3. **creates** the cycles that are missing ahead, and moves the windows of the ones that have not started if the settings no
   longer match;
4. **records the days** for the charts (below).

Running it again at the same instant changes nothing; two processes running it at once do the work once (the second skips
the team); after an outage it closes each missed cycle in order and starts the current one. Writes of other people are never
lost: an issue assigned to a cycle at the moment it closes is either moved on with the others or refused with
`cycle_closed`, and no issue is left in a closed cycle.

## What rolls over

When a cycle closes, every issue in it that is **backlog, unstarted, started or in triage and not archived** moves to the
cycle that runs now (when there is none yet, to the first upcoming one) in one step, however many cycles were missed. The move
is written to the issue's history and events as a change made by the system. Nobody is notified by it.

- A **completed** or **canceled** issue stays in the cycle where it ended, and counts there. An issue that was done when the
  cycle closed stays in that cycle if it is reopened later.
- An **archived** issue stays where it was and is out of the scope of the cycle.
- Each close writes one `cycle.completed` event (counts only: completed, rolled over, scope) and each start one
  `cycle.started` event. Neither is part of the integrator feed.

### The edges

- **An outage longer than every planned cycle.** If the scheduler did not run for longer than the cycles that existed, the
  weeks nobody planned get no row: the chain continues from the last end to the window that holds now, with no overlap. The
  gap is in the history only.
- **A team that turns cycles off.** The running cycle and the upcoming ones that already exist close when their ends pass,
  each with a `cycle.completed` event, nothing new is started or created, and the unfinished issues lose the cycle (they are
  in none). Turning cycles on again later starts afresh from the configured weekday.
- **A cycle that was never started** (an outage swallowed it, or cycles were turned off before it began) closes with its
  event, has no days recorded, and gets no `cycle.started`.
- **Completing early** (see the API): the running cycle ends now, the next one starts now and keeps its own end.

## Days for the charts

Every local day of a cycle (in the zone it was planned in) gets one row once the day has ended: the scope and the completed
work, in issues and in points, at the end of it. A 23-hour and a 25-hour day get one row each. Scope leaves out archived and
canceled issues. The last days of a cycle are recorded as it closes, **before** its unfinished issues move on. A day nobody
was there to record (an outage) takes the values of the next run; they are never made up. Recorded rows never change, so the
series of a finished cycle is stable.

## Limits

- A rollover is one transaction, and a transaction may last 8 seconds (the pool's bound). 1,000 unfinished issues move in
  about half a second; a cycle with some 15,000 would not finish in time, and the team would be retried every minute and fail
  each time until some of them were moved or finished by hand.
- A team that loses a deadlock or a serialization race to a person editing an issue is run again up to three times in the
  same run, then left for the next minute.

## Running it

- No setting turns the scheduler on or off: it runs wherever the server runs, and does nothing for a team that has cycles
  off and none open. The logs hold counts only (`cycles: 3 teams, started 1, closed 1, created 1, rolled over 12, days 14`),
  never a team name or an issue title.
- **Stopping it loses nothing.** Without the scheduler no cycle starts or closes and no day is recorded; when it runs
  again it catches up in order (the days take the values of that run). The server of an earlier version ignores the
  cycles; their rows stay.
