/**
 * close-employee-month.ts
 *
 * Pure per-employee-per-month saldo core for the Monatsabschluss pipeline.
 *
 * PURITY CONTRACT:
 *   Pure function — no DB, no network, no side effects.
 *   Caller owns $transaction + app.audit(). All inputs are pre-fetched by the
 *   caller. Purity contract matches calcShiftBasedSaldo (shift-based-saldo.ts).
 *
 * SHIFT_BASED bsExpectedMinutes note (single shared path):
 *   This function includes bsExpectedMinutes for SHIFT_BASED. ALL saldo paths now route
 *   through it: manual close (P1, overtime.ts), cron close (P2, auto-close-month.ts),
 *   retroactive recalc (P3, recalculate-snapshots.ts), AND the live path
 *   (computeOvertimeBalanceHours / updateOvertimeAccount, time-entries.ts) since the
 *   Phase 76.39 consolidation. There is NO live-vs-closed bsExpectedMinutes divergence —
 *   an earlier "live-path gap" note here was stale and has been removed (v1.8.27).
 *
 * SHIFT_BASED BS single-count (v1.8.27 fix):
 *   A BS day is counted toward the contract Soll EXACTLY ONCE. contractSoll
 *   (calcExpectedMinutesTz → avgWorkMinutesCore) has no BS awareness and counts a BS day
 *   that lands on a normal workday as a contracted workday. The SHIFT_BASED sbAbsenceCredit
 *   loop therefore subtracts that day's Ø-Method average credit (like every other absence
 *   type) BEFORE bsExpectedMinutes re-adds the precise BBiG §15 slot credit. Before this
 *   fix the loop skipped VOCATIONAL_SCHOOL/PATTERN, double-counting each BS day's Soll
 *   (inflated Monats-Soll/Ist; prod-confirmed 247:00 on a 38h/week contract).
 *
 * Überstundenausgleich (issue #220, model B):
 *   Until this fix the function did not distinguish absence KINDS at all — `approvedLeave`
 *   carried no type discriminator, so an approved OVERTIME_COMP request reduced the Soll
 *   exactly like Urlaub. The unworked day's minus therefore vanished and the stored balance
 *   ROSE by the day's hours while the `OvertimeTransaction` journal row said it fell. Measured
 *   over the real endpoints on an 8h-Monday fixture: approval moved the stored balance by +8 h
 *   (journal: −8 h), cancellation by −8 h (journal: +8 h) — a 16 h error per compensated day
 *   against the booking intent.
 *   The fix keeps the Soll reduction (the Ausgleichstag IS paid and must not also produce a
 *   gap) and adds the withdrawal as a separate summand on the balance, taken from the very
 *   same per-row credit value that granted the credit (`calcLeaveAbsenceMinutesTz()` for the
 *   non-SHIFT branch; `shiftBasedLeaveCreditByDate()` for the SHIFT_BASED approvedLeave loop
 *   since Issue #429). Credit and withdrawal are therefore the same number by construction,
 *   for half days, holidays inside the range and D-15 overlap dedup alike.
 *
 * exitDate convention (D-03):
 *   exitDate is INCLUSIVE — last working day, per vocational-school-generator.ts:320
 *   precedent. effectiveEnd = min(exitDate, monthLastDay).
 *   Caller must skip employees whose exitDate < monthFirstDay (they left before
 *   the month started); the core clamps defensively but returns empty results in
 *   that edge case.
 *   Issue #447 (D-01): the exit clip now bounds Soll, holiday deduction, leave and
 *   absence reduction too, via `sollRangeEnd` — not only entries, shifts and gaps as
 *   before. `sollRangeEnd` equals the caller's `monthEnd` unless the exit day precedes
 *   it, so every no-exit input (and the live SHIFT_BASED roster proration) is unchanged.
 *
 * BS-doubling (pure inline computation):
 *   VOCATIONAL_SCHOOL absence dates are counted per ISO week from the provided
 *   absences array (no DB access). The same block-week cap logic from
 *   vocational-school-saldo.ts is reproduced inline: if ≥5 BS days in the same
 *   ISO week → distribute blockWeekly / N; otherwise use dailyDefault per day.
 *   tenantConfig.vocationalSchoolMinutesPerDay / vocationalSchoolBlockMinutesPerWeek
 *   configure the per-tenant caps (defaults: 480 / 2400 matching the DB @default values).
 *
 * References: RESEARCH.md §5.2, §2 (divergence table), §7 (helpers), §8 (patterns).
 */

import type { FastifyInstance } from "fastify";
import { findMissingWorkdays, type WorkdayGap } from "./find-missing-workdays";
import { calcShiftBasedSaldo } from "./shift-based-saldo";
import { isNoContractSchedule, NO_CONTRACT_SCHEDULE } from "./month-contract"; // Issue #780
import { isTrackOnlySchedule } from "./track-only-schedule"; // Issue #494 — the one track-only rule
import {
  getEffectiveSchedule,
  breakAmountFor, // Issue #1056 — the one break-amount rule (recording, Dienstplan, roster Soll)
  type BreakEmployeeShape,
  type BreakTenantConfigShape,
  getValidWorkedEntriesInRange, // Phase 100B Plan 08 — T1; THE SALDO INPUT (computeWeekProgress)
  getWorkedEntriesInRange, // Phase 71b (issue #71) — T2, feeds the holiday resolver (computeWeekProgress)
  entryDurations, // Phase 79 (Issue #79), D-03/D-05 — presence/working-time kernel
} from "../time-tracking";
import {
  holidaysAtWorkLocation, // Phase 71b (issue #71) — central resolver (computeWeekProgress)
  companyDayRulesOf, // Issue #1191
  companyDaysForSoll, // Issue #1191 — the one precedence merge of holidays and company days
  type CompanyDayRules,
} from "../platform";
import { getShiftsInRange } from "../scheduling"; // Phase 100B Plan 05 — S1 (computeWeekProgress)
import {
  remainingHalfMinutes, // Issue #1191 - the rest of a day on a half company date
  calcExpectedMinutesTz,
  calcLeaveAbsenceMinutesTz,
  calcMonthlyHoursHolidayMinutesTz, // Issue #433 (D-03/D-06)
  getDayHoursFromSchedule,
  getDayOfWeekInTz,
  dateStrInTz,
  iterateDaysInTz,
  calcMonthlyHoursDayMinutesTz, // Issue #473 — MONTHLY_HOURS BS credit
  getTenantTimezone, // computeWeekProgress
  monthRangeUtc, // computeWeekProgress
  weekRangeUtc, // computeWeekProgress
} from "./timezone";
import {
  buildSlotOverrideHierarchy,
  resolveBsTagSlot,
  contractWorkDaysPerWeekFrom, // Issue #429 (D-03/D-11) — the ONE fallback-chain implementation
  leaveDaysPerWeek, // Issue #429 (D-01/D-02) — the shared per-week leave-day count
  usualWorkDaysFrom, // Issue #436 (D-03) — the saldo side's one reader of the Angabe
  type WeekContext,
  getActiveLeaveOverlapping, // Issue #446 (D-02) — effective leave (computeWeekProgress)
  getAbsencesOverlapping, // Phase 100B Plan 12 — A4 (computeWeekProgress)
  loadBsSlotOverrides, // Phase 76.31 (D-06) — BS slot overrides (computeWeekProgress)
  isMinorAtDate, // Issue #1056 — the age decision of the § 11 JArbSchG roster break
} from "../absence"; // Phase 101B (Issue #101, wave 7)
import {
  computeDailySollMinutes,
  normalizeUnterrichtsMinutenByDow,
} from "./vocational-school-saldo";
import {
  capToWeekContractRoom, // Issue #1136 (D-05)
  shiftBasedLeaveCreditByDate, // Issue #429 (D-06)
  shiftBasedLostDayMinutes, // Issues #1187 / #1189 - the one lost-time ranking
  usualNettoReferenceRange, // Issues #1187 / #1189 - the one reference window
} from "./shift-based-leave-credit";
import type { ScheduleType } from "@clokr/db";

// ── Public types ──────────────────────────────────────────────────────────────

export type CloseMonthInput = {
  employeeId: string;
  // Month to close
  monthStart: Date; // from monthRangeUtc — UTC timestamp
  monthEnd: Date; // from monthRangeUtc — UTC timestamp
  monthFirstDay: Date; // from monthDayBounds — @db.Date floor
  monthLastDay: Date; // from monthDayBounds — @db.Date ceil
  tz: string;
  carryOverIn: number; // minutes — previous snapshot carryOver (0 if first month)

  // Pre-fetched employee/schedule data
  schedule: Record<string, unknown>;
  hireDate: Date;
  exitDate: Date | null; // CLOSE-04: null = still employed
  isTimeTrackingExempt: boolean; // must be false (caller verifies)
  breakOver6hOverride: number | null;
  breakOver9hOverride: number | null;
  /**
   * Issue #1056 — the employee's birth date. Read ONLY by the SHIFT_BASED roster netto, which nets
   * each planned shift with the break `rosterShiftBreakMinutes` decides per shift date (§ 11 JArbSchG
   * under 18). Optional in the type only so the pure-core unit fixtures (including the golden files)
   * stay as they are; an absent value reads as "no birth date" — the adult break, the fail-open rule
   * of `isMinorAtDate`. EVERY production call site passes it explicitly (a forgotten caller would
   * silently net a minor's roster with the adult break) — pinned by
   * `roster-minor-break-gate-1056.test.ts`. Never part of a result.
   */
  birthDate?: Date | null;

  // Pre-fetched collections (PERF: caller batches these)
  entries: Array<{
    // WORK entries, deletedAt=null, endTime!=null, isInvalid=false
    date: Date;
    startTime: Date;
    endTime: Date;
    breakMinutes: bigint | number;
  }>;
  shifts: Array<{
    // SHIFT_BASED: deletedAt=null
    date: Date;
    startTime: string;
    endTime: string;
  }>;
  /**
   * Issues #1187 / #1189 - planned, non-deleted shifts of every salon in
   * `usualNettoReferenceRange(monthFirstDay)`: the reference weeks a SHIFT_BASED holiday or unplanned
   * sick day is priced with. Entries dated on or after `monthFirstDay` are ignored (`shifts` covers
   * those). Absent reads as "no reference weeks", i.e. the contract average day. Optional in the type
   * only so the pure-core unit fixtures stay as they are.
   */
  referenceShifts?: Array<{ date: Date; startTime: string; endTime: string }>;
  approvedLeave: Array<{
    startDate: Date;
    endDate: Date;
    halfDay: boolean;
    /**
     * Issue #220 — `true` exactly for `LeaveType.code === "OVERTIME_COMP"` rows
     * (Überstundenausgleich). NOT optional on purpose: a missing value here silently
     * degrades to "ordinary leave", which is the bug this field exists to close, so the
     * compiler must name every call site instead. Build the whole array through
     * {@link toCloseMonthApprovedLeave} rather than deriving the flag inline.
     *
     * Semantics: an OVERTIME_COMP day stays Soll-free like any other approved absence
     * (the day IS paid) AND additionally withdraws exactly that credited amount from the
     * account — see the `overtimeCompensationMinutes` accumulation below.
     */
    isOvertimeCompensation: boolean;
    /**
     * Issue #429 audit (PR #437) — how a SHIFT_BASED row relieves the Soll. NOT optional, for
     * the same reason as `isOvertimeCompensation`: build it through
     * {@link toCloseMonthApprovedLeave} / {@link leaveCreditBasisForCode}, never inline.
     *   - `"CONTRACT"`: the type replaces a contractual workday — contract-week formula
     *     (`leaveDaysPerWeek` × weeklyHours ÷ contract days), roster-independent.
     *   - `"ROSTER"`: the type only pays hours that were actually planned (Lohnausfallprinzip,
     *     § 4 EFZG / § 616 BGB) — the day's rostered shift netto minutes. Issue #1136: on a day
     *     WITHOUT a planned shift on a usual workday of the Angabe the lost time of that day
     *     (`shiftBasedLostDayMinutes`, Issue #1189; 0 for a weekday the roster of the weeks before
     *     never used), else 0.
     * Read only by the SHIFT_BASED branch; every other schedule type ignores it.
     */
    creditBasis: LeaveCreditBasis;
  }>;
  absences: Array<{
    startDate: Date;
    endDate: Date;
    type: string;
    source: string;
    halfDay?: boolean;
    // Phase 76.38 (D-11): per-day Unterrichtszeit for duration-based BS slot
    // classification. NULL/undefined → Pattern fallback (below) or ordinal fallback.
    unterrichtsMinutes?: number | null;
  }>;
  holidayDateStrings: Set<string>; // YYYY-MM-DD in tenant TZ

  /**
   * Issue #1191 - the tenant company rules for 24./31.12., as stored (never a pre-computed date
   * set): the core merges them over its own window through `companyDaysForSoll()`. A
   * `FULL_DAY_OFF` day then behaves like a holiday for every schedule type, a `HALF_DAY` day takes
   * half. Optional in the type only so the pure-core unit fixtures stay as they are; every
   * production call passes it. Absent or null = no company day.
   */
  companyDayRules?: CompanyDayRules | null;

  /**
   * Issue #599 — approved corrections of a CLOSED month, booked as an account movement on their
   * `date` (the tenant-local approval day, `MonthCorrectionRequest.bookingDate`). Optional in the
   * type only so the pure-core unit fixtures stay as they are; EVERY production call site passes it
   * explicitly (a forgotten caller would silently drop a booked correction) — pinned by
   * `month-correction-saldo-callers-599.test.ts`. Absent reads as `[]`. Rows outside
   * `[effectiveStart, effectiveEnd]` are ignored here, so a caller may pass a wider set; callers
   * that only read Soll/Ist (week progress, the MONTHLY_HOURS month Soll) pass `[]`. Read only
   * through {@link toCloseMonthAccountCorrections} / `getBookedMonthCorrections`.
   */
  accountCorrections?: ReadonlyArray<{ date: Date; minutes: number }>;

  // Tenant config
  tenantConfig: {
    defaultBreakOver6h: number;
    defaultBreakOver9h: number;
    // Issue #429 (D-11): tenant fallback for the SHIFT_BASED contractWorkDaysPerWeek chain
    // (contractWorkDaysPerWeekFrom) when the schedule itself has neither
    // contractWorkDaysPerWeek nor a non-empty workDays. Absent → chain falls back to 5.
    // Also the MONTHLY_HOURS workday tier (Issue #433, D-05: workDays → defaultWorkDays →
    // Mo–Fr).
    defaultWorkDays?: number[] | null;
    vocationalSchoolMinutesPerDay?: number | null;
    vocationalSchoolBlockMinutesPerWeek?: number | null;
    // Phase 76.31 — BVaDiG-2024 slot-aware BS crediting (D-06 tenant layer).
    bsSlotFirstLongDayMinutes?: number | null;
    bsSlotSecondLongDayMinutes?: number | null;
    bsSlotShortDayMinutes?: number | null;
    bsSlotBlockWeekMinutes?: number | null;
  } | null;

  // Phase 76.31 — Employee/Pattern bsSlot* override rows (D-06 layers 1+2). Optional:
  // callers thread them in (plan 06 caller wiring). When null → the fallback resolves
  // to the individual daily Soll via the TenantConfig/legacy/daily-Soll layers.
  employeeSlots?: {
    bsSlotFirstLongDayMinutes: number | null;
    bsSlotSecondLongDayMinutes: number | null;
    bsSlotShortDayMinutes: number | null;
    bsSlotBlockWeekMinutes: number | null;
  } | null;
  patternSlots?: {
    bsSlotFirstLongDayMinutes: number | null;
    bsSlotSecondLongDayMinutes: number | null;
    bsSlotShortDayMinutes: number | null;
    bsSlotBlockWeekMinutes: number | null;
  } | null;

  // Phase 76.38 (D-11): active BS pattern's per-DOW Unterrichtszeit map (raw JSON,
  // {"1":300,"4":180}, DOW keys 0=Mo..6=So). Fallback for a BS date whose Absence has
  // no unterrichtsMinutes. Absent/null → ordinal fallback (backward compat).
  patternUnterrichtsMinutenByDow?: unknown;

  // Phase 76.39 (D-07): roster proration for the LIVE current-partial-month path ONLY.
  // Absent → full-month close behaviour (byte-identical parity with the P1/P2/P3/P5
  // close/cron/recalc callers that never pass it). Present only when updateOvertimeAccount
  // computes the open (not-yet-closed) partial month: the effective contract Soll used for
  // the §615 overtime clause is scaled by roster progress (rosterToDate ÷ rosterPeriodFull).
  // Read ONLY by the SHIFT_BASED branch — non-SHIFT never calls calcShiftBasedSaldo.
  // At month end rosterToDateMinutes == rosterPeriodMinutes → factor 1 → identical to close.
  rosterProration?: {
    rosterToDateMinutes: number; // R_toDate    = Σ active shift netto for shift-days ≤ effectiveEnd
    rosterPeriodMinutes: number; // R_periodFull = Σ active shift netto for the WHOLE open month
  };
};

// Re-export so amount-site callers/tests have a single import surface.
export { computeDailySollMinutes };

/** The diagnostic {@link CloseMonthResult.shiftLostTime} (Issues #1187 / #1189). */
export type ShiftLostTime = {
  holidays: Array<{ date: string; minutes: number }>;
  holidayReliefMinutes: number;
  sollReliefDeltaMinutes: number;
  balanceDeltaMinutes: number;
};

/** A fresh empty diagnostic (never a shared object: a result belongs to its caller). */
const noShiftLostTime = (): ShiftLostTime => ({
  holidays: [],
  holidayReliefMinutes: 0,
  sollReliefDeltaMinutes: 0,
  balanceDeltaMinutes: 0,
});

export type CloseMonthResult = {
  // SaldoSnapshot field values (caller writes to DB)
  workedMinutes: number;
  /**
   * Phase 125 (issue #125, D-01) — distinct calendar days (tenant TZ) inside
   * [effectiveStart, effectiveEnd] whose credited worked minutes are > 0.
   *
   * Produced by the SAME traversal as `workedMinutes` (step 5) plus the SAME BS loop
   * (step 6) that feeds it, so the pair can never disagree the way issue #125 reported
   * ("Ist 62:06 h" printed beside "1 Arbeitstage bisher"). Invariant, asserted in
   * close-employee-month.test.ts: workedMinutes > 0 <=> workedDays > 0.
   */
  workedDays: number;
  expectedMinutes: number; // C_net for SHIFT_BASED; netExpected otherwise
  balanceMinutes: number; // D-01 two-clause for SHIFT_BASED; flat diff otherwise
  carryOverOut: number; // carryOverIn + balanceMinutes (before track-only zeroing)
  effectiveCarryOverOut: number; // 0 if track-only (isTrackOnlySchedule); else = carryOverOut
  snapshotExpectedMinutes: number; // = expectedMinutes for SHIFT_BASED; netExpected otherwise

  /**
   * Issue #220 — the Überstundenausgleich WITHDRAWAL already subtracted from
   * `balanceMinutes` (and therefore from `carryOverOut`), in minutes, always >= 0.
   *
   * It is the sum of the SAME per-row credit values that credited those rows' Soll in the
   * loops below (`calcLeaveAbsenceMinutesTz()` for non-SHIFT; `shiftBasedLeaveCreditByDate()`
   * for the SHIFT_BASED approvedLeave loop since Issue #429) — not a second, independently
   * derived figure. Reported here so a caller/test can read the withdrawal without
   * re-deriving it; no production writer consumes it today.
   */
  overtimeCompensationMinutes: number;

  /**
   * Issue #599 — the sum of the `accountCorrections` booked inside `[effectiveStart, effectiveEnd]`,
   * in minutes (signed), already ADDED to `balanceMinutes` (and therefore to `carryOverOut`).
   * Like the withdrawal it moves the balance only: `workedMinutes` and `expectedMinutes` stay as
   * they are, the correction is no record of this month's work.
   */
  accountCorrectionMinutes: number;

  /**
   * Issue #1136 - what the SHIFT_BASED no-shift fallback (a ROSTER-basis leave row on a day
   * without a planned shift relieves the contractual O-day on a usual workday) changed against
   * the SAME input without it: `sollReliefMinutes` = C_net without the fallback minus C_net with
   * it, `balanceDeltaMinutes` = balance with it minus balance without it (both before the
   * Überstundenausgleich withdrawal and account corrections, which the fallback does not touch).
   * In the close path "without the fallback" is exactly the pre-#1136 rule, so this is the figure
   * a closed month would change by if it were recomputed. Read by
   * `scripts/audit-1136-shift-sick-without-roster.ts`; no production writer consumes it.
   * `{0, 0}` for every other schedule type, for a no-contract month and for an early return.
   */
  rosterLeaveNoShift: { sollReliefMinutes: number; balanceDeltaMinutes: number };

  /**
   * Issue #1188 (owner decision 22.12.2026) - SHIFT_BASED only: the planned roster netto the person
   * still owes inside [effectiveStart, effectiveEnd] after relief. It is R (the `rosterMinutes`
   * passed to `calcShiftBasedSaldo`: netto of the planned shifts on uncovered days, with the
   * § 11 JArbSchG break for minors via `rosterPlannedNettoByDate`) plus half the planned netto of
   * a day covered only by half-day leave/absence rows. A display figure (the clock's day goal in
   * `computeWeekProgress`) that no saldo, snapshot, report or Monatsabschluss reads. 0 for every
   * other schedule type, for a no-contract schedule and for an early return.
   */
  rosterGoalMinutes: number;

  /**
   * Issues #1187 / #1189 - SHIFT_BASED only, diagnostic: what the holiday relief and the lost-time
   * value of an unplanned sick day change against the v2.1.1 rule (no holiday relief, contract
   * average day for the no-shift day) over the SAME input. `holidays` are the holidays the current
   * rule relieves, with their minutes (0 = absences already fill the week);
   * `sollReliefDeltaMinutes` = C_net of v2.1.1 minus C_net now, `balanceDeltaMinutes` = balance
   * now minus balance of v2.1.1 (both including the Überstundenausgleich withdrawal of their rule,
   * which a holiday on such a day changes; account corrections cancel out). Read by
   * `scripts/audit-1187-shift-lost-time.ts`; no production writer consumes it. Empty and zero for
   * every other schedule type, for a no-contract month and for an early return.
   */
  shiftLostTime: ShiftLostTime;

  // Gap detection results (for warning UX in 76.28)
  gaps: WorkdayGap[];
  coveredDates: Set<string>;
};

/**
 * Issue #220 — the ONE derivation of {@link CloseMonthInput.approvedLeave}'s
 * `isOvertimeCompensation` flag, shared by all six `closeEmployeeMonth()` call sites.
 *
 * Centralised deliberately: six inline copies of `lr.leaveType?.code === "OVERTIME_COMP"`
 * are six places that can drift apart, and a drifted copy is invisible — it produces a
 * plausible saldo that is silently 2x the day's hours off (see #220's measurement:
 * approval moved the stored balance +8h where the journal said -8h).
 *
 * The discriminator is the stable `LeaveType.code` enum, never `LeaveType.name` —
 * CLAUDE.md § Context Boundaries forbids display strings as control values.
 */
export type LeaveCreditBasis = "CONTRACT" | "ROSTER";

/**
 * Issue #429 audit (PR #437) — the ONE mapping from `LeaveType.code` to the SHIFT_BASED Soll
 * relief basis. Principle: does the type replace a contractual workday (the obligation for that
 * day is gone, whatever the roster says), or does it only pay the hours that were actually
 * planned (Lohnausfallprinzip)?
 *
 *   ROSTER (planned shift netto first):
 *     - SICK, SICK_CHILD — § 4 Abs. 1 EFZG: continued pay for the working time that is lost.
 *       Kinderkrank (§ 45 SGB V) frees from planned work the same way.
 *     - SPECIAL (Sonderurlaub) — § 616 BGB: pay for a short hindrance during planned work time.
 *     A day WITH a planned shift relieves that shift's netto (a planned shift always wins; a half
 *     day halves it). Issue #1136 (owner decision 26.11.2026): a day WITHOUT a planned shift
 *     relieves the lost time of that day when it is a usual workday of the schedule's Angabe
 *     (`usualWorkDays`), and 0 on any other day. Issue #1189: the lost time is the mean planned
 *     netto of that weekday over the 13 preceding weeks; where the weeks before hold planned shifts
 *     but none on that weekday it is not a usual day (0); without any planned shift in them the
 *     contractual O-day (weeklyHours / contract days) - `shiftBasedLostDayMinutes`. With an empty
 *     Angabe the vacation contract-week distribution applies (`leaveDaysPerWeek`, never more than
 *     the week's contract days), a half day halves either value. Reason: Phorest is not reliably maintained
 *     for absences, so the approved request is the source - an approved sick day must not have to
 *     be worked in (§§ 3, 4 EFZG). The no-shift value comes from the same two kernels as the
 *     CONTRACT credit (`leaveDaysPerWeek` + `shiftBasedLeaveCreditByDate`), never re-derived.
 *     A sick week never relieves more than that week's contract Soll, also when mixed with
 *     vacation rows (`capToWeekContractRoom`, D-05); the planned shift netto itself stays as #429.
 *   CONTRACT (replaces a contractual workday):
 *     - VACATION — BUrlG; the only entitlement-consuming type (deductVacationDays).
 *     - OVERTIME_COMP — owner decision on issue #293: "the day IS the average contract day";
 *       its withdrawal (#220) must equal this credit.
 *     - EDUCATION — Bildungsurlaub is counted in workdays per year, like vacation.
 *     - UNPAID, MATERNITY, PARENTAL — the work obligation itself is suspended for the period.
 *     - OTHER — the pre-tracking bridge rows that neutralise Soll (leave-type.ts).
 *     - unknown / null code — keeps the pre-audit contract behaviour.
 *
 * Keyed by the stable code enum, never by a display name (CLAUDE.md § Context Boundaries).
 */
export function leaveCreditBasisForCode(code: string | null | undefined): LeaveCreditBasis {
  return code === "SICK" || code === "SICK_CHILD" || code === "SPECIAL" ? "ROSTER" : "CONTRACT";
}

export function toCloseMonthApprovedLeave(
  rows: ReadonlyArray<{
    startDate: Date;
    endDate: Date;
    halfDay: boolean | null;
    leaveType?: { code: string | null } | null;
  }>,
): CloseMonthInput["approvedLeave"] {
  return rows.map((lr) => ({
    startDate: lr.startDate,
    endDate: lr.endDate,
    halfDay: Boolean(lr.halfDay),
    isOvertimeCompensation: lr.leaveType?.code === "OVERTIME_COMP",
    creditBasis: leaveCreditBasisForCode(lr.leaveType?.code),
  }));
}

/** The employee facts the roster break reads; the `birthDate` KEY is required so no closure can forget the age. */
export type RosterBreakEmployee = BreakEmployeeShape & { birthDate: Date | null | undefined };

/**
 * Issue #1056 — the ONE roster-break rule of the Arbeitszeitkonto: the break a planned SHIFT_BASED
 * shift is netted with, in the Soll (R) and in the ROSTER-basis leave relief.
 *
 * It delegates to `breakAmountFor` — the rule the recording's automatic break and the Dienstplan
 * (`scheduling/shift-netto.ts`) already use — so a plan, a recording and the Konto can never disagree
 * on the break of the same times. The age is decided per SHIFT DATE (`isMinorAtDate`): for a person
 * under 18 § 11 JArbSchG replaces § 4 ArbZG (§ 18 Abs. 2 ArbZG); the 18th birthday itself is already
 * adult (§ 187 Abs. 2 S. 2 BGB). Adults and persons without a birth date get exactly the pre-#1056
 * break (`getEffectiveBreakDuration`). The GROSS shift minutes are the threshold input, the
 * convention recording and Dienstplan use.
 *
 * `breakAmountFor` receives a FRESH object with only the two overrides: time-tracking never sees a
 * birth date.
 */
export function rosterShiftBreakMinutes(
  employee: RosterBreakEmployee,
  tenantConfig: BreakTenantConfigShape,
  bruttoMin: number,
  shiftDate: Date,
): number {
  return breakAmountFor({
    employee: {
      breakOver6hOverride: employee.breakOver6hOverride,
      breakOver9hOverride: employee.breakOver9hOverride,
    },
    tenantConfig,
    presenceMin: bruttoMin,
    isMinor: isMinorAtDate(employee.birthDate, shiftDate),
  }).amountMin;
}

/**
 * Issue #1142 - the ONE planned-netto read of the Arbeitszeitkonto: the netto minutes a person's
 * planned SHIFT_BASED shifts add up to per tenant-local day within [fromStr, toStr]. It is the roster
 * netto of R (the Soll side of the saldo), of the ROSTER-basis leave relief and of the roster
 * Planungs-Soll (`GET /shifts/week`, via the facade): brutto of a shift (a negative span crosses
 * midnight) minus `rosterShiftBreakMinutes` - the single break rule - floored at 0. A shift of zero
 * length is skipped.
 */
export function rosterPlannedNettoByDate(
  shifts: ReadonlyArray<{ date: Date; startTime: string; endTime: string }>,
  employee: RosterBreakEmployee,
  tenantConfig: BreakTenantConfigShape,
  fromStr: string,
  toStr: string,
  tz: string,
): Map<string, number> {
  const hmToMin = (hm: string): number => {
    const [h, m] = hm.split(":").map(Number);
    return (h ?? 0) * 60 + (m ?? 0);
  };
  const plannedNettoByDate = new Map<string, number>();
  for (const sh of shifts) {
    const shDs = dateStrInTz(sh.date, tz);
    // Only count shifts within the requested range
    if (shDs < fromStr || shDs > toStr) continue;
    let brutto = hmToMin(sh.endTime) - hmToMin(sh.startTime);
    if (brutto < 0) brutto += 24 * 60; // cross-midnight (e.g. 22:00–06:00)
    if (brutto <= 0) continue;
    const breakMin = rosterShiftBreakMinutes(employee, tenantConfig, brutto, sh.date);
    const netto = Math.max(0, brutto - breakMin);
    plannedNettoByDate.set(shDs, (plannedNettoByDate.get(shDs) ?? 0) + netto);
  }
  return plannedNettoByDate;
}

/**
 * Issue #1191 - what a HALF_DAY company date (24./31.12.) takes off the Soll of a day under a
 * contract other than SHIFT_BASED: half of what the day is worth, the same kernel as a half-day
 * leave. `null` on a Berufsschultag: that day is relieved by the Berufsschule alone (#1080).
 * The one place of the rule - the saldo core and the roster Planungs-Soll both call it.
 */
export function companyHalfDayReliefMinutes(
  schedule: Record<string, unknown>,
  dateStr: string,
  tz: string,
  options: {
    bsDates: ReadonlySet<string>;
    defaultWorkDays: readonly number[] | null | undefined;
  },
): number | null {
  if (options.bsDates.has(dateStr)) return null;
  const date = new Date(dateStr + "T00:00:00Z");
  return calcLeaveAbsenceMinutesTz(schedule, date, date, tz, {
    halfDay: true,
    defaultWorkDays: options.defaultWorkDays,
  });
}

/**
 * Issue #433 (D-11) — the full calendar month's net Soll of a MONTHLY_HOURS employee,
 * computed BY the saldo core itself rather than by a hand-rolled copy in the composition
 * layer. Every server-side display of a MONTHLY_HOURS month Soll (the month-saldo endpoint,
 * the dashboard tile, the monthly report/PDFs) calls this ONE function, so they can never
 * disagree with each other or with Monatsabschluss — parity is by construction, not by three
 * independently-maintained formulas happening to agree.
 *
 * Returns `null` for every schedule type other than MONTHLY_HOURS, and for MONTHLY_HOURS with
 * `monthlyHours` null/0/negative (pure tracking, D-01) — never a fabricated 0, so a caller can
 * tell "no Soll applies here" apart from "the Soll is zero this month".
 *
 * Internally calls {@link closeEmployeeMonth} over the FULL calendar month
 * (`monthStart`..`monthLastDay`, never a partial window) with `carryOverIn: 0`,
 * `isTimeTrackingExempt: false`, no break overrides, no entries and no shifts — none of
 * those four inputs can change a MONTHLY_HOURS employee's `expectedMinutes` (BS credits
 * contribute to `workedMinutes` only, since `contributesToExpected` is false for MONTHLY_HOURS
 * in the BS loop; see this file's own D-04 comments), so passing the caller's real entries/
 * shifts/carry-over/BS slot overrides would do nothing except cost the caller a fetch they
 * don't need. Callers pass the SAME facade-fetched data the close paths use — effective-status
 * leave (`getActiveLeaveOverlapping`), non-deleted absences (`getAbsencesOverlapping`), and
 * work-location holidays (`holidaysAtWorkLocation`) — through `toCloseMonthApprovedLeave` /
 * the absences mapper below, never a reach-around into Prisma from this pure function.
 */
export function monthlyHoursMonthSollMinutes(input: {
  employeeId: string;
  schedule: Record<string, unknown>;
  monthStart: Date;
  monthEnd: Date;
  monthFirstDay: Date;
  monthLastDay: Date;
  tz: string;
  hireDate: Date;
  exitDate: Date | null;
  leave: Parameters<typeof toCloseMonthApprovedLeave>[0];
  absences: ReadonlyArray<{
    startDate: Date;
    endDate: Date;
    type: string;
    source: string;
    halfDay?: boolean | null;
    unterrichtsMinutes?: number | null;
  }>;
  holidayDateStrings: Set<string>;
  defaultWorkDays: number[] | null | undefined;
  /** Issue #1191 - required: the month Soll honours the company rules like the close. */
  companyDayRules: CompanyDayRules | null;
}): number | null {
  const scheduleType = String(input.schedule.type ?? "");
  const mh = Number(input.schedule.monthlyHours ?? 0);
  if (scheduleType !== "MONTHLY_HOURS" || !(mh > 0)) return null;

  const result = closeEmployeeMonth({
    employeeId: input.employeeId,
    monthStart: input.monthStart,
    monthEnd: input.monthEnd,
    monthFirstDay: input.monthFirstDay,
    monthLastDay: input.monthLastDay,
    tz: input.tz,
    carryOverIn: 0,
    schedule: input.schedule,
    hireDate: input.hireDate,
    exitDate: input.exitDate,
    isTimeTrackingExempt: false,
    breakOver6hOverride: null,
    breakOver9hOverride: null,
    // Issue #1056: MONTHLY_HOURS only with `shifts: []`, so the roster break is never read.
    birthDate: null,
    entries: [],
    shifts: [],
    // Issues #1187 / #1189: MONTHLY_HOURS never reads shifts, so there are no reference weeks.
    referenceShifts: [],
    approvedLeave: toCloseMonthApprovedLeave(input.leave),
    absences: input.absences.map((ab) => ({
      startDate: ab.startDate,
      endDate: ab.endDate,
      type: ab.type,
      source: ab.source,
      halfDay: Boolean(ab.halfDay),
      unterrichtsMinutes: ab.unterrichtsMinutes ?? null,
    })),
    holidayDateStrings: input.holidayDateStrings,
    companyDayRules: input.companyDayRules,
    // Issue #599: the Soll alone is asked for; a correction moves the balance, never the Soll.
    accountCorrections: [],
    tenantConfig: {
      defaultBreakOver6h: 30,
      defaultBreakOver9h: 45,
      defaultWorkDays: input.defaultWorkDays,
    },
  });
  return result.expectedMinutes;
}

// ── Implementation ────────────────────────────────────────────────────────────

/**
 * Phase 104 (D-15) — day-based Soll deduplication.
 *
 * Until this phase, leave/absence Soll was summed PER REQUEST. Two APPROVED rows
 * covering the same calendar day deducted that day twice. That never happened in
 * production only because the overlap guard in routes/leave.ts:220-229 blocked it —
 * the guard plan 104-05 deliberately opens for § 9 BUrlG ("krank im Urlaub"), which
 * makes the overlap the NORMAL case for every § 9 record. Counting a day once is
 * therefore a precondition of that change, not a cleanup.
 *
 * Mechanism: reuse the existing `excludeHolidays: Set<string>` hook on
 * calcLeaveAbsenceMinutesTz / avgWorkMinutesCore — it already means "skip these
 * YYYY-MM-DD dates". We accumulate the dates each processed row has already claimed
 * and pass them in on subsequent rows. No signature change anywhere in timezone.ts.
 *
 * Processing order is deterministic AND semantically chosen:
 *   1. full-day rows before half-day rows  (halfDay ? 1 : 0)
 *   2. then startDate ascending
 *   3. then id ascending (stable tiebreak)
 * Rule 1 resolves OPEN-01: a half-day VACATION overlapped by a full-day SICK must
 * reduce the FULL day's Soll — the employee was sick all day and worked none of it.
 * Crediting only half would silently inflate the Soll on exactly the § 9 target case.
 * (The ENTITLEMENT side is unaffected: D-08 returns 0.5 vacation days, because 0.5
 * is what was charged.)
 *
 * BERUFSSCHULE (v1.8.27 / v1.8.28 subtract-then-recredit) IS DELIBERATELY EXCLUDED:
 * VOCATIONAL_SCHOOL + source=PATTERN absences neither consume nor are blocked by
 * claimedDates. Their Ø-method credit MUST still be subtracted so that
 * bsExpectedMinutes can re-add the precise BBiG-§15 slot credit — suppressing that
 * subtraction while still adding the recredit would inflate Soll.
 *
 * Issue #448 (D-03, owner decision 01.10.2026): a leave row MAY now span a Berufsschultag —
 * the former assumption that the generator's conflict checks kept the two apart no longer
 * holds (resolveLeaveDays() prices a range containing BS days at 0 leave days for them, D-02,
 * but the range itself is still a single approved request). Both leave loops below therefore
 * skip every Berufsschultag (ANY source, PATTERN or MANUAL — see `bsDayPriority()` below) for
 * credit AND for claiming, so the day's only Soll reduction is the BS credit
 * (subtract-then-recredit above) — "Berufsschule hat Vorrang". `isBsAbsence()` itself keeps
 * its narrower PATTERN-only scope below; it only decides the ABSENCE-loop carve-out of a
 * VOCATIONAL_SCHOOL row itself.
 *
 * Issue #1080: the same priority holds for every other Absence code (OTHER, MATERNITY,
 * PARENTAL, and later ones such as COMPANY_SHUTDOWN of #1069). Both absence loops route those
 * rows through `bsDayPriority()` too, so a Berufsschultag inside such an absence is credited by
 * the Berufsschule alone instead of being reduced a second time.
 */
type DedupRow = { id?: string; startDate: Date; endDate: Date; halfDay?: boolean | null };

function sortForDedup<T extends DedupRow>(rows: T[]): T[] {
  return [...rows].sort(
    (a, b) =>
      (a.halfDay ? 1 : 0) - (b.halfDay ? 1 : 0) ||
      a.startDate.getTime() - b.startDate.getTime() ||
      (a.id ?? "").localeCompare(b.id ?? ""),
  );
}

/**
 * Adds every tenant-local calendar day in [from, to] to `into`. Issue #448 (D-03): `skip`
 * (optional) names dates that must NOT be claimed — a date kept out of `into` can still be
 * claimed by a LATER row's own credit computation instead of being silently excluded by this
 * one's claim. Used for Berufsschultage: a leave row spanning a BS date must not seed that
 * date into sbClaimed/nsClaimed, or a MANUAL-source BS Absence row touching the SAME date
 * would lose its own Ø-Method credit to the (unrelated) dedup this set exists for.
 */
function claimDays(
  from: Date,
  to: Date,
  tz: string,
  into: Set<string>,
  skip?: ReadonlySet<string>,
): void {
  iterateDaysInTz(from, to, tz, (_dow, dateStr) => {
    if (skip?.has(dateStr)) return;
    into.add(dateStr);
  });
}

/**
 * PATTERN-only Berufsschultag check — used ONLY by the absence-loop carve-out below (deciding
 * whether a VOCATIONAL_SCHOOL row claims a day / is excluded by the dedup set). Issue #448
 * (D-01): the WIDER "does a Berufsschultag exist on this date" question (both PATTERN and MANUAL
 * source) is answered by `bsDayPriority()` below, which every leave and non-Berufsschule absence
 * row goes through to let a Berufsschultag win, regardless of which source produced it.
 */
function isBsAbsence(ab: { type?: string | null; source?: string | null }): boolean {
  return ab.type === "VOCATIONAL_SCHOOL" && ab.source === "PATTERN";
}

/**
 * "Berufsschule hat Vorrang" — the ONE place of the rule (Issue #1080, AC2; leave since
 * Issue #448 D-03).
 *
 * No row other than a VOCATIONAL_SCHOOL absence credits or claims a Berufsschultag: approved
 * leave of every type (#448) and every other Absence code (OTHER, MATERNITY, PARENTAL and later
 * ones such as COMPANY_SHUTDOWN of #1069, #1080). The day's Soll relief is the Berufsschule
 * credit alone (subtract-then-recredit for weekly-hours contracts, an Ist-only credit for
 * MONTHLY_HOURS), so a day reduces the Soll exactly once. Legal reading: § 15 Abs. 2 BBiG credits
 * the Berufsschultag as working time, while § 3 MuSchG and the BEEG only suspend the duty to
 * work; on that day the precedence is balance-neutral, and a Berufsschule-first rule needs no
 * second suppression rule inside the Berufsschule loop.
 *
 * `bsDatesInMonth` is read only through this object (plus its own build and the Berufsschule
 * credit loop); `close-employee-month-bs-absence-1080.test.ts` fails on a second reader.
 *
 * The roster Planungs-Soll (`scheduling/api/shifts.ts`, Issue #1089) passes its own week's
 * Berufsschultage through this same function, reached through the facade.
 */
export function bsDayPriority(bsDates: Set<string>, tz: string) {
  return {
    /** The Berufsschultage themselves, for the contract-week distribution of `leaveDaysPerWeek`. */
    dates: bsDates,
    /** True for every row that must give way to a Berufsschultag: all but VOCATIONAL_SCHOOL. */
    yields(row: { type?: string | null }): boolean {
      return row.type !== "VOCATIONAL_SCHOOL";
    },
    /** True when `dateStr` is already claimed or is a Berufsschultag. */
    blocks(dateStr: string, claimed: ReadonlySet<string>): boolean {
      return claimed.has(dateStr) || bsDates.has(dateStr);
    },
    /** A NEW set of the claimed days plus the Berufsschultage; `claimed` is never mutated. */
    exclusion(claimed: ReadonlySet<string>): Set<string> {
      return new Set([...claimed, ...bsDates]);
    },
    /** `claimDays` that never claims a Berufsschultag (a later MANUAL BS row keeps its credit). */
    claim(from: Date, to: Date, claimed: Set<string>): void {
      claimDays(from, to, tz, claimed, bsDates);
    },
  };
}

/** The Berufsschule-priority object `bsDayPriority()` returns - the one the leave relief consumes. */
export type BsDayPriority = ReturnType<typeof bsDayPriority>;

export type ShiftBasedLeaveRelief = {
  /** Σ over the rows of the Soll relief, rounded once per row. */
  creditMinutes: number;
  /** The same sum without the Issue #1136 no-shift fallback (the pre-#1136 rule; diagnostic only). */
  creditMinutesWithoutNoShiftFallback: number;
  /** Σ over the OVERTIME_COMP rows of what they relieved (the Issue #220 withdrawal). */
  overtimeCompensationMinutes: number;
  /** Issue #1187 - the Soll relief of the holidays, the sum of `holidayReliefByDate`. */
  holidayMinutes: number;
  /**
   * Issue #1187 - per relieving holiday date what it takes off the Soll (rounded once per date; 0
   * when absences already fill the week). A holiday on a non-usual day without a shift is not listed.
   * Issue #1191: a `HALF_DAY` company date is listed too, with its company half.
   */
  holidayReliefByDate: ReadonlyMap<string, number>;
  /**
   * Issue #1191 - the `HALF_DAY` company dates that got a company half: the caller's absence rows
   * relieve only the remaining half there (`calcLeaveAbsenceMinutesTz` `halfReliefDates`).
   */
  halfReliefDates: ReadonlySet<string>;
};

/**
 * Issue #1142 - the ONE SHIFT_BASED leave relief: what a person's approved leave - and, since
 * Issue #1187, the holidays at their work location - takes off the
 * SHIFT_BASED contract Soll of `[rangeStart, rangeEnd]`. `closeEmployeeMonth` and the roster
 * Planungs-Soll (`GET /shifts/week`, reached through `index.ts`) both call it, so the two Soll
 * figures cannot drift apart.
 *
 * Pure: no DB, no clock. `claimed` is MUTATED - every day of each row (clipped to the range) is
 * claimed except a Berufsschultag, and a day already in it relieves nothing, so a caller may
 * pre-seed it (the roster seeds holidays and earlier rows). `plannedNettoByDate` is the person's
 * `rosterPlannedNettoByDate()` over the same range. The rounding happens once per row, as before
 * the move.
 *
 * Issue #1187: `holidayDateStrings` are the holidays at the work location. A holiday comes FIRST
 * (§ 3 Abs. 2 BUrlG, § 4 Abs. 2 EFZG - the holiday causes the loss, not the leave or sickness): it
 * takes the lost time of its day (`shiftBasedLostDayMinutes`) and claims the date before any leave
 * row, and the caller's absence rows find it claimed. A recorded "übliche Arbeitstage" Angabe alone
 * decides which weekdays are usual. Only WITHOUT an Angabe a weekday without any planned shift in
 * the 13 weeks before, while the weeks before the day's own hold other shifts, is not a usual day:
 * its lost time is 0, so it is neither relieved nor a candidate (holiday and sick day alike).
 * `referenceNettoByDate` is the netto per day
 * of the person's planned shifts including the reference weeks (`usualNettoReferenceRange`).
 * `absences` are the rows the CALLER books: they are only read here to know how much of each week
 * is already relieved, never credited. Per ISO week-part, holiday relief and the no-shift sick
 * fallback give way so that "holiday + absences <= contract Soll of the week".
 *
 * Issue #1191: `halfCompanyDateStrings` are the `HALF_DAY` company dates (24./31.12.) of the range;
 * `FULL_DAY_OFF` dates arrive merged into `holidayDateStrings`. A half date takes half of the usual
 * day off the Soll (the planned shift of that day is ignored: a roster on a half day already reflects
 * the closure), gives way under the same week cap and is NOT claimed: a full-day leave row relieves
 * the remaining half, a sick day without a shift is ONE day split between company and row.
 *
 * `reliefRule: "V2_1_1"` is for the diagnostic `shiftLostTime` ONLY (never for a result figure):
 * the rule before Issues #1187 / #1189 - no holiday relief, the contract average day for a
 * no-shift day, and a week room that knows only the CONTRACT credits and the planned netto.
 */
export function shiftBasedLeaveRelief(input: {
  approvedLeave: CloseMonthInput["approvedLeave"];
  schedule: Record<string, unknown>;
  defaultWorkDays: number[] | null | undefined;
  rangeStart: Date;
  rangeEnd: Date;
  tz: string;
  plannedNettoByDate: ReadonlyMap<string, number>;
  referenceNettoByDate: ReadonlyMap<string, number>;
  holidayDateStrings: ReadonlySet<string>;
  halfCompanyDateStrings: ReadonlySet<string>;
  absences: CloseMonthInput["absences"];
  bsPriority: BsDayPriority;
  claimed: Set<string>;
  reliefRule?: "CURRENT" | "V2_1_1";
}): ShiftBasedLeaveRelief {
  const {
    approvedLeave,
    schedule,
    defaultWorkDays,
    rangeStart,
    rangeEnd,
    tz,
    plannedNettoByDate,
    referenceNettoByDate,
    holidayDateStrings,
    halfCompanyDateStrings,
    absences,
    bsPriority,
    claimed,
  } = input;
  const beforeLostTime = input.reliefRule === "V2_1_1";
  const rangeStartStr = dateStrInTz(rangeStart, tz);
  const rangeEndStr = dateStrInTz(rangeEnd, tz);
  let overtimeCompensationMinutes = 0;

  // Issue #429 (D-06..D-09): the SHIFT_BASED approvedLeave credit no longer goes through
  // the Ø-Methode helper (which credits weeklyHours ÷ workDays.length, only on `workDays`
  // days — wrong for "N contract days a week, the roster decides which"). Instead,
  // shiftBasedLeaveCreditByDate() derives a per-date credit map from the SAME
  // contract-based week count Abwesenheiten uses for entitlement (leaveDaysPerWeek,
  // D-01/D-02), capped per ISO-week-part at that part's own contract Soll (D-08). The
  // per-row loop below is UNCHANGED in shape (sortForDedup, claimed dedup,
  // Math.round-per-row, OVERTIME_COMP withdrawal, claimDays) — only where a row's credit
  // comes from has changed (a lookup into this map, not a fresh per-row calculation).
  // See shift-based-leave-credit.ts's own docblock for the algorithm and why the vacation week
  // count takes no holidays (the holidays relieve the Soll on their own, Issue #1187).
  const contractWorkDaysPerWeek = contractWorkDaysPerWeekFrom(
    schedule as { contractWorkDaysPerWeek?: number | null; workDays?: number[] | null },
    defaultWorkDays ?? null,
  );
  const usualWorkDays = usualWorkDaysFrom(
    schedule as { type?: string | null; usualWorkDays?: number[] | null },
  );
  const sbLeaveCreditByDate = shiftBasedLeaveCreditByDate(
    // Full, unclipped startDate/endDate (D-07) — clipping happens inside. NO statutory holidays
    // in this week count: since Issue #1187 a holiday relieves its lost time by itself and claims
    // its date before the rows below (see shift-based-leave-credit.ts's docblock).
    // Issue #429 audit: only CONTRACT-basis rows count toward the contract week; a sick day
    // must not turn a fragment into a whole week or shift the week's shares. Phase 436 (D-03):
    // the contract-week count honours the Angabe for fragment weeks exactly like entitlement.
    leaveDaysPerWeek(
      // `!== "ROSTER"` (not `=== "CONTRACT"`): a row built without the field (untyped test
      // fixtures, legacy callers) keeps the contract behaviour, matching the row loop below.
      approvedLeave.filter((lr) => lr.creditBasis !== "ROSTER"),
      contractWorkDaysPerWeek,
      // Issue #448 (D-03): a Berufsschultag is excluded from the per-week day count and
      // distribution exactly like a holiday would be — this is what makes a Mo-Fr leave row
      // spanning a BS Tuesday credit the SAME 4 days, with the SAME per-date share, as two
      // separate rows priced around the BS date (the D-03 equivalence oracle). This Set carries
      // ONLY Berufsschultage, no statutory holidays.
      bsPriority.dates,
      usualWorkDays,
    ),
    contractWorkDaysPerWeek,
    schedule,
    rangeStart,
    rangeEnd,
    tz,
  );

  // Issue #1136 (owner decision 26.11.2026) - a ROSTER-basis row (sick, Sonderurlaub) on a day
  // WITHOUT a planned shift relieves the day when it is a usual workday of the Angabe (a non-usual
  // day stays 0, even if the person occasionally works on it); with an empty Angabe the vacation
  // contract-week distribution applies, and a weekday the reference weeks' roster never used is not
  // usual either (`lostMinutes` below is 0). Phorest is not reliably maintained for absences, so the
  // approved request is the source. The candidates are priced by the SAME two kernels the CONTRACT
  // credit uses, so the Angabe, the Berufsschule exclusion and the per-week-part cap are not
  // re-derived here. The value of a day is its lost time (Issue #1189), not the contract average.
  // Candidate rows keep the ROSTER rows' full, unclipped dates (like #429 D-07 for vacation) so a
  // week straddling a month is counted once across both months; a date outside the Soll range
  // (planned status unknown there) only shapes the week count and is never credited here.
  const fallbackCandidates: Array<{ startDate: Date; endDate: Date; halfDay: boolean }> = [];
  const fallbackCandidateDates = new Set<string>();
  const weeklyHours = Number(schedule.weeklyHours ?? 0);
  const contractAverageDayMinutes =
    contractWorkDaysPerWeek > 0 ? (weeklyHours * 60) / contractWorkDaysPerWeek : 0;
  // The lost time of a day. 0 = not a usual day (outside the Angabe, or - without one - the
  // reference weeks have a roster but never this weekday): nothing is lost, so the day is no
  // candidate at all (a candidate would take a share of the contract week).
  const lostMinutes = (dateStr: string) =>
    beforeLostTime
      ? contractAverageDayMinutes
      : shiftBasedLostDayMinutes({
          dateStr,
          usualWorkDays,
          plannedNettoByDate,
          referenceNettoByDate,
          contractAverageDayMinutes,
        });

  // Issue #1187 - the holidays, BEFORE any leave row. A holiday with a planned shift loses that
  // shift (any weekday); without one only a usual day loses working time (a day of the Angabe; empty
  // Angabe: any day but Sunday, the #1136 rule, and not a weekday the reference weeks' roster never
  // used) and joins the same candidate list as the no-shift sick days. A Berufsschultag keeps its
  // priority (#1080). Issue #1191: a `FULL_DAY_OFF` company date arrives merged into
  // `holidayDateStrings` and is handled here like any holiday; `HALF_DAY` dates follow below.
  const relievingHolidays = new Set<string>();
  const plannedHolidayNetto = new Map<string, number>();
  for (const dateStr of beforeLostTime ? [] : [...holidayDateStrings].sort()) {
    if (dateStr < rangeStartStr || dateStr > rangeEndStr) continue;
    if (bsPriority.blocks(dateStr, claimed)) continue;
    const planned = plannedNettoByDate.get(dateStr);
    if (planned !== undefined) {
      plannedHolidayNetto.set(dateStr, planned);
    } else {
      const day = new Date(dateStr + "T00:00:00Z");
      const dow = day.getUTCDay();
      const usual = usualWorkDays.length > 0 ? usualWorkDays.includes(dow) : dow !== 0;
      if (!usual || lostMinutes(dateStr) <= 0) continue; // nothing lost, nothing claimed
      fallbackCandidates.push({ startDate: day, endDate: day, halfDay: false });
      fallbackCandidateDates.add(dateStr);
    }
    relievingHolidays.add(dateStr);
  }

  // Issue #1191 - the HALF_DAY company dates: half of the usual day, decided with an EMPTY planned
  // map (rank 1 is skipped on purpose). A sick day without a shift on such a date is ONE full-day
  // candidate, split below between company and row; otherwise the company half is a half-day
  // candidate and the date stays with the rows (vacation credit, planned sick netto).
  const usualOnHalfDate = new Map<string, number>();
  const halfReliefDates = new Set<string>();
  const halfSplitDates = new Set<string>();
  for (const dateStr of beforeLostTime ? [] : [...halfCompanyDateStrings].sort()) {
    if (dateStr < rangeStartStr || dateStr > rangeEndStr) continue;
    if (bsPriority.blocks(dateStr, claimed)) continue;
    const day = new Date(dateStr + "T00:00:00Z");
    const dow = day.getUTCDay();
    const usual = usualWorkDays.length > 0 ? usualWorkDays.includes(dow) : dow !== 0;
    const usualMinutes = shiftBasedLostDayMinutes({
      dateStr,
      usualWorkDays,
      plannedNettoByDate: new Map(),
      referenceNettoByDate,
      contractAverageDayMinutes,
    });
    if (!usual || usualMinutes <= 0) continue;
    usualOnHalfDate.set(dateStr, usualMinutes);
    halfReliefDates.add(dateStr);
    const split =
      !plannedNettoByDate.has(dateStr) &&
      approvedLeave.some(
        (lr) =>
          lr.creditBasis === "ROSTER" &&
          dateStrInTz(lr.startDate, tz) <= dateStr &&
          dateStrInTz(lr.endDate, tz) >= dateStr,
      );
    fallbackCandidates.push({ startDate: day, endDate: day, halfDay: !split });
    if (split) {
      fallbackCandidateDates.add(dateStr);
      halfSplitDates.add(dateStr);
    }
  }

  // Per date: true when EVERY ROSTER row covering a PLANNED day is a half day (its planned
  // relief is then halved) - feeds the week-room accounting below.
  const plannedRosterAllHalf = new Map<string, boolean>();
  for (const lr of approvedLeave) {
    if (lr.creditBasis !== "ROSTER") continue;
    iterateDaysInTz(lr.startDate, lr.endDate, tz, (dow, dateStr) => {
      if (relievingHolidays.has(dateStr)) return; // the holiday has the day
      if (halfSplitDates.has(dateStr)) return; // already the one candidate of that date (#1191)
      const inSollRange = dateStr >= rangeStartStr && dateStr <= rangeEndStr;
      if (inSollRange && plannedNettoByDate.has(dateStr)) {
        // a planned shift always wins
        plannedRosterAllHalf.set(
          dateStr,
          (plannedRosterAllHalf.get(dateStr) ?? true) && lr.halfDay,
        );
        return;
      }
      if (usualWorkDays.length > 0 && !usualWorkDays.includes(dow)) return; // D-01 / GA-3
      if (lostMinutes(dateStr) <= 0) return; // the roster never used this weekday
      const day = new Date(dateStr + "T00:00:00Z");
      fallbackCandidates.push({ startDate: day, endDate: day, halfDay: lr.halfDay });
      if (inSollRange) fallbackCandidateDates.add(dateStr);
    });
  }
  const givingWayRaw = shiftBasedLeaveCreditByDate(
    leaveDaysPerWeek(fallbackCandidates, contractWorkDaysPerWeek, bsPriority.dates, usualWorkDays),
    contractWorkDaysPerWeek,
    schedule,
    rangeStart,
    rangeEnd,
    tz,
    (dateStr) => usualOnHalfDate.get(dateStr) ?? lostMinutes(dateStr),
  );
  for (const [dateStr, netto] of plannedHolidayNetto) givingWayRaw.set(dateStr, netto);

  // Issue #1136 (D-05, GA-2) / #1187: a week never relieves more than its contract Soll ("holiday +
  // absences <= contract of the week"). Only the holiday relief and the no-shift sick fallback give
  // way - the CONTRACT credits, the planned sick netto (D-03), the absence rows and the
  // Berufsschule stay as they are. `relievedByDate` is that "stays as it is" part. It only measures;
  // nothing here is booked.
  const relievedByDate = new Map<string, number>();
  const addRelieved = (dateStr: string, minutes: number) =>
    relievedByDate.set(dateStr, (relievedByDate.get(dateStr) ?? 0) + minutes);

  // Every Berufsschultag of the range: its row takes the contract share off the Soll (and the BBiG
  // credit puts the school time back), so that share is already relieved.
  const schoolDays = new Set(
    [...bsPriority.dates].filter((d) => d >= rangeStartStr && d <= rangeEndStr),
  );

  // Issue #1191: per date, true when EVERY CONTRACT row covering it is a half day. On a half
  // company date every row keeps only the remaining half of the full day (company half + row half =
  // the day); a half-day share is half a day, so its full day is twice the share.
  const contractRowsAllHalf = new Map<string, boolean>();
  for (const lr of approvedLeave) {
    if (lr.creditBasis === "ROSTER" || halfReliefDates.size === 0) continue;
    iterateDaysInTz(lr.startDate, lr.endDate, tz, (_dow, dateStr) => {
      contractRowsAllHalf.set(dateStr, (contractRowsAllHalf.get(dateStr) ?? true) && lr.halfDay);
    });
  }
  const contractCreditOn = (dateStr: string): number | undefined => {
    const credit = sbLeaveCreditByDate.get(dateStr);
    if (credit === undefined) return undefined;
    if (!halfReliefDates.has(dateStr)) return credit;
    return remainingHalfMinutes(contractRowsAllHalf.get(dateStr) ? credit * 2 : credit);
  };

  // CONTRACT credits and the planned sick netto.
  iterateDaysInTz(rangeStart, rangeEnd, tz, (_dow, dateStr) => {
    if (fallbackCandidateDates.has(dateStr) || relievingHolidays.has(dateStr)) return;
    if (bsPriority.dates.has(dateStr)) return;
    const contractCredit = contractCreditOn(dateStr);
    if (contractCredit !== undefined) {
      addRelieved(dateStr, contractCredit);
      return;
    }
    const half = plannedRosterAllHalf.get(dateStr);
    if (half !== undefined) {
      addRelieved(dateStr, (plannedNettoByDate.get(dateStr) ?? 0) * (half ? 0.5 : 1));
    }
  });

  // Absence rows (not under v2.1.1, whose week room did not know them), priced in the claim order of the booking loop in closeEmployeeMonth: after the
  // holidays and every leave row, sortForDedup order, Berufsschultage excluded. Priced per ISO
  // week-part, the granularity of the cap.
  const capClaimed = new Set([...claimed, ...relievingHolidays]);
  for (const lr of approvedLeave) {
    const from = lr.startDate < rangeStart ? rangeStart : lr.startDate;
    const to = lr.endDate > rangeEnd ? rangeEnd : lr.endDate;
    if (from <= to) bsPriority.claim(from, to, capClaimed);
  }
  for (const ab of beforeLostTime ? [] : sortForDedup(absences)) {
    const from = ab.startDate < rangeStart ? rangeStart : ab.startDate;
    const to = ab.endDate > rangeEnd ? rangeEnd : ab.endDate;
    if (from > to) continue;
    if (!bsPriority.yields(ab)) {
      iterateDaysInTz(from, to, tz, (_dow, dateStr) => schoolDays.add(dateStr));
      continue;
    }
    const weekParts = new Map<string, { first: string; last: string }>();
    iterateDaysInTz(from, to, tz, (dow, dateStr) => {
      const monday = new Date(Date.parse(dateStr + "T00:00:00Z") - ((dow + 6) % 7) * 86_400_000)
        .toISOString()
        .slice(0, 10);
      const part = weekParts.get(monday);
      if (part) part.last = dateStr;
      else weekParts.set(monday, { first: dateStr, last: dateStr });
    });
    for (const { first, last } of weekParts.values()) {
      addRelieved(
        first,
        calcLeaveAbsenceMinutesTz(
          schedule,
          new Date(first + "T00:00:00Z"),
          new Date(last + "T00:00:00Z"),
          tz,
          {
            halfDay: Boolean(ab.halfDay),
            excludeHolidays: bsPriority.exclusion(capClaimed),
            halfReliefDates,
          },
        ),
      );
    }
    bsPriority.claim(from, to, capClaimed);
  }
  for (const dateStr of beforeLostTime ? [] : schoolDays) {
    const day = new Date(dateStr + "T00:00:00Z");
    addRelieved(dateStr, calcLeaveAbsenceMinutesTz(schedule, day, day, tz));
  }

  const givingWayByDate = capToWeekContractRoom(
    givingWayRaw,
    relievedByDate,
    schedule,
    rangeStart,
    rangeEnd,
    tz,
  );

  // Issue #1187: the holiday relief, rounded once per date; its dates are then claimed so no leave
  // or absence row relieves them again.
  let holidayMinutes = 0;
  const holidayReliefByDate = new Map<string, number>();
  for (const dateStr of relievingHolidays) {
    const minutes = Math.round(givingWayByDate.get(dateStr) ?? 0);
    holidayReliefByDate.set(dateStr, minutes);
    holidayMinutes += minutes;
    claimed.add(dateStr);
  }
  // Issue #1191: the company half of each half date, rounded once; NOT claimed. On a split date the
  // rest of the one capped value belongs to the sick row.
  const halfSplitRemainder = new Map<string, number>();
  for (const dateStr of halfReliefDates) {
    const value = givingWayByDate.get(dateStr) ?? 0;
    const split = halfSplitDates.has(dateStr);
    const company = Math.round(split ? value / 2 : value);
    if (split) halfSplitRemainder.set(dateStr, remainingHalfMinutes(value));
    holidayReliefByDate.set(dateStr, company);
    holidayMinutes += company;
  }

  let creditMinutes = 0;
  // Issue #1136 (GA-5): the same loop without the no-shift fallback = the pre-#1136 rule, kept
  // only for the diagnostic `rosterLeaveNoShift` (read by the audit script).
  let creditMinutesWithoutNoShiftFallback = 0;
  for (const lr of sortForDedup(approvedLeave)) {
    const leaveStart = lr.startDate < rangeStart ? rangeStart : lr.startDate;
    const leaveEnd = lr.endDate > rangeEnd ? rangeEnd : lr.endDate;
    if (leaveStart > leaveEnd) continue;
    // D-09: a date already claimed by an EARLIER row in this same sorted loop contributes
    // nothing to THIS row ("first to claim" — mirrors the old excludeHolidays: claimed
    // mechanism, now applied to the per-date credit map instead of to avgWorkMinutesCore).
    // Issue #429 audit: a ROSTER-basis row (sick, Sonderurlaub) relieves the day's planned
    // shift netto (half of it for a half day) — § 4 EFZG. Issue #1136: on a day WITHOUT a
    // planned shift it takes the lost-time fallback instead of 0 (see givingWayByDate
    // above; a planned shift always wins). The same first-claim
    // rule applies to both bases, so a mixed sick + vacation day is reduced once.
    // Issue #448 (D-03): a Berufsschultag contributes NO leave credit either — it is type-
    // agnostic, so this skip covers BOTH credit bases (the CONTRACT lookup above already
    // excludes it via bsDayPriority in leaveDaysPerWeek; the ROSTER planned-netto lookup
    // does not exclude it on its own, so this explicit check is load-bearing for ROSTER rows).
    let plannedPart = 0; // the part of the row's credit that existed before Issue #1136
    let fallbackPart = 0; // the no-shift fallback part (Issue #1136)
    iterateDaysInTz(leaveStart, leaveEnd, tz, (_dow, dateStr) => {
      if (bsPriority.blocks(dateStr, claimed)) return;
      if (lr.creditBasis === "ROSTER") {
        const planned = plannedNettoByDate.get(dateStr);
        // The fallback map is already halved for a half day by the kernel - never halve twice.
        if (planned !== undefined) plannedPart += planned * (lr.halfDay ? 0.5 : 1);
        else {
          fallbackPart += halfSplitRemainder.get(dateStr) ?? givingWayByDate.get(dateStr) ?? 0;
        }
      } else {
        plannedPart += contractCreditOn(dateStr) ?? 0;
      }
    });
    const rowCredit = Math.round(plannedPart + fallbackPart); // D-09: round once, per row
    creditMinutes += rowCredit;
    creditMinutesWithoutNoShiftFallback += Math.round(plannedPart);
    // Issue #220: the withdrawal is THIS row's credit, not a second computation of it.
    if (lr.isOvertimeCompensation) overtimeCompensationMinutes += rowCredit;
    // Issue #448 (D-03): do NOT claim a Berufsschultag into claimed — a MANUAL-source BS
    // Absence row touching the same date must still receive its own Ø-Method credit below
    // (isBsAbsence() is PATTERN-only, so a MANUAL BS row is NOT exempted from the claimed
    // exclusion there; seeding the date here would silently erase that row's own credit).
    bsPriority.claim(leaveStart, leaveEnd, claimed);
  }

  return {
    creditMinutes,
    creditMinutesWithoutNoShiftFallback,
    overtimeCompensationMinutes,
    holidayMinutes,
    holidayReliefByDate,
    halfReliefDates,
  };
}

/**
 * Pure per-employee-per-month saldo core.
 *
 * Produces byte-identical SaldoSnapshot values to today's manual close (P1,
 * overtime.ts), cron close (P2, auto-close-month.ts), and retroactive recalc
 * (P3, recalculate-snapshots.ts). The four-path parity assertion in
 * close-employee-month.test.ts is the primary regression gate.
 *
 * The function reconciles ALL divergences from RESEARCH.md §2:
 *   - SHIFT_BASED bsExpectedMinutes: INCLUDED (matching P1/P2/P3; live-path gap documented above)
 *   - exitDate handling: effectiveEnd = min(exitDate, monthLastDay) — CLOSE-04; since Issue #447
 *     (D-01) the same clip (as `sollRangeEnd`) also bounds Soll, holidays, leave and absences
 *   - General absence subtraction from netExpected: DONE for non-SHIFT (Issue #433:
 *     MONTHLY_HOURS joined this loop too, no longer excluded)
 *   - SHIFT_BASED leave credit: Issue #429 — derived from shiftBasedLeaveCreditByDate()
 *     (contract-based, via leaveDaysPerWeek(), without statutory holidays)
 *   - SHIFT_BASED holidays and unplanned sick days (Issues #1187 / #1189): the contract Soll
 *     (calcExpectedMinutesTz) takes no holidays; shiftBasedLeaveRelief() returns the lost time of
 *     each holiday at the work location (§ 2 Abs. 1 EFZG) and of each sick day without a planned
 *     shift (§ 4 Abs. 1 EFZG), which is subtracted from it
 *   - snapshotExpectedMinutes sentinel: SHIFT_BASED → C_net, else → netExpected
 *
 * @see CloseMonthInput for parameter documentation.
 * @see RESEARCH.md §5.2 for the full specification this implements.
 */
export function closeEmployeeMonth(input: CloseMonthInput): CloseMonthResult {
  const {
    monthEnd,
    monthFirstDay,
    monthLastDay,
    tz,
    carryOverIn,
    schedule,
    hireDate,
    exitDate,
    breakOver6hOverride,
    breakOver9hOverride,
    birthDate,
    entries,
    shifts,
    approvedLeave,
    absences,
    holidayDateStrings: inputHolidayDateStrings,
    tenantConfig,
    employeeSlots,
    patternSlots,
    patternUnterrichtsMinutenByDow,
  } = input;

  const scheduleType = String(schedule.type ?? "");

  /**
   * Issue #220 — Überstundenausgleich WITHDRAWAL accumulator (minutes, >= 0).
   *
   * Filled by BOTH leave loops (SHIFT_BASED: `shiftBasedLeaveRelief()`, non-SHIFT: below) from the value that
   * loop has just credited for the very same row, and subtracted from `balanceMinutes`
   * once, after the branch. Taking the credited value rather than recomputing is the
   * whole point: credit and withdrawal cannot then diverge on half days, on holidays
   * inside the range, or on the D-15 overlap dedup — whatever the Soll reduction was
   * worth is exactly what leaves the account.
   *
   * Model B of #220's two candidate models (owner decision 2026-09-21): the Ausgleichstag
   * stays Soll-free (it is paid), and the withdrawal is booked on top, so the
   * `OvertimeTransaction` journal row and the stored balance move together — a
   * `REDUCTION` row now corresponds to a balance that actually fell.
   *
   * Issue #433 (owner decision 2026-10-03): MONTHLY_HOURS now reaches the non-SHIFT
   * leave loop too (the prior "never reaches either loop" exemption is gone), so the
   * invariant "withdrawal == credit" holds there the SAME way it does for
   * FIXED/FLEXTIME — via the shared rowCredit capture below, not by staying at 0.
   */
  let overtimeCompensationMinutes = 0;

  // ── Step 1: Compute effectiveStart and effectiveEnd ───────────────────────
  //
  // effectiveStart = max(hireDate, monthFirstDay) — TZ-normalized.
  // effectiveEnd   = min(exitDate if within month, monthLastDay) — D-03.
  // exitDate is INCLUSIVE (last working day). If exitDate < monthFirstDay, the
  // caller should skip this employee; the core clamps defensively here.

  const hireDateNorm = new Date(dateStrInTz(hireDate, tz) + "T00:00:00Z");
  const effectiveStart = hireDateNorm > monthFirstDay ? hireDateNorm : monthFirstDay;

  let effectiveEnd = monthLastDay;
  // Issue #447 (D-01/D-13) — hoisted out of the `if` block below so it is visible to the
  // sollRangeEnd computation that follows. `null` means "still employed" (CLOSE-04) or
  // "exit does not fall before monthLastDay" (effectiveEnd already covers both).
  let exitDateNorm: Date | null = null;
  if (exitDate !== null) {
    exitDateNorm = new Date(dateStrInTz(exitDate, tz) + "T00:00:00Z");
    if (exitDateNorm < monthFirstDay) {
      // Employee left before this month — return zeroed result.
      return {
        workedMinutes: 0,
        workedDays: 0,
        expectedMinutes: 0,
        balanceMinutes: 0,
        carryOverOut: carryOverIn,
        effectiveCarryOverOut: carryOverIn,
        snapshotExpectedMinutes: 0,
        overtimeCompensationMinutes: 0,
        accountCorrectionMinutes: 0,
        rosterLeaveNoShift: { sollReliefMinutes: 0, balanceDeltaMinutes: 0 },
        rosterGoalMinutes: 0,
        shiftLostTime: noShiftLostTime(),
        gaps: [],
        coveredDates: new Set<string>(),
      };
    }
    if (exitDateNorm < monthLastDay) {
      effectiveEnd = exitDateNorm;
    }
  }

  // Issue #447 (D-01/D-13) — the upper bound of every Soll, holiday, leave and absence
  // computation of this month, mirroring effectiveStart on the hire side. Without an exit
  // before monthEnd it IS the caller's monthEnd (the same Date object), so every no-exit
  // caller — including the live SHIFT_BASED roster proration, which needs the full-month
  // C_net — is byte-identical. With an exit before monthEnd, every site below clips to it.
  const sollRangeEnd = exitDateNorm !== null && exitDateNorm < monthEnd ? exitDateNorm : monthEnd;

  // Issue #1191 (§ 615 Satz 1 und 3 BGB): the company rules for 24./31.12. join here, once, over
  // this call's own window. `holidayDateStrings` below therefore includes the FULL_DAY_OFF days, so
  // they behave like holidays for every schedule type (gaps, R, day goal, Soll, leave exclusion).
  // HALF_DAY days stay workdays and take half in the two branches below.
  const { holidays: holidayDateStrings, halfDates: halfCompanyDates } = companyDaysForSoll(
    inputHolidayDateStrings,
    input.companyDayRules ?? null,
    dateStrInTz(effectiveStart, tz),
    dateStrInTz(sollRangeEnd, tz),
  );

  // ── Step 2: Compute entry dates set ──────────────────────────────────────
  //
  // Only entries within [effectiveStart, effectiveEnd] are relevant.
  // The entries array is pre-filtered by the caller (deletedAt=null, type=WORK,
  // isInvalid=false, endTime!=null). We apply the employment-span filter here.

  const entryDates = new Set<string>();
  for (const e of entries) {
    const ds = dateStrInTz(e.date, tz);
    if (ds >= dateStrInTz(effectiveStart, tz) && ds <= dateStrInTz(effectiveEnd, tz)) {
      entryDates.add(ds);
    }
  }

  // ── Step 3: Build rosterDates for SHIFT_BASED ────────────────────────────
  //
  // SHIFT_BASED: expected days = Shift.date set (not getDayHoursFromSchedule — pitfall A4 fix).
  // Non-SHIFT: rosterDates not needed (findMissingWorkdays uses getDayHoursFromSchedule).

  const rosterDates =
    scheduleType === "SHIFT_BASED"
      ? new Set(
          shifts
            .map((sh) => dateStrInTz(sh.date, tz))
            .filter(
              (ds) => ds >= dateStrInTz(effectiveStart, tz) && ds <= dateStrInTz(effectiveEnd, tz),
            ),
        )
      : undefined;

  // ── Step 4: Call findMissingWorkdays ONCE ────────────────────────────────
  //
  // Pitfall A1 fix: the returned coveredDates is REUSED by the SHIFT_BASED
  // roster-exclusion loop below — one covered-date computation, no drift.
  //
  // approvedLeave and absences for gap detection are bounded to [effectiveStart, effectiveEnd]
  // by findMissingWorkdays internally (span guard).

  const gapResult = findMissingWorkdays({
    schedule,
    effectiveStart,
    effectiveEnd,
    tz,
    entryDates,
    approvedLeave: approvedLeave.map((lr) => ({
      startDate: lr.startDate,
      endDate: lr.endDate,
      halfDay: lr.halfDay,
    })),
    absences: absences.map((ab) => ({
      startDate: ab.startDate,
      endDate: ab.endDate,
      halfDay: ab.halfDay,
    })),
    holidayDateStrings,
    rosterDates,
  });

  const { gaps, coveredDates } = gapResult;

  // ── Step 5: Compute workedMinutes ─────────────────────────────────────────
  //
  // Sum the working minutes (presence minus the stored break, via the Zeiterfassung kernel
  // `entryDurations`, Phase 79 / Issue #79) for all entries within [effectiveStart, effectiveEnd].
  // The entry pre-filter at step 2 already ensures all entries in the set are within the
  // employment span.

  const effectiveStartStr = dateStrInTz(effectiveStart, tz);
  const effectiveEndStr = dateStrInTz(effectiveEnd, tz);

  // Phase 125 (D-01): one traversal, two outputs. This per-day minute map (below) tracks
  // net minutes so `workedDays` (step 8) is derived from the SAME filtered entry set that
  // produces `workedMinutes` — the divergence issue #125 reported is not repaired here, it is
  // made unconstructible.
  //
  // The step-2 distinct-days Set above was deliberately NOT reused, although it spans the
  // identical day range: it is built BEFORE the net duration is known, so it would also count a
  // day whose entries net to 0 minutes (contradicting D-03's "days with worked minutes > 0"), and
  // it knows nothing about the Berufsschule credit that step 6 adds to the SAME returned
  // `workedMinutes` (step 8: totalWorked = workedMinutes + bsWorkedMinutes). That Set keeps its
  // own job — gap detection via findMissingWorkdays — untouched.
  const workedMinutesByDate = new Map<string, number>();

  let workedMinutes = 0;
  for (const e of entries) {
    const ds = dateStrInTz(e.date, tz);
    if (ds < effectiveStartStr || ds > effectiveEndStr) continue;
    const netMinutes = entryDurations(e).workingMinutes;
    workedMinutes += netMinutes;
    workedMinutesByDate.set(ds, (workedMinutesByDate.get(ds) ?? 0) + netMinutes);
  }

  // ── Step 6: Compute BS-doubling (pure inline, no DB) ──────────────────────
  //
  // VOCATIONAL_SCHOOL absence dates are collected from the provided absences array.
  // ISO-week counts are computed from the same array (no DB access needed for the
  // block-week cap). This replicates the semantics of getVocationalSchoolMinutesForDate
  // but operates on the pre-fetched data.
  //
  // D-01: BS minutes add to BOTH workedMinutes AND expectedMinutes for Soll-bearing
  // types (FIXED/FLEXTIME/SHIFT_BASED), keeping the balance neutral.
  // D-04: MONTHLY_HOURS adds to workedMinutes ONLY (no Soll target).
  //
  // v1.8.27: VOCATIONAL_SCHOOL / PATTERN absences are INCLUDED in the leave/absence Soll-
  // credit loop (subtract-then-recredit — the day's Ø-Method average is removed from
  // contractSoll, then the precise §15 slot credit is re-added via bsExpectedMinutes) so a
  // BS day's Soll is counted exactly once. All four saldo paths share this single core.

  // Phase 76.31 (B): slot-aware BS amount. The FIRST_LONG_DAY credit is the individual
  // daily Soll (round(weeklyHours*60/workDaysPerWeek), e.g. 38h/4-day → 570), NOT the flat
  // 480 pauschal. Build the D-06 4-layer hierarchy once (Employee ?? Pattern ?? TenantConfig
  // ?? legacy ?? daily-Soll); resolve each BS date via resolveBsTagSlot (block-week wins).
  const bsDailySollMinutes = computeDailySollMinutes(
    schedule as Parameters<typeof computeDailySollMinutes>[0],
  );
  const makeBsHierarchy = (dailySollMinutes: number) =>
    buildSlotOverrideHierarchy({
      employee: employeeSlots ?? null,
      pattern: patternSlots ?? null,
      tenantConfig: {
        bsSlotFirstLongDayMinutes: tenantConfig?.bsSlotFirstLongDayMinutes ?? null,
        bsSlotSecondLongDayMinutes: tenantConfig?.bsSlotSecondLongDayMinutes ?? null,
        bsSlotShortDayMinutes: tenantConfig?.bsSlotShortDayMinutes ?? null,
        bsSlotBlockWeekMinutes: tenantConfig?.bsSlotBlockWeekMinutes ?? null,
        vocationalSchoolMinutesPerDay: tenantConfig?.vocationalSchoolMinutesPerDay ?? null,
        vocationalSchoolBlockMinutesPerWeek:
          tenantConfig?.vocationalSchoolBlockMinutesPerWeek ?? null,
      },
      dailySollMinutes,
    });
  const bsHierarchy = makeBsHierarchy(bsDailySollMinutes);
  // Issue #473: an explicit block-week figure (any bsSlotBlockWeekMinutes layer) is a deliberate
  // override and wins over the MONTHLY_HOURS Ø-day default below.
  const hasExplicitBlockWeekMinutes =
    (employeeSlots?.bsSlotBlockWeekMinutes ??
      patternSlots?.bsSlotBlockWeekMinutes ??
      tenantConfig?.bsSlotBlockWeekMinutes ??
      null) !== null;

  // Build set of distinct VOCATIONAL_SCHOOL dates within [effectiveStart, effectiveEnd]
  // from the provided absences array. Group by ISO week (Mon–Sun, UTC-based per
  // vocational-school-saldo.ts:41–52 semantics).
  const bsDatesInMonth = new Set<string>();
  for (const ab of absences) {
    if (ab.type !== "VOCATIONAL_SCHOOL") continue;
    const abStart = ab.startDate < effectiveStart ? effectiveStart : ab.startDate;
    const abEnd = ab.endDate > monthEnd ? monthEnd : ab.endDate;
    if (abStart > abEnd) continue;
    const cur = new Date(abStart.getTime());
    while (true) {
      const ds = dateStrInTz(cur, tz);
      if (ds > dateStrInTz(abEnd, tz)) break;
      if (ds >= effectiveStartStr && ds <= effectiveEndStr) {
        bsDatesInMonth.add(ds);
      }
      cur.setTime(cur.getTime() + 24 * 60 * 60 * 1000);
    }
  }
  // Issue #1080: the one rule of "Berufsschule hat Vorrang" (see bsDayPriority above).
  const bsPriority = bsDayPriority(bsDatesInMonth, tz);

  // Group BS dates by ISO week key ("YYYY-Www") for block-week cap computation.
  // ISO week: Monday-based. Monday = day 1 (0=Sun → 6=Sat in Date.getUTCDay).
  function isoWeekKey(dateStr: string): string {
    const d = new Date(dateStr + "T00:00:00Z");
    const dow = d.getUTCDay(); // 0=Sun…6=Sat
    const daysSinceMon = (dow + 6) % 7;
    const monday = new Date(d.getTime());
    monday.setUTCDate(d.getUTCDate() - daysSinceMon);
    // Use ISO year-week: year of the Monday + week number
    const year = monday.getUTCFullYear();
    const startOfYear = new Date(Date.UTC(year, 0, 1));
    const weekNum = Math.ceil(
      ((monday.getTime() - startOfYear.getTime()) / 86400000 + startOfYear.getUTCDay() + 1) / 7,
    );
    return `${year}-W${String(weekNum).padStart(2, "0")}`;
  }

  // Count distinct BS dates per ISO week (using the full absences array, not just
  // bsDatesInMonth, to match the DB version which counts ALL BS days in the same
  // ISO week — including days outside the effective span that may be in the same week).
  // Phase 76.38 (D-11): per-date Unterrichtszeit for duration-based BS slot
  // classification. Absence.unterrichtsMinutes (per-day override) ?? Pattern
  // unterrichtsMinutenByDow[dow] ?? null. Null entries → ordinal fallback (closed
  // months unchanged, since their Absence rows carry NULL unterrichtsMinutes).
  const patternDowMap = normalizeUnterrichtsMinutenByDow(patternUnterrichtsMinutenByDow);
  const bsDurationByDate = new Map<string, number | null>();

  const bsDatesAllByWeek = new Map<string, Set<string>>();
  for (const ab of absences) {
    if (ab.type !== "VOCATIONAL_SCHOOL") continue;
    const cur = new Date(ab.startDate.getTime());
    const endLimit = ab.endDate;
    while (true) {
      const ds = dateStrInTz(cur, tz);
      if (ds > dateStrInTz(endLimit, tz)) break;
      const wk = isoWeekKey(ds);
      if (!bsDatesAllByWeek.has(wk)) bsDatesAllByWeek.set(wk, new Set());
      bsDatesAllByWeek.get(wk)!.add(ds);
      // Duration: per-day Absence override wins; else Pattern DOW fallback; else null.
      // A multi-day VOCATIONAL_SCHOOL row shares one unterrichtsMinutes across its span.
      if (ab.unterrichtsMinutes != null) {
        bsDurationByDate.set(ds, ab.unterrichtsMinutes);
      } else {
        const dow = (new Date(ds + "T00:00:00Z").getUTCDay() + 6) % 7; // 0=Mo..6=So
        bsDurationByDate.set(ds, patternDowMap[dow] ?? null);
      }
      cur.setTime(cur.getTime() + 24 * 60 * 60 * 1000);
    }
  }

  let bsWorkedMinutes = 0;
  let bsExpectedMinutes = 0;
  for (const ds of bsDatesInMonth) {
    const wk = isoWeekKey(ds);
    const weekSet = bsDatesAllByWeek.get(wk) ?? new Set([ds]);
    // Sorted distinct BS dates in this ISO week → 1-based ordinal for the slot resolver.
    const bsDatesInWeek = Array.from(weekSet).sort();
    const daysInWeek = bsDatesInWeek.length;
    const ordinalInWeek = bsDatesInWeek.indexOf(ds) + 1; // 1-based
    // Phase 76.38 (D-11): per-date Unterrichtszeit map for this ISO week (null → ordinal).
    const unterrichtsMinutesByDate: Record<string, number | null> = {};
    for (const d of bsDatesInWeek) {
      unterrichtsMinutesByDate[d] = bsDurationByDate.get(d) ?? null;
    }
    const weekContext: WeekContext = {
      bsDatesInWeek,
      isBlockWeek: daysInWeek >= 5,
      unterrichtsMinutesByDate,
    };

    // Issue #473 (owner delegated, decided by law): a MONTHLY_HOURS Azubi's Berufsschultag is
    // credited to worked time at the Ø-day value (monthlyHours x 60 / contractual workdays of
    // the full month, the value leave and holidays are priced at) - the individual daily Soll of
    // §15 Abs. 2 BBiG for a contract that has no weekly-hours Soll. It is credited to worked
    // minutes ONLY (contributesToExpected stays false), so the day reduces Soll exactly once.
    // Without it dailySollMinutes was 0 (weeklyHours of a MONTHLY_HOURS row) and a school day
    // credited nothing. Explicit bsSlot* overrides still win for the three daily slots; in a block
    // week the Ø-day replaces the 40 h default cap (the legacy NOT-NULL figure) unless a
    // bsSlotBlockWeekMinutes override exists, so a capped block week cannot turn into a minus.
    const monthlyHoursBsDay =
      scheduleType === "MONTHLY_HOURS"
        ? calcMonthlyHoursDayMinutesTz(
            schedule as Record<string, unknown>,
            ds,
            tz,
            tenantConfig?.defaultWorkDays,
          )
        : 0;
    const res = resolveBsTagSlot(
      new Date(ds + "T00:00:00Z"),
      ordinalInWeek,
      weekContext,
      monthlyHoursBsDay > 0 ? makeBsHierarchy(monthlyHoursBsDay) : bsHierarchy,
      scheduleType as ScheduleType,
    );
    if (monthlyHoursBsDay > 0 && res.slotType === "BLOCK_WEEK" && !hasExplicitBlockWeekMinutes) {
      res.creditedMinutes = monthlyHoursBsDay;
    }

    bsWorkedMinutes += res.creditedMinutes;
    // Phase 125 (D-01): step 8 returns totalWorked = workedMinutes + bsWorkedMinutes, so a BS day
    // carrying a BBiG-§15 credit IS a worked day for this count. Without this line the invariant
    // "workedMinutes > 0 <=> workedDays > 0" would break for an Azubi whose month contains only
    // Berufsschule days: minutes > 0, days == 0.
    workedMinutesByDate.set(ds, (workedMinutesByDate.get(ds) ?? 0) + res.creditedMinutes);
    // D-04: MONTHLY_HOURS credits worked only (contributesToExpected === false).
    if (res.contributesToExpected) {
      bsExpectedMinutes += res.creditedMinutes;
    }
  }

  // ── Step 7: Branch on schedule type ──────────────────────────────────────
  //
  // SHIFT_BASED: Model B + §615 via calcShiftBasedSaldo.
  //   R = Σ netto active shifts (deletedAt=null, coveredDates excluded) — reusing
  //       the SAME coveredDates from findMissingWorkdays (pitfall A1 fix).
  //       netto = brutto − rosterShiftBreakMinutes (§ 11 JArbSchG under 18 per shift date, Issue #1056).
  //   C_net = calcExpectedMinutesTz − leave credits − absence credits (incl. BS/PATTERN,
  //           v1.8.27 subtract-then-recredit) + bsExpectedMinutes.
  //   No rosterProration (close = full month, not live open month).
  //   expectedMinutes = C_net (stored in SaldoSnapshot.expectedMinutes — not R, D-07).
  //   shiftBalanceOverride = balanceDelta + (bsWorkedMinutes − bsExpectedMinutes)  (Phase 76.31 (A):
  //     BS day net-neutral — worked==expected, contributes 0 outside the §615 floors).
  //
  // Non-SHIFT (FIXED/FLEXTIME/MONTHLY_HOURS):
  //   netExpected = calcExpectedMinutesTz − holidayMinutes − leaveMinutes − absenceMinutes.
  //   Add bsExpectedMinutes to expectedMinutes.
  //   balanceMinutes = totalWorked − netExpected.

  let expectedMinutes: number;
  let holidayMinutes = 0;
  let leaveMinutes = 0;
  let absenceMinutes = 0;
  let shiftBalanceOverride: number | null = null;
  let rosterLeaveNoShift = { sollReliefMinutes: 0, balanceDeltaMinutes: 0 }; // Issue #1136
  let rosterGoalMinutes = 0; // Issue #1188
  let shiftLostTime = noShiftLostTime(); // Issues #1187 / #1189 (diagnostic)

  if (scheduleType === "SHIFT_BASED") {
    // ── SHIFT_BASED branch ────────────────────────────────────────────────

    // R = Σ netto active shifts (deletedAt=null already pre-filtered; coveredDates excluded).
    // Reuse coveredDates from findMissingWorkdays (pitfall A1 fix — one covered-date set).
    const employeeBreakShape = {
      breakOver6hOverride: breakOver6hOverride ?? null,
      breakOver9hOverride: breakOver9hOverride ?? null,
      birthDate: birthDate ?? null, // Issue #1056
    };
    const tenantBreakShape = {
      defaultBreakOver6h: tenantConfig?.defaultBreakOver6h ?? 30,
      defaultBreakOver9h: tenantConfig?.defaultBreakOver9h ?? 45,
    };

    let shiftMinutes = 0; // R = Σ netto active shifts
    // Issue #429 audit: planned netto minutes per day INCLUDING covered days — the relief a
    // ROSTER-basis leave row (sick, Sonderurlaub) gets on that day. Same netto rule as R.
    // Issue #1136 (GA-1): "is this day planned?" is decided over the WHOLE Soll range
    // [effectiveStart, sollRangeEnd], not only up to effectiveEnd - a sick day on a future planned
    // shift must relieve its netto (not take the no-shift O-day) in the open month, exactly as the
    // close will. The live callers therefore pass the month's shifts; R (below), `rosterDates`
    // and the roster proration stay bounded to effectiveEnd.
    const sollRangeEndStr = dateStrInTz(sollRangeEnd, tz);
    // Issue #1142: the netto per day is the ONE rosterPlannedNettoByDate() read, shared with the
    // roster Planungs-Soll. Issues #1187 / #1189: it also covers the reference weeks before the
    // input window - `referenceShifts` before monthFirstDay, `shifts` from it on, so no shift can
    // enter twice.
    const monthFirstDayStr = dateStrInTz(monthFirstDay, tz);
    const referenceNettoByDate = rosterPlannedNettoByDate(
      [
        ...(input.referenceShifts ?? []).filter(
          (sh) => dateStrInTz(sh.date, tz) < monthFirstDayStr,
        ),
        ...shifts.filter((sh) => dateStrInTz(sh.date, tz) >= monthFirstDayStr),
      ],
      employeeBreakShape,
      tenantBreakShape,
      usualNettoReferenceRange(monthFirstDayStr).fromStr,
      sollRangeEndStr,
      tz,
    );
    const plannedNettoByDate = new Map(
      [...referenceNettoByDate].filter(([dateStr]) => dateStr >= effectiveStartStr),
    );
    for (const [shDs, netto] of plannedNettoByDate) {
      // R is a to-date figure: shifts after the window end never count (the map above does).
      if (shDs > effectiveEndStr) continue;
      // Exclude shifts on covered dates from R (leave/absence/holiday — Ausfallprinzip)
      if (coveredDates.has(shDs)) continue;
      shiftMinutes += netto;
    }

    // Issue #1188: the day goal is R plus the remainder of half-day days. R drops a half-day day
    // completely (findMissingWorkdays covers it), but the person still works the other half of the
    // planned shift: keep netto x 0.5, the factor shiftBasedLeaveRelief() applies to a half-day
    // planned day. A holiday, a Berufsschule date or a full-day row wins, and two half-day rows on
    // one date (e.g. a leave request and an absence) make a full day.
    const coveredHalvesByDate = new Map<string, number>(); // a full-day row counts as two halves
    for (const row of [...approvedLeave, ...absences]) {
      // Clipped before iterating: a long row (Elternzeit) must not walk beyond the window.
      const from = row.startDate < effectiveStart ? effectiveStart : row.startDate;
      const to = row.endDate > effectiveEnd ? effectiveEnd : row.endDate;
      if (from > to) continue;
      iterateDaysInTz(from, to, tz, (_dow, dateStr) => {
        coveredHalvesByDate.set(
          dateStr,
          (coveredHalvesByDate.get(dateStr) ?? 0) + (row.halfDay ? 1 : 2),
        );
      });
    }
    let halfDayRemainder = 0;
    for (const [shDs, netto] of plannedNettoByDate) {
      if (shDs > effectiveEndStr || coveredHalvesByDate.get(shDs) !== 1) continue;
      if (holidayDateStrings.has(shDs) || bsPriority.dates.has(shDs)) continue;
      halfDayRemainder += netto / 2;
    }
    rosterGoalMinutes = Math.round(shiftMinutes + halfDayRemainder);

    // C_net = contract Ø-Methode Soll (via calcExpectedMinutesTz, holidays not excluded there)
    // minus leave/absence credits (Ausfallprinzip) and minus the holiday relief of Issue #1187
    // (the lost time of each holiday at the work location). VOCATIONAL_SCHOOL + source=PATTERN
    // excluded from credit loop — handled via bsExpectedMinutes (D-06, Phase 63).
    // Issue #447 (D-13): sollRangeEnd is the caller's monthEnd unless the exit day precedes
    // it, so the live roster proration keeps its full-month C_net for every still-employed
    // month and its period ends at the exit date otherwise.
    const contractSoll = calcExpectedMinutesTz(schedule, effectiveStart, sollRangeEnd, tz);

    // Phase 104 (D-15): sbClaimed accumulates the calendar days already credited by a
    // processed leave/absence row, shared across BOTH loops below, so a day covered by
    // two overlapping APPROVED rows is deducted exactly once. See sortForDedup/claimDays/
    // isBsAbsence doc block above for the full rationale (processing order, OPEN-01, and
    // why BS rows neither consume nor are excluded by this set).
    // Issues #1187 / #1189: the leave/holiday relief and the absence loop form one closure, run
    // for the current rule (the result figures) and once more for the v2.1.1 rule (the diagnostic
    // `shiftLostTime` only), each with its own claimed set.
    const relieve = (reliefRule: "CURRENT" | "V2_1_1") => {
      const claimed = new Set<string>(); // sbClaimed of this run
      const leave = shiftBasedLeaveRelief({
        approvedLeave,
        schedule,
        defaultWorkDays: tenantConfig?.defaultWorkDays,
        rangeStart: effectiveStart,
        rangeEnd: sollRangeEnd,
        tz,
        plannedNettoByDate,
        referenceNettoByDate,
        holidayDateStrings,
        halfCompanyDateStrings: halfCompanyDates,
        absences,
        bsPriority,
        claimed, // the relieving holidays are claimed here, before the absence loop
        reliefRule,
      });
      let absenceCredit = 0;
      for (const ab of sortForDedup(absences)) {
        // v1.8.27 (BS double-count fix): ALL absence types are credited here — including
        // VOCATIONAL_SCHOOL / source=PATTERN. contractSoll (avgWorkMinutesCore) has NO BS
        // awareness: it counts every {day}Hours>0 calendar day as a contracted workday,
        // so a BS day that lands on a normal workday IS already inside contractSoll once
        // (at the Ø-Method daily average). We therefore subtract that same Ø-Method day
        // credit here, then re-add the precise BBiG-§15 slot credit via bsExpectedMinutes
        // below — so each BS day's Soll appears EXACTLY ONCE (subtract-then-recredit).
        // This makes the SHIFT_BASED branch symmetric with the non-SHIFT branch's
        // `absenceMinutes` reduce (below), which never excluded BS days and was therefore
        // never affected by the double-count. Previously this loop skipped
        // VOCATIONAL_SCHOOL/PATTERN, leaving the BS day in contractSoll AND adding
        // bsExpectedMinutes on top → inflated Soll/Ist (prod: 247:00 on a 38h contract).
        //
        // Phase 104 (D-15) BS-exclusion: a VOCATIONAL_SCHOOL/PATTERN row neither claims a
        // day into claimed NOR is excluded by a day another row already claimed — see the
        // isBsAbsence() doc block above. Every other absence participates in the same
        // day-based dedup as approvedLeave.
        const absStart = ab.startDate < effectiveStart ? effectiveStart : ab.startDate;
        const absEnd = ab.endDate > sollRangeEnd ? sollRangeEnd : ab.endDate;
        if (absStart > absEnd) continue;
        // Issue #1080: a row of any code other than VOCATIONAL_SCHOOL gives way to a
        // Berufsschultag (bsDayPriority) — the day's only Soll relief is the BS credit, so it is
        // neither credited here nor claimed.
        const yields = bsPriority.yields(ab);
        const bs = isBsAbsence(ab);
        absenceCredit += calcLeaveAbsenceMinutesTz(schedule, absStart, absEnd, tz, {
          halfDay: Boolean(ab.halfDay),
          excludeHolidays: yields ? bsPriority.exclusion(claimed) : bs ? undefined : claimed,
          // Issue #1191: empty under the v2.1.1 diagnostic, which knows no company day.
          halfReliefDates: yields ? leave.halfReliefDates : undefined,
        });
        if (yields) bsPriority.claim(absStart, absEnd, claimed);
        else if (!bs) claimDays(absStart, absEnd, tz, claimed);
      }
      return { leave, absenceCredit };
    };

    const { leave: sbLeave, absenceCredit: sbAbsenceCredit } = relieve("CURRENT");
    const sbLeaveCredit = sbLeave.creditMinutes;
    // Issue #1136 (GA-5): the same sum without the no-shift fallback = the pre-#1136 rule, kept
    // only for the diagnostic `rosterLeaveNoShift` (read by the audit script).
    const sbLeaveCreditPre = sbLeave.creditMinutesWithoutNoShiftFallback;
    overtimeCompensationMinutes += sbLeave.overtimeCompensationMinutes;

    // C_net: contract Soll net of leave/absence credits (incl. the BS day's Ø-Method day
    // credit, subtracted above) + bsExpectedMinutes (the precise BBiG §15 BS slot credit).
    // BS day = Arbeitstag: its Soll now appears exactly ONCE — the Ø-Method average removed
    // from contractSoll, the §15 slot credit added back. When the §15 slot credit equals the
    // Ø-Method day average (the common no-slot-override case) the two cancel and cNet is
    // unchanged by the BS day; when they differ (block-week / FIRST_LONG_DAY / duration slots)
    // cNet correctly reflects the §15 credit instead of the flat average.
    const sbHolidayCredit = sbLeave.holidayMinutes; // Issue #1187
    const cNet =
      Math.max(0, contractSoll - sbLeaveCredit - sbAbsenceCredit - sbHolidayCredit) +
      bsExpectedMinutes;

    // Pass W = workedMinutes (entries only) AND bsWorkedMinutes into calcShiftBasedSaldo.
    // bsExpectedMinutes is folded into C_net above (sets expectedMinutes = C_net so the stored
    // snapshot worked/expected pair stays balanced). v1.8.28 (§615 BS-overtime-swallow fix): the
    // BS §15 credit is now pooled into the OVERTIME clause via bsWorkedMinutes so it cancels the
    // bsExpectedMinutes inside C_net — a BS day stays Soll-neutral, but genuine overtime on
    // non-BS (salon) days is no longer swallowed by the BS-inflated threshold. Previously W was
    // passed WITHOUT bsWorkedMinutes and BS was applied as a separate (bsWorked − bsExpected)
    // override term OUTSIDE the §615 floors; for SHIFT_BASED bsWorked === bsExpected (both are
    // resolveBsTagSlot.creditedMinutes, contributesToExpected=true), so that term was structurally
    // always 0 and the BS credit never reached the worked side → salon overtime measured against
    // a Soll that already included the BS Soll, yielding +0. See shift-based-saldo.ts header.
    const sbSaldo = calcShiftBasedSaldo({
      contractSollMinutes: cNet,
      rosterMinutes: shiftMinutes,
      workedMinutes: workedMinutes,
      bsWorkedMinutes: bsWorkedMinutes,
      // Phase 76.39 (D-07): live current-partial-month path passes rosterProration to scale
      // the effective Soll by roster progress. Absent (close/cron/recalc) → full-month
      // behaviour, byte-identical to before. See CloseMonthInput.rosterProration doc.
      rosterProration: input.rosterProration,
    });

    // Issue #1136 (GA-5): the same saldo WITHOUT the no-shift fallback (the pre-#1136 rule), for the
    // audit's diagnostic figure only - nothing below reads anything but the difference.
    const cNetPre =
      Math.max(0, contractSoll - sbLeaveCreditPre - sbAbsenceCredit - sbHolidayCredit) +
      bsExpectedMinutes;
    const sbSaldoPre = calcShiftBasedSaldo({
      contractSollMinutes: cNetPre,
      rosterMinutes: shiftMinutes,
      workedMinutes: workedMinutes,
      bsWorkedMinutes: bsWorkedMinutes,
      rosterProration: input.rosterProration,
    });
    rosterLeaveNoShift = {
      sollReliefMinutes:
        Math.round(sbSaldoPre.expectedMinutes) - Math.round(sbSaldo.expectedMinutes),
      balanceDeltaMinutes: Math.round(sbSaldo.balanceDelta) - Math.round(sbSaldoPre.balanceDelta),
    };

    // Issues #1187 / #1189: the same month under the v2.1.1 rule, for `shiftLostTime` only.
    const before = relieve("V2_1_1");
    const sbSaldoBefore = calcShiftBasedSaldo({
      contractSollMinutes:
        Math.max(0, contractSoll - before.leave.creditMinutes - before.absenceCredit) +
        bsExpectedMinutes,
      rosterMinutes: shiftMinutes,
      workedMinutes: workedMinutes,
      bsWorkedMinutes: bsWorkedMinutes,
      rosterProration: input.rosterProration,
    });
    shiftLostTime = {
      holidays: [...sbLeave.holidayReliefByDate]
        .map(([date, minutes]) => ({ date, minutes }))
        .sort((a, b) => a.date.localeCompare(b.date)),
      holidayReliefMinutes: sbLeave.holidayMinutes,
      sollReliefDeltaMinutes:
        Math.round(sbSaldoBefore.expectedMinutes) - Math.round(sbSaldo.expectedMinutes),
      balanceDeltaMinutes:
        Math.round(sbSaldo.balanceDelta) -
        Math.round(sbLeave.overtimeCompensationMinutes) -
        (Math.round(sbSaldoBefore.balanceDelta) -
          Math.round(before.leave.overtimeCompensationMinutes)),
    };

    expectedMinutes = sbSaldo.expectedMinutes; // = C_net (stored in SaldoSnapshot — not R, D-07)
    // balanceDelta already reflects BS neutrality via the pooled overtime clause (bsWorked in the
    // numerator cancels bsExpected inside C_net). No separate BS override term is added.
    shiftBalanceOverride = sbSaldo.balanceDelta;

    // leaveMinutes / absenceMinutes / holidayMinutes stay 0:
    // Credits are folded into C_net. Leaving them 0 prevents double-deduction at
    // the netExpected site (which SHIFT_BASED bypasses via shiftBalanceOverride anyway).
    leaveMinutes = 0;
    absenceMinutes = 0;
    holidayMinutes = 0;
  } else {
    // ── Non-SHIFT branch (FIXED_SCHEDULE, FIXED_WEEKLY, FLEXTIME, MONTHLY_HOURS) ──

    // Issue #447 (D-01/D-02): sollRangeEnd clips the Soll at the exit date.
    // Issue #433 (D-05): defaultWorkDays threaded through for MONTHLY_HOURS — every
    // other schedule type ignores this argument.
    expectedMinutes = calcExpectedMinutesTz(
      schedule,
      effectiveStart,
      sollRangeEnd,
      tz,
      undefined,
      tenantConfig?.defaultWorkDays,
    );

    // Holiday subtraction: holidayDateStrings is pre-computed by the caller (merged
    // computed Feiertage + DB manual holidays).
    //
    // Issue #433 (D-03/D-06, owner decision 2026-10-03): for MONTHLY_HOURS a holiday on
    // a contractual workday ALWAYS reduces the Soll by the Ø-rate value — the retired
    // per-tenant holiday-deduction switch (Issue #433, D-04) is no longer read anywhere
    // in this function (§ 2 Abs. 1 / § 12 EFZG is unabdingbar; a tenant cannot opt out).
    // `calcMonthlyHoursHolidayMinutesTz` owns the day-membership test (D-05: workDays ->
    // defaultWorkDays -> Mo-Fr, never {day}Hours) and the full-calendar-month denominator
    // (D-06), shared with the full-Soll and leave/absence branches above/below. FLEXTIME
    // takes the Ø-day per holiday (Issue #1133, below); FIXED_SCHEDULE keeps the per-holiday
    // {day}Hours loop, byte-identical.
    if (scheduleType === "MONTHLY_HOURS") {
      const filteredHolidayDateStrings = new Set<string>();
      for (const hDateStr of holidayDateStrings) {
        // Issue #447 — holidays after the exit date are not deducted. Callers already
        // pre-filter holidayDateStrings to [effectiveStart, monthEnd], so a no-exit
        // input (effectiveEndStr === monthEnd's date) is unaffected by this guard.
        if (hDateStr < effectiveStartStr || hDateStr > effectiveEndStr) continue;
        filteredHolidayDateStrings.add(hDateStr);
      }
      holidayMinutes = calcMonthlyHoursHolidayMinutesTz(
        schedule,
        filteredHolidayDateStrings,
        effectiveStart,
        sollRangeEnd,
        tz,
        tenantConfig?.defaultWorkDays,
      );
    } else {
      for (const hDateStr of holidayDateStrings) {
        // Issue #447 — holidays after the exit date are not deducted. Callers already
        // pre-filter holidayDateStrings to [effectiveStart, monthEnd], so a no-exit input
        // (effectiveEndStr === monthEnd's date) is unaffected by this guard.
        if (hDateStr < effectiveStartStr || hDateStr > effectiveEndStr) continue;
        const hDate = new Date(hDateStr + "T00:00:00Z");
        if (scheduleType === "FLEXTIME") {
          // Issue #1133: for FLEXTIME the {day}Hours columns are a legacy 1/0 flag, not hours
          // (.claude/rules/schedule-types.md). The month Soll above is the Ø-Methode over the
          // contract workdays (avgWorkMinutesCore), so a holiday takes back exactly that share:
          // the Ø-day on a contract workday, nothing on any other day. The same kernel prices a
          // leave day (calcLeaveAbsenceMinutesTz), so holiday and leave reduce by one value.
          holidayMinutes += calcLeaveAbsenceMinutesTz(schedule, hDate, hDate, tz);
          continue;
        }
        const dow = getDayOfWeekInTz(hDate, tz);
        holidayMinutes += getDayHoursFromSchedule(schedule, dow) * 60;
      }
    }

    // Issue #1191: a HALF_DAY company date takes half of what the day is worth
    // (companyHalfDayReliefMinutes). It is not claimed: a full-day row on it relieves the remaining
    // half (`halfReliefDates` below).
    const nsHalfRelief = new Set<string>();
    for (const hDateStr of halfCompanyDates) {
      if (hDateStr < effectiveStartStr || hDateStr > effectiveEndStr) continue;
      const relief = companyHalfDayReliefMinutes(schedule, hDateStr, tz, {
        bsDates: bsPriority.dates,
        defaultWorkDays: tenantConfig?.defaultWorkDays,
      });
      if (relief === null) continue;
      holidayMinutes += relief;
      nsHalfRelief.add(hDateStr);
    }

    // D-06: holiday dates as Set<string> for excludeHolidays inside leave/absence Soll-reduction,
    // so a holiday inside an approved leave/absence range is NOT double-deducted.
    // holidayDateStrings is already YYYY-MM-DD in tenant TZ from the caller.
    const holidayExcludeSet = holidayDateStrings;

    // Issue #433 (D-07, owner decision 2026-10-03): the leave/absence loops below now
    // run for MONTHLY_HOURS too — the previous "holiday/absence deductions do NOT apply"
    // exemption guard is gone. The loop bodies are unchanged except for the one BS skip
    // added inside the absence loop below (a MONTHLY_HOURS Berufsschultag is already
    // credited by the BS loop above, so it must not ALSO reduce the Soll here).
    //
    // Phase 104 (D-15): nsClaimed starts as a COPY of holidayExcludeSet (D-06 holidays +
    // D-15 claimed days) — a COPY, not an alias, so claiming a leave/absence day here can
    // never mutate the caller-owned holidayDateStrings Set. Seeding from the holiday set is
    // harmless: a holiday was already excluded, and adding a leave day to the same set is
    // exactly the intended semantics (skip this YYYY-MM-DD for whichever reason it's in the
    // set). Shared across BOTH loops below so an overlapping leave+absence day on the same
    // date is deducted exactly once. See sortForDedup/claimDays/isBsAbsence doc block above.
    const nsClaimed = new Set<string>(holidayExcludeSet);

    for (const lr of sortForDedup(approvedLeave)) {
      const leaveStart = lr.startDate < effectiveStart ? effectiveStart : lr.startDate;
      // Issue #447 (D-01): sollRangeEnd clips the leave credit at the exit date.
      const leaveEnd = lr.endDate > sollRangeEnd ? sollRangeEnd : lr.endDate;
      if (leaveStart > leaveEnd) continue;
      // Issue #448 (D-03): a per-row union (never a mutation of nsClaimed, which is shared
      // and re-read by every later row) — a Berufsschultag inside this row's range credits
      // nothing here, its Soll reduction coming exclusively from the BS credit above. A
      // half-day request is a single date (#449): when that date is a Berufsschultag, `raw`
      // (computed over the excluded range) is already 0 before the halfDay halving runs, so
      // no separate half-day override is needed here (unlike the pricing-side kernels).
      const rowCredit = calcLeaveAbsenceMinutesTz(schedule, leaveStart, leaveEnd, tz, {
        halfDay: Boolean(lr.halfDay),
        excludeHolidays: bsPriority.exclusion(nsClaimed), // D-06 holidays + D-15 claimed days + D-03 BS days
        defaultWorkDays: tenantConfig?.defaultWorkDays, // Issue #433 (D-05) — MONTHLY_HOURS only
        halfReliefDates: nsHalfRelief, // Issue #1191
      });
      leaveMinutes += rowCredit;
      // Issue #220: the withdrawal is THIS row's credit, not a second computation of it.
      if (lr.isOvertimeCompensation) overtimeCompensationMinutes += rowCredit;
      // Issue #448 (D-03): do not claim a Berufsschultag into nsClaimed — see the matching
      // comment on the SHIFT_BASED leave loop above for why (a MANUAL BS Absence row must
      // keep its own Ø-Method credit).
      bsPriority.claim(leaveStart, leaveEnd, nsClaimed);
    }

    for (const ab of sortForDedup(absences)) {
      // Phase 104 (D-15) BS-exclusion: a VOCATIONAL_SCHOOL/PATTERN row neither claims a day
      // into nsClaimed nor is excluded by a day another row already claimed — see the
      // isBsAbsence() doc block above. This branch never special-cased BS before (unlike the
      // SHIFT_BASED subtract-then-recredit above), so the carve-out here simply keeps that
      // pre-existing behaviour unchanged while every other absence participates in dedup.
      const absStart = ab.startDate < effectiveStart ? effectiveStart : ab.startDate;
      // Issue #447 (D-01): sollRangeEnd clips the absence credit at the exit date.
      const absEnd = ab.endDate > sollRangeEnd ? sollRangeEnd : ab.endDate;
      if (absStart > absEnd) continue;
      // Issue #433 (D-07): for MONTHLY_HOURS a Berufsschultag is already credited to
      // workedMinutes by the BS loop above (res.contributesToExpected === false there,
      // Phase 76.x D-04) — reducing the Soll here too would count the day twice ("a day
      // reduces Soll exactly once"). This skip is MONTHLY_HOURS-only and covers any
      // VOCATIONAL_SCHOOL row regardless of source (PATTERN or MANUAL); FIXED/FLEXTIME
      // keep the existing subtract-then-recredit behaviour via isBsAbsence() below.
      if (scheduleType === "MONTHLY_HOURS" && ab.type === "VOCATIONAL_SCHOOL") continue;
      // Issue #1080: a row of any code other than VOCATIONAL_SCHOOL gives way to a
      // Berufsschultag (bsDayPriority) — credited by the BS loop (or, for weekly-hours contracts,
      // subtracted-then-recredited there), so it is neither credited here nor claimed.
      const yields = bsPriority.yields(ab);
      const bs = isBsAbsence(ab);
      absenceMinutes += calcLeaveAbsenceMinutesTz(schedule, absStart, absEnd, tz, {
        halfDay: Boolean(ab.halfDay),
        // D-06 holidays (+ D-15 claimed days and #1080 Berufsschultage for yielding rows)
        excludeHolidays: yields
          ? bsPriority.exclusion(nsClaimed)
          : bs
            ? holidayExcludeSet
            : nsClaimed,
        defaultWorkDays: tenantConfig?.defaultWorkDays, // Issue #433 (D-05) — MONTHLY_HOURS only
        halfReliefDates: yields ? nsHalfRelief : undefined, // Issue #1191
      });
      if (yields) bsPriority.claim(absStart, absEnd, nsClaimed);
      else if (!bs) claimDays(absStart, absEnd, tz, nsClaimed);
    }

    // Add bsExpectedMinutes to expectedMinutes for non-MONTHLY_HOURS Soll-bearing types.
    // For MONTHLY_HOURS (D-04): bsExpectedMinutes stays 0 — forced by `res.contributesToExpected`
    // being false for MONTHLY_HOURS in the BS credit loop above (Step 6), not by this branch.
    expectedMinutes += bsExpectedMinutes;
  }

  // ── Step 8: Compute final saldo values ────────────────────────────────────

  // netExpected: valid for non-SHIFT branches.
  // For SHIFT_BASED, expectedMinutes is already C_net (set by calcShiftBasedSaldo);
  // shiftBalanceOverride is the D-01 two-clause balance (bypasses netExpected formula).
  const netExpected = Math.max(
    0,
    scheduleType !== "SHIFT_BASED"
      ? expectedMinutes - holidayMinutes - leaveMinutes - absenceMinutes
      : expectedMinutes, // SHIFT_BASED: expectedMinutes = C_net, not used for balance
  );

  const totalWorked = workedMinutes + bsWorkedMinutes;

  // Phase 125 (D-03): "days with worked minutes > 0". Counted over the accumulated per-day map,
  // so the day set and `totalWorked` above are two readings of one traversal.
  let workedDays = 0;
  for (const dayMinutes of workedMinutesByDate.values()) {
    if (dayMinutes > 0) workedDays++;
  }

  // Phase 76.22: SHIFT_BASED uses D-01 two-clause formula via shiftBalanceOverride.
  // Non-SHIFT branches use the flat totalWorked − netExpected subtraction.
  const grossBalanceMinutes =
    shiftBalanceOverride !== null
      ? Math.round(shiftBalanceOverride)
      : Math.round(totalWorked - netExpected);

  // Issue #220 — Überstundenausgleich withdrawal, applied ONCE for both branches.
  //
  // Deliberately OUTSIDE calcShiftBasedSaldo's § 615 clauses: this is an account
  // MOVEMENT (the employee spends banked overtime), not a statement about how much work
  // was owed or offered that month. Folding it into the Soll would change the § 615
  // Annahmeverzug comparison itself; subtracting it here leaves `expectedMinutes` /
  // `snapshotExpectedMinutes` exactly as before — the Ausgleichstag remains a paid,
  // Soll-free day — and moves only the balance.
  const withdrawalMinutes = Math.round(overtimeCompensationMinutes);
  // Issue #780: a month without an agreed contract (`month-contract.ts`) owes nothing and moves no
  // balance - Ist stays reported in `workedMinutes`, the carry passes through unchanged.
  // Issue #599 — approved corrections of a closed month, booked on a day of this window. An account
  // movement like the withdrawal above: outside the § 615 clauses, Soll and Ist untouched. Compared
  // by calendar day (`bookingDate` is a @db.Date, the window bounds are UTC-midnight days).
  const windowFromDay = effectiveStart.toISOString().slice(0, 10);
  const windowToDay = effectiveEnd.toISOString().slice(0, 10);
  let accountCorrectionMinutes = 0;
  for (const c of input.accountCorrections ?? []) {
    const day = c.date.toISOString().slice(0, 10);
    if (day >= windowFromDay && day <= windowToDay) accountCorrectionMinutes += c.minutes;
  }
  accountCorrectionMinutes = Math.round(accountCorrectionMinutes);
  const balanceMinutes = isNoContractSchedule(schedule)
    ? 0
    : grossBalanceMinutes - withdrawalMinutes + accountCorrectionMinutes;

  const carryOverOut = carryOverIn + balanceMinutes;

  // Track-only zeroing: the rule lives only in `isTrackOnlySchedule()` (Issue #494). Manual
  // close, cron, recalc and the live per-month loop all reach it through this core. The explicit
  // object names `monthlyHours` because `schedule` is a `Record<string, unknown>`.
  const isTrackOnly = isTrackOnlySchedule({
    type: schedule.type,
    overtimeMode: schedule.overtimeMode,
    monthlyHours: schedule.monthlyHours,
  });
  const effectiveCarryOverOut = isTrackOnly ? 0 : carryOverOut;

  // snapshotExpectedMinutes sentinel (RESEARCH §2 last row):
  //   SHIFT_BASED → C_net (= expectedMinutes, already set to calcShiftBasedSaldo.expectedMinutes)
  //   else        → netExpected (the post-deduction Soll stored in the snapshot)
  // Mirrors overtime.ts:1273–1274, auto-close-month.ts:624–625, recalculate-snapshots.ts:470–471.
  const snapshotExpectedMinutes =
    shiftBalanceOverride !== null ? Math.round(expectedMinutes) : Math.round(netExpected);

  return {
    workedMinutes: Math.round(totalWorked),
    workedDays,
    expectedMinutes: Math.round(scheduleType === "SHIFT_BASED" ? expectedMinutes : netExpected),
    balanceMinutes,
    carryOverOut,
    effectiveCarryOverOut,
    snapshotExpectedMinutes,
    overtimeCompensationMinutes: withdrawalMinutes,
    accountCorrectionMinutes: isNoContractSchedule(schedule) ? 0 : accountCorrectionMinutes,
    rosterLeaveNoShift: isNoContractSchedule(schedule)
      ? { sollReliefMinutes: 0, balanceDeltaMinutes: 0 }
      : rosterLeaveNoShift,
    rosterGoalMinutes: isNoContractSchedule(schedule) ? 0 : rosterGoalMinutes,
    shiftLostTime: isNoContractSchedule(schedule) ? noShiftLostTime() : shiftLostTime,
    gaps,
    coveredDates,
  };
}

// ── computeWeekProgress (Issue #451, D-06; relocated here 451-08 — cycle fix) ─────────────────
//
// Issue #451 (D-06) — the dashboard week target is the Soll of the WHOLE week (Mon-Sun, tenant
// timezone) after leave, absence, Berufsschule and holiday reduction — the same saldo core
// (closeEmployeeMonth, above in this file) the Monatsabschluss uses, never a composition-layer
// `{day}Hours` walk. A full vacation week therefore shows target 0, not a flat Mon..today walk
// minus nothing (the issue's literal example: -40h instead of 0).
//
// Progress through the week compares worked vs. Soll only up to YESTERDAY (issue #438: today
// never counts) — the `toDateSollMinutes`/`toDateWorkedMinutes` pair below.
//
// Contract resolution mirrors Phase 451-05's per-month rule for the live lifetime saldo
// (`getEffectiveSchedule(app, employeeId, <that month's end>)` — WR-01 (451-REVIEW.md): the
// same rule month-saldo.ts uses for the Monatsbericht, not the close paths' midpoint
// convention): a week is split into at most two contiguous calendar-month pieces (Mon-Sun
// straddles at most one month boundary), and each piece resolves ITS OWN contract before any
// prefetch. Any piece
// under a MONTHLY_HOURS contract degrades the whole result to `null` — that schedule type keeps
// its own month view, never a week view (dashboard.ts does not even call this function for a
// MONTHLY_HOURS employee's TODAY contract, but a contract change mid-week could still make one
// piece MONTHLY_HOURS while the other is not, so the guard lives here too).
//
// Contract segments (Issue #1196): the pieces are resolved per calendar month as above and then
// merged by `weekContractSegments()`, so a week that spans two months under one contract row is
// priced as ONE ISO week. The core counts SHIFT_BASED contract days per ISO week-part and caps
// each part at the contract days, so two pieces carried more contract days than the contract week
// has; the roster Planungs-Soll (`GET /shifts/week`) prices the contract base over the whole week
// the same way. A contract change on the 1st keeps two segments, each priced under its own
// contract (#450/#481). The month close is NOT changed and still caps a month-split week once per
// month (finding on #1196).
//
// Window convention (mirrors this file's own day-by-day partial loop and overtime-balance.ts's
// partial-month block): per segment, `closeEmployeeMonth` is called TWICE — once over the WHOLE
// segment with no entries (the segment's own Soll, carryOverIn 0, no rosterProration), and once
// over the segment clipped to <= yesterday WITH its entries (to-date Soll and Ist). `monthStart`
// is unused by `closeEmployeeMonth` itself (its only consumers are callers' own bookkeeping) —
// any valid Date satisfies the type.
//
// Pure read: no write, ever.
//
// Relocation note (451-08, cycle fix): this function previously lived in its own file,
// `working-time-account/week-progress.ts`. It needs the SAME cross-context facade imports
// (`../time-tracking`, `../absence`, `../scheduling`, `../platform`) `closeEmployeeMonth` (this
// file) already contributes to the pre-existing absence/scheduling/time-tracking/
// working-time-account import cycle — a standalone file re-exported from this context's
// `index.ts` and importing an already-in-cycle sibling (even `close-employee-month.ts` itself)
// unavoidably joins the same SCC as a NEW graph node (`measure-context-boundary-imports.ts
// --cycles`: 24 -> 25 when it was a separate file). Relocating the function's body into THIS
// file — already a cycle member, already exported via `index.ts` — adds no new node: the file
// count drops back by one with zero behavior change (no file outside this context ever imported
// `week-progress.ts` directly; `index.ts` is the only importer, updated alongside this move).

export type WeekProgress = {
  /** The whole week's (Mon-Sun) net Soll, after leave/absence/BS/holiday reduction. */
  weekSollMinutes: number;
  /** The Soll of the part of the week up to and including yesterday (issue #438). */
  toDateSollMinutes: number;
  /** The Ist of the part of the week up to and including yesterday (issue #438). */
  toDateWorkedMinutes: number;
  /**
   * Issue #596 (#845): today's day goal of the clock, same core, today alone. A SHIFT_BASED piece
   * answers with today's planned roster netto after relief (`rosterGoalMinutes`, Issue #1188),
   * every other schedule type with today's net Soll.
   */
  todaySollMinutes: number;
};

type WeekMonthPiece = { start: string; end: string };

/**
 * Split a Monday..Sunday run of tenant-local "YYYY-MM-DD" day strings into contiguous
 * calendar-month pieces. A Mon-Sun week straddles at most one month boundary (it can never span
 * three calendar months), so this returns one or two pieces.
 */
function splitWeekIntoMonthPieces(days: readonly string[]): WeekMonthPiece[] {
  const pieces: WeekMonthPiece[] = [];
  let pieceStart = days[0]!;
  for (let i = 1; i < days.length; i++) {
    if (days[i]!.slice(0, 7) !== days[i - 1]!.slice(0, 7)) {
      pieces.push({ start: pieceStart, end: days[i - 1]! });
      pieceStart = days[i]!;
    }
  }
  pieces.push({ start: pieceStart, end: days[days.length - 1]! });
  return pieces;
}

/** What {@link weekContractSegments} reads of one calendar-month piece of the displayed week. */
export type WeekContractPiece = WeekMonthPiece & {
  /** The WorkSchedule row of the piece's month; `null` without a contract (never merges). */
  contractId: string | null;
  /** The Berufsschule slot set of the piece's month, serialised for comparison. */
  bsSlotKey: string;
  /** Whether a VOCATIONAL_SCHOOL absence day falls into the piece. */
  hasSchoolDay: boolean;
};

/** A run of days priced by one core call, reading `piece`'s contract and BS slot set. */
export type WeekContractSegment<T extends WeekContractPiece> = WeekMonthPiece & { piece: T };

/**
 * Issue #1196 - merge the calendar-month pieces of a week into contract segments. Adjacent pieces
 * merge when both resolve the same WorkSchedule row and every Berufsschule credit stays what the
 * month's own slot set gives it: the slot sets are equal, or at most one piece holds a school day,
 * and then the merged segment reads that piece (else the first one).
 *
 * Exported for its unit test only; not re-exported from `index.ts`.
 */
export function weekContractSegments<T extends WeekContractPiece>(
  pieces: readonly T[],
): WeekContractSegment<T>[] {
  const segments: WeekContractSegment<T>[] = [];
  for (const piece of pieces) {
    const last = segments[segments.length - 1];
    if (
      last &&
      last.piece.contractId !== null &&
      last.piece.contractId === piece.contractId &&
      (last.piece.bsSlotKey === piece.bsSlotKey || !(last.piece.hasSchoolDay && piece.hasSchoolDay))
    ) {
      last.end = piece.end;
      if (!last.piece.hasSchoolDay && piece.hasSchoolDay) last.piece = piece;
    } else {
      segments.push({ start: piece.start, end: piece.end, piece });
    }
  }
  return segments;
}

/**
 * Issue #451 (D-06) — the dashboard week block's whole-week Soll and to-date Soll/Ist, both from
 * the saldo core. Returns `null` for a missing/exempt employee, or when any day of the week falls
 * under a MONTHLY_HOURS contract (that schedule type keeps its own month view).
 */
export async function computeWeekProgress(
  app: FastifyInstance,
  employeeId: string,
  now: Date,
): Promise<WeekProgress | null> {
  const employee = await app.prisma.employee.findUnique({
    where: { id: employeeId },
    select: {
      tenantId: true,
      hireDate: true,
      exitDate: true,
      isTimeTrackingExempt: true,
      breakOver6hOverride: true,
      breakOver9hOverride: true,
      birthDate: true, // Issue #1056 — week Soll nets a minor's roster with the § 11 break
    },
  });
  if (!employee || employee.isTimeTrackingExempt) return null;

  const tz = await getTenantTimezone(app.prisma, employee.tenantId);
  const { start: weekStart, end: weekEnd, days } = weekRangeUtc(now, tz);

  // Issue #438 — today never counts; the to-date cursor always ends yesterday.
  const todayStr = dateStrInTz(now, tz);
  const todayDate = new Date(todayStr + "T00:00:00Z");
  const yesterdayDate = new Date(todayDate.getTime() - 86400000);
  const yesterdayStr = dateStrInTz(yesterdayDate, tz);

  const pieces = splitWeekIntoMonthPieces(days);

  // Issue #451 (D-04/D-05 carry-over from Phase 451-05) — resolve EACH piece's own contract
  // before any prefetch, so a piece in a different calendar month can never reuse another
  // piece's (or "today's") contract.
  //
  // WR-01 (451-REVIEW.md): resolve via the piece's calendar month's END, the SAME
  // `validFrom: { lte: monthEnd } }` rule month-saldo.ts uses for the Monatsbericht — not the
  // month's midpoint. An employee's very first WorkSchedule.validFrom is hireDate, exempt from
  // the "contracts only change on the 1st" rule, and can fall anywhere in a month, including
  // after that month's midpoint; a midpoint lookup then finds no row and silently falls back to
  // the tenant-default schedule for the whole hire month's week pieces.
  const pieceSchedules = await Promise.all(
    pieces.map(async (piece) => {
      const [y, m] = piece.start.split("-").map(Number) as [number, number];
      const { start: calMonthStart, end: calMonthEnd } = monthRangeUtc(y, m, tz);
      const schedule = await resolveMonthContract(app, employeeId, calMonthEnd);
      return { piece, calMonthStart, schedule };
    }),
  );

  // Any part of the week under a MONTHLY_HOURS contract — that schedule type keeps its own
  // month view; this function answers no week question for it.
  if (pieceSchedules.some((p) => String(p.schedule.type ?? "") === "MONTHLY_HOURS")) {
    return null;
  }

  const anyPieceShiftBased = pieceSchedules.some(
    (p) => String(p.schedule.type ?? "") === "SHIFT_BASED",
  );

  const employeeScope = { kind: "employee" as const, employeeId, tenantId: employee.tenantId };

  // ── ONE prefetch for the whole week ──────────────────────────────────────────────────────
  const [weekWorkEntries, toDateEntries, weekLeave, weekAbsences, tenantConfig] = await Promise.all(
    [
      // T2 — closed WORK entries, carries the employee's work location; feeds the holiday
      // resolver (§ 2 EFZG). This file never names or reads that field itself (D-05 structural).
      getWorkedEntriesInRange(app.prisma, employeeScope, weekStart, weekEnd),
      // T1 — THE SALDO INPUT, Monday..yesterday only (today never counts, issue #438).
      getValidWorkedEntriesInRange(
        app.prisma,
        employeeScope,
        weekStart,
        new Date(yesterdayStr + "T00:00:00Z"),
      ),
      getActiveLeaveOverlapping(app.prisma, employeeScope, weekStart, weekEnd),
      getAbsencesOverlapping(app.prisma, employeeScope, weekStart, weekEnd),
      app.prisma.tenantConfig.findUnique({ where: { tenantId: employee.tenantId } }),
    ],
  );

  // Issues #1187 / #1189: the one shift read also covers the reference weeks before the first piece.
  const weekShifts = anyPieceShiftBased
    ? await getShiftsInRange(
        app.prisma,
        employeeScope,
        usualNettoReferenceRange(pieces[0]!.start).from,
        weekEnd,
      )
    : [];

  // T2 rows already project to WorkLocationEntry's shape (employeeId/date/startTime + the field
  // the resolver needs) — forwarded as-is, same pattern month-saldo.ts uses, so this file never
  // names that field itself (D-05 structural: Arbeitszeitkonto never interprets a salon).
  const employeeHolidaysMap = await holidaysAtWorkLocation(
    app.prisma,
    employee.tenantId,
    [employeeId],
    dateStrInTz(weekStart, tz),
    dateStrInTz(weekEnd, tz),
    weekWorkEntries,
  );
  const weekHolidayDateStrings = new Set<string>(employeeHolidaysMap.get(employeeId)?.keys() ?? []);

  const tenantCfg = tenantConfig
    ? {
        defaultBreakOver6h: tenantConfig.defaultBreakOver6h,
        defaultBreakOver9h: tenantConfig.defaultBreakOver9h,
        defaultWorkDays: tenantConfig.defaultWorkDays ?? undefined,
        vocationalSchoolMinutesPerDay: tenantConfig.vocationalSchoolMinutesPerDay ?? undefined,
        vocationalSchoolBlockMinutesPerWeek:
          tenantConfig.vocationalSchoolBlockMinutesPerWeek ?? undefined,
        bsSlotFirstLongDayMinutes: tenantConfig.bsSlotFirstLongDayMinutes ?? undefined,
        bsSlotSecondLongDayMinutes: tenantConfig.bsSlotSecondLongDayMinutes ?? undefined,
        bsSlotShortDayMinutes: tenantConfig.bsSlotShortDayMinutes ?? undefined,
        bsSlotBlockWeekMinutes: tenantConfig.bsSlotBlockWeekMinutes ?? undefined,
      }
    : null;

  const approvedLeaveInput = toCloseMonthApprovedLeave(weekLeave);
  const absencesInput = weekAbsences.map((ab) => ({
    startDate: ab.startDate,
    endDate: ab.endDate,
    type: ab.type,
    source: ab.source,
    halfDay: Boolean(ab.halfDay),
    unterrichtsMinutes: ab.unterrichtsMinutes ?? null,
  }));

  // Phase 76.31 (D-06) — BS slot overrides for each piece's own calendar month, and whether the
  // piece holds a school day (both decide the merge below, Issue #1196).
  const bsPieces = await Promise.all(
    pieceSchedules.map(async ({ piece, calMonthStart, schedule }) => {
      const bsSlots = await loadBsSlotOverrides(app.prisma, employeeId, calMonthStart);
      return {
        start: piece.start,
        end: piece.end,
        schedule,
        bsSlots,
        contractId: !isNoContractSchedule(schedule) && "id" in schedule ? schedule.id : null,
        bsSlotKey: JSON.stringify([
          bsSlots.employeeSlots,
          bsSlots.patternSlots,
          bsSlots.patternUnterrichtsMinutenByDow,
        ]),
        hasSchoolDay: absencesInput.some(
          (ab) =>
            ab.type === "VOCATIONAL_SCHOOL" &&
            dateStrInTz(ab.startDate, tz) <= piece.end &&
            dateStrInTz(ab.endDate, tz) >= piece.start,
        ),
      };
    }),
  );

  let weekSollMinutes = 0;
  let toDateSollMinutes = 0;
  let toDateWorkedMinutes = 0;
  let todaySollMinutes = 0;

  for (const segment of weekContractSegments(bsPieces)) {
    const { schedule } = segment.piece;
    const { employeeSlots, patternSlots, patternUnterrichtsMinutenByDow } = segment.piece.bsSlots;
    const segmentStartDate = new Date(segment.start + "T00:00:00Z");
    const segmentEndDate = new Date(segment.end + "T00:00:00Z");

    const segmentHolidays = new Set(
      [...weekHolidayDateStrings].filter((d) => d >= segment.start && d <= segment.end),
    );
    const segmentShifts = weekShifts
      .filter(
        (sh) =>
          dateStrInTz(sh.date, tz) >= segment.start && dateStrInTz(sh.date, tz) <= segment.end,
      )
      .map((sh) => ({ date: sh.date, startTime: sh.startTime, endTime: sh.endTime }));
    // Issues #1187 / #1189: everything before the segment - the core clips to its window.
    const segmentReferenceShifts = weekShifts
      .filter((sh) => dateStrInTz(sh.date, tz) < segment.start)
      .map((sh) => ({ date: sh.date, startTime: sh.startTime, endTime: sh.endTime }));

    const sharedPieceInput = {
      employeeId,
      monthStart: segmentStartDate,
      monthFirstDay: segmentStartDate,
      tz,
      carryOverIn: 0,
      schedule: schedule as Record<string, unknown>,
      hireDate: employee.hireDate,
      exitDate: employee.exitDate ?? null,
      isTimeTrackingExempt: false as const,
      breakOver6hOverride: employee.breakOver6hOverride ?? null,
      breakOver9hOverride: employee.breakOver9hOverride ?? null,
      birthDate: employee.birthDate ?? null, // Issue #1056
      companyDayRules: companyDayRulesOf(tenantConfig), // Issue #1191
      shifts: segmentShifts,
      referenceShifts: segmentReferenceShifts,
      approvedLeave: approvedLeaveInput,
      absences: absencesInput,
      tenantConfig: tenantCfg,
      employeeSlots,
      patternSlots,
      patternUnterrichtsMinutenByDow,
      // Issue #599: week progress reads Soll and Ist only; a correction moves no week figure.
      accountCorrections: [],
    };

    // Whole segment, no entries — the segment's own Soll (D-06: the WHOLE week's net Soll).
    const wholeSegmentResult = closeEmployeeMonth({
      ...sharedPieceInput,
      monthEnd: segmentEndDate,
      monthLastDay: segmentEndDate,
      entries: [],
      holidayDateStrings: segmentHolidays,
    });
    weekSollMinutes += wholeSegmentResult.expectedMinutes;

    // Issue #596 (#845): today's own Soll — the core on the one day, no entries (the
    // goal of the day, not its saldo; today still never counts towards the saldo, #438).
    // Issue #1188 (owner decision 22.12.2026): a SHIFT_BASED day goal is today's planned roster
    // netto after relief, not the contract average day of C_net; week Soll and the to-date pair
    // keep C_net. The segment merge (#1196) cannot move this value: the today window reads only
    // today's rows, and R and the half-day remainder read no reference shifts.
    if (todayStr >= segment.start && todayStr <= segment.end) {
      const todayResult = closeEmployeeMonth({
        ...sharedPieceInput,
        monthStart: todayDate,
        monthFirstDay: todayDate,
        monthEnd: todayDate,
        monthLastDay: todayDate,
        entries: [],
        holidayDateStrings: new Set([...segmentHolidays].filter((d) => d === todayStr)),
      });
      todaySollMinutes =
        String(schedule.type ?? "") === "SHIFT_BASED"
          ? todayResult.rosterGoalMinutes
          : todayResult.expectedMinutes;
    }

    // The segment clipped to <= yesterday, with its entries — to-date Soll and Ist (issue #438:
    // today never counts). A segment entirely after yesterday (a future segment of the current
    // week) contributes nothing to the to-date pair.
    if (segment.start > yesterdayStr) continue;
    const clippedEndStr = segment.end <= yesterdayStr ? segment.end : yesterdayStr;
    const clippedEndDate = new Date(clippedEndStr + "T00:00:00Z");
    const segmentEntries = toDateEntries
      .filter(
        (e) => dateStrInTz(e.date, tz) >= segment.start && dateStrInTz(e.date, tz) <= clippedEndStr,
      )
      .map((e) => ({
        date: e.date,
        startTime: e.startTime,
        endTime: e.endTime!,
        breakMinutes: e.breakMinutes,
      }));
    const clippedHolidays = new Set([...segmentHolidays].filter((d) => d <= clippedEndStr));

    const toDateResult = closeEmployeeMonth({
      ...sharedPieceInput,
      monthEnd: clippedEndDate,
      monthLastDay: clippedEndDate,
      entries: segmentEntries,
      holidayDateStrings: clippedHolidays,
    });
    toDateSollMinutes += toDateResult.expectedMinutes;
    toDateWorkedMinutes += toDateResult.workedMinutes;
  }

  return { weekSollMinutes, toDateSollMinutes, toDateWorkedMinutes, todaySollMinutes };
}

/**
 * The contract of a month, or {@link NO_CONTRACT_SCHEDULE} when none is valid at `monthEnd`.
 * `scheduleAt` is the instant the contract row itself is read at - the report and live paths use
 * the month's end, the close paths their historical mid-month convention; only the question
 * "is there a contract at all in this month" is always judged at `monthEnd`.
 */
export async function resolveMonthContract(
  app: FastifyInstance,
  employeeId: string,
  monthEnd: Date,
  scheduleAt: Date = monthEnd,
) {
  const anyContract = await app.prisma.workSchedule.findFirst({
    where: { employeeId, validFrom: { lte: monthEnd } },
    select: { id: true },
  });
  if (!anyContract) return NO_CONTRACT_SCHEDULE;
  return getEffectiveSchedule(app, employeeId, scheduleAt);
}
