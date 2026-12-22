/**
 * shift-based-leave-credit.ts
 *
 * Issue #429 (D-06 through D-09, D-13) — SHIFT_BASED leave-Soll reduction "by contract,
 * roster decides which days". Replaces the SHIFT_BASED `approvedLeave` credit loop's
 * per-row `calcLeaveAbsenceMinutesTz()` call in `close-employee-month.ts` with a
 * per-ISO-week-and-per-date credit derived from Abwesenheiten's `leaveDaysPerWeek()`
 * (Issue #429, D-01/D-02, `contexts/absence`).
 *
 * PURITY CONTRACT: pure — no DB, no network, no `Date.now()`, no side effects. Matches
 * `close-employee-month.ts`'s own purity contract.
 *
 * D-05 — the caller (`close-employee-month.ts`) passes NO statutory-holiday set into the
 * week count of the CONTRACT-basis (vacation) credit: the contract-week distribution of
 * `leaveDaysPerWeek()` prices vacation at the contract average day (#429), whatever holidays the
 * week has. Issue #1187 superseded D-05 for the holidays themselves: a holiday at the work
 * location on a usual day (or with a planned shift) now takes the LOST working time off the Soll
 * (§ 2 Abs. 1 EFZG). The contract Soll (`calcExpectedMinutesTz`) is still not holiday-reduced; the
 * relief is computed by `shiftBasedLeaveRelief()` and subtracted from it, and the holiday claims its
 * date first so vacation and sickness do not relieve that day a second time. Which days are usual is
 * decided by the "übliche Arbeitstage" Angabe, and only without one by the roster: see
 * {@link shiftBasedLostDayMinutes}.
 *
 * Issue #448 (D-03): the caller DOES pass `bsDatesInMonth` into that same third argument —
 * a Berufsschultag is not a statutory holiday and is computed identically from the `absences`
 * input in both the live and close paths, so the D-05 divergence concern above does not apply
 * to it. Excluding it there makes a Mo-Fr leave row spanning a BS day credit the same 4 days,
 * with the same per-date share, as two leave rows split around it (the D-03 equivalence rule).
 *
 * `calcLeaveAbsenceMinutesTz()` itself is unchanged and is NOT called from here — it
 * stays the SHIFT_BASED absence loop's (and every non-SHIFT branch's) credit function.
 */

import { calcExpectedMinutesTz, dateStrInTz } from "./timezone";

/** Issues #1187 / #1189 - how many preceding weeks of the same weekday make up the usual shift. */
export const USUAL_NETTO_LOOKBACK_WEEKS = 13;

const DAY_MS = 24 * 60 * 60 * 1000;

/** The calendar day `days` days after `dayStr` ("YYYY-MM-DD"), pure UTC string-day arithmetic. */
function shiftDayStr(dayStr: string, days: number): string {
  return new Date(Date.parse(dayStr + "T00:00:00Z") + days * DAY_MS).toISOString().slice(0, 10);
}

/**
 * Issues #1187 / #1189 - THE window of the reference weeks of an input window that starts on
 * `firstDayStr`: the {@link USUAL_NETTO_LOOKBACK_WEEKS} weeks before it, `fromStr`..`toStr`
 * inclusive. `from` / `to` are the same days as UTC midnight, the calendar-day bounds of the
 * `@db.Date` column `Shift.date` (Issue #493).
 */
export function usualNettoReferenceRange(firstDayStr: string): {
  fromStr: string;
  toStr: string;
  from: Date;
  to: Date;
} {
  const fromStr = shiftDayStr(firstDayStr, -USUAL_NETTO_LOOKBACK_WEEKS * 7);
  const toStr = shiftDayStr(firstDayStr, -1);
  return {
    fromStr,
    toStr,
    from: new Date(fromStr + "T00:00:00Z"),
    to: new Date(toStr + "T00:00:00Z"),
  };
}

/**
 * Issues #1187 / #1189 - the working time a SHIFT_BASED person loses on `dateStr` through a holiday
 * (§ 2 Abs. 1 EFZG) or an unplanned sick day (§ 4 Abs. 1 EFZG, Ausfallprinzip). The ONE place of
 * the ranking:
 *   1. the planned shift netto of that date;
 *   2. with a recorded "übliche Arbeitstage" Angabe (`usualWorkDays` non-empty) the Angabe ALONE
 *      decides which weekdays are usual: 0 on any other weekday, whatever the roster did before;
 *   3. else the mean planned netto of the same weekday on `dateStr - 7k` days, k = 1..13, over the
 *      dates that have a shift (unrounded - the caller rounds);
 *   4. else, only WITHOUT an Angabe, 0 when the reference weeks hold any planned shift (any
 *      weekday): a weekday the roster never used there is not a usual day, so no working time is
 *      lost (§ 2 Abs. 1 EFZG, Lohnausfallprinzip). The reference weeks are the weeks BEFORE the ISO
 *      week of `dateStr`, within the same 91 days: the day's own week is shaped by the holiday or
 *      the sickness and proves nothing;
 *   5. else the contract average day (a usual day of the Angabe without a reference shift, or no
 *      roster evidence at all - then, without an Angabe, whether the date is a usual day is the
 *      caller's question: the #1136 contract-week distribution).
 */
export function shiftBasedLostDayMinutes(input: {
  dateStr: string;
  /** The Angabe (`usualWorkDaysFrom()`), 0=Sun..6=Sat; empty = none recorded. */
  usualWorkDays: readonly number[];
  plannedNettoByDate: ReadonlyMap<string, number>;
  referenceNettoByDate: ReadonlyMap<string, number>;
  contractAverageDayMinutes: number;
}): number {
  const {
    dateStr,
    usualWorkDays,
    plannedNettoByDate,
    referenceNettoByDate,
    contractAverageDayMinutes,
  } = input;
  const planned = plannedNettoByDate.get(dateStr);
  if (planned !== undefined) return planned;

  const dow = new Date(dateStr + "T00:00:00Z").getUTCDay();
  const angabe = usualWorkDays.length > 0;
  if (angabe && !usualWorkDays.includes(dow)) return 0;

  let sum = 0;
  let weeks = 0;
  let rosterInWindow = false;
  const daysSinceMonday = (dow + 6) % 7;
  for (let back = 1; back <= USUAL_NETTO_LOOKBACK_WEEKS * 7; back++) {
    const netto = referenceNettoByDate.get(shiftDayStr(dateStr, -back)) ?? 0;
    if (netto <= 0) continue;
    if (back > daysSinceMonday) rosterInWindow = true; // a week before the day's own
    if (back % 7 !== 0) continue; // another weekday: evidence of a roster, not of this day
    sum += netto;
    weeks++;
  }
  if (weeks > 0) return sum / weeks;
  return !angabe && rosterInWindow ? 0 : contractAverageDayMinutes;
}

/**
 * Structural shape of one `LeaveWeek` (`contexts/absence`, `leaveDaysPerWeek()`), declared
 * locally on purpose: this module must NOT import `contexts/absence/index.ts` (not even
 * type-only), or it joins the cross-context import cycle `measure-context-boundary-imports
 * --cycles` gates in CI. The caller (`close-employee-month.ts`) computes the weeks.
 */
export type LeaveWeekShares = { weekMonday: string; dayShares: ReadonlyMap<string, number> };

/**
 * Per-calendar-date SHIFT_BASED leave-Soll-reduction (minutes) for a set of approved-leave
 * rows, restricted to `[effectiveStart, monthEnd]` (Issue #429, D-06..D-09).
 *
 * `weeks` is `leaveDaysPerWeek()` computed over the rows' FULL, UNCLIPPED `startDate`/`endDate`
 * (D-07) — clipping to the effective range happens INSIDE this function (via the returned
 * map's keys), not on the input, so a leave week straddling a month boundary contributes its correct
 * proportional share to each month's call without ever being double-counted.
 *
 * Per ISO week (Mon..Sun): the week's leave-day count (`leaveDaysPerWeek`, D-01/D-02,
 * empty holiday set per D-05) times `daily = weeklyHours × 60 ÷ contractWorkDaysPerWeek`
 * (D-04) - or, when `dayMinutes` is given, the value `dayMinutes(date)` of each date (the lost time
 * of #1189) - is distributed over the week's `dayShares`, restricted to the week's intersection
 * with `[effectiveStart, monthEnd]` (the "week-part"). The week-part's total is capped at
 * that part's OWN contract Soll (`calcExpectedMinutesTz`, D-08) — scaling every date's
 * share within the part by `min(1, cap / uncapped)` — so a week-part can never go negative
 * and a request fragmented across a month boundary can never double-charge either side.
 *
 * Returns an empty map when `weeklyHours <= 0` or `contractWorkDaysPerWeek <= 0` (mirrors
 * `avgWorkMinutesCore`'s own `weeklyHours <= 0` guard, timezone.ts).
 *
 * No rounding here — the caller rounds once, per leave ROW (D-09's "per-row Math.round as
 * before"), by summing this map's values for the dates that row is first to claim.
 */
export function shiftBasedLeaveCreditByDate(
  weeks: ReadonlyArray<LeaveWeekShares>,
  contractWorkDaysPerWeek: number,
  schedule: Record<string, unknown>,
  effectiveStart: Date,
  monthEnd: Date,
  tz: string,
  dayMinutes?: (dateStr: string) => number,
): Map<string, number> {
  const result = new Map<string, number>();

  const weeklyHours = Number(schedule.weeklyHours ?? 0);
  if (weeklyHours <= 0 || contractWorkDaysPerWeek <= 0) return result;
  const daily = (weeklyHours * 60) / contractWorkDaysPerWeek;

  if (weeks.length === 0) return result;

  const effectiveStartStr = dateStrInTz(effectiveStart, tz);
  const monthEndStr = dateStrInTz(monthEnd, tz);

  for (const week of weeks) {
    // week.weekMonday is a UTC "YYYY-MM-DD" string (leaveDaysPerWeek, D-01). Reconstruct
    // the week's Sunday the same way effectiveStart/exitDate are TZ-normalized elsewhere
    // in this context (dateStrInTz(d, tz) → "YYYY-MM-DDT00:00:00Z") — see this plan's
    // string-format note: byte-identical for every @db.Date value under a positive-offset
    // tenant timezone (Europe/Berlin, the only one configured today).
    const weekMonday = new Date(week.weekMonday + "T00:00:00Z");
    const weekSunday = new Date(weekMonday.getTime() + 6 * 24 * 60 * 60 * 1000);
    const weekSundayStr = dateStrInTz(weekSunday, tz);

    // Week-part = ISO week (Mon..Sun) ∩ [effectiveStart, monthEnd] (D-07/D-08), via
    // date-string comparison (lexicographic "YYYY-MM-DD" order == chronological order).
    const partStartStr = week.weekMonday > effectiveStartStr ? week.weekMonday : effectiveStartStr;
    const partEndStr = weekSundayStr < monthEndStr ? weekSundayStr : monthEndStr;
    if (partStartStr > partEndStr) continue; // no overlap with [effectiveStart, monthEnd]

    let uncapped = 0;
    const inPart: Array<[string, number]> = [];
    for (const [dateStr, share] of week.dayShares) {
      if (dateStr < partStartStr || dateStr > partEndStr) continue;
      const minutes = share * (dayMinutes ? dayMinutes(dateStr) : daily);
      inPart.push([dateStr, minutes]);
      uncapped += minutes;
    }
    if (inPart.length === 0) continue;

    // D-08: cap the week-part's total at that part's OWN contract Soll.
    const partStart = new Date(partStartStr + "T00:00:00Z");
    const partEnd = new Date(partEndStr + "T00:00:00Z");
    const cap = calcExpectedMinutesTz(schedule, partStart, partEnd, tz);
    const scale = uncapped > cap ? (uncapped > 0 ? cap / uncapped : 0) : 1;

    for (const [dateStr, minutes] of inPart) {
      result.set(dateStr, (result.get(dateStr) ?? 0) + minutes * scale);
    }
  }

  return result;
}

/**
 * Issue #1136 (D-05) - caps a credit map (the no-shift fallback of a ROSTER-basis leave row,
 * `close-employee-month.ts`) so that a week never relieves more than that week's contract Soll,
 * also when the week mixes sick days with vacation rows or planned-shift relief.
 *
 * Per ISO week-part (Mon..Sun intersected with `[effectiveStart, monthEnd]`, derived with the same
 * date-string comparison as {@link shiftBasedLeaveCreditByDate}) the cap is the part's OWN
 * contract Soll (`calcExpectedMinutesTz`); the room is `max(0, cap - sum of relievedByDate in the
 * part)`, and every credit date of the part is scaled by `min(1, room / sum of the part's credit)`.
 * `relievedByDate` is what the OTHER relief of those dates already takes (CONTRACT-basis credit,
 * planned-shift netto) - the credit map's own dates must not be in it.
 *
 * Pure like the rest of this module; no rounding (the caller rounds once per leave row); no import
 * of `contexts/absence`.
 */
export function capToWeekContractRoom(
  credit: ReadonlyMap<string, number>,
  relievedByDate: ReadonlyMap<string, number>,
  schedule: Record<string, unknown>,
  effectiveStart: Date,
  monthEnd: Date,
  tz: string,
): Map<string, number> {
  const result = new Map<string, number>();
  if (credit.size === 0) return result;

  const effectiveStartStr = dateStrInTz(effectiveStart, tz);
  const monthEndStr = dateStrInTz(monthEnd, tz);

  const mondayOf = (dateStr: string): string => {
    const d = new Date(dateStr + "T00:00:00Z");
    const back = (d.getUTCDay() + 6) % 7; // Monday = 0
    return new Date(d.getTime() - back * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  };

  const creditByWeek = new Map<string, Array<[string, number]>>();
  for (const [dateStr, minutes] of credit) {
    if (dateStr < effectiveStartStr || dateStr > monthEndStr) continue;
    const monday = mondayOf(dateStr);
    const list = creditByWeek.get(monday) ?? [];
    list.push([dateStr, minutes]);
    creditByWeek.set(monday, list);
  }

  for (const [monday, dates] of creditByWeek) {
    const sunday = dateStrInTz(
      new Date(new Date(monday + "T00:00:00Z").getTime() + 6 * 24 * 60 * 60 * 1000),
      tz,
    );
    const partStartStr = monday > effectiveStartStr ? monday : effectiveStartStr;
    const partEndStr = sunday < monthEndStr ? sunday : monthEndStr;
    if (partStartStr > partEndStr) continue;

    let relieved = 0;
    for (const [dateStr, minutes] of relievedByDate) {
      if (dateStr >= partStartStr && dateStr <= partEndStr) relieved += minutes;
    }
    let uncapped = 0;
    for (const [, minutes] of dates) uncapped += minutes;

    const cap = calcExpectedMinutesTz(
      schedule,
      new Date(partStartStr + "T00:00:00Z"),
      new Date(partEndStr + "T00:00:00Z"),
      tz,
    );
    const room = Math.max(0, cap - relieved);
    const scale = uncapped > room ? (uncapped > 0 ? room / uncapped : 0) : 1;
    for (const [dateStr, minutes] of dates) result.set(dateStr, minutes * scale);
  }
  return result;
}
