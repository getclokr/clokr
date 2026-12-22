/**
 * close-employee-month-roster-goal-1188.test.ts
 *
 * Issue #1188 (owner decision 22.12.2026): `closeEmployeeMonth().rosterGoalMinutes` is the planned
 * roster netto a SHIFT_BASED person still owes inside the window after relief - the source of the
 * clock's day goal. A day covered only by one half-day row keeps half the planned netto; a holiday,
 * a Berufsschule date, a full-day row or two half-day rows on the same date leave nothing.
 *
 * Pure core, literal inputs (November 2026). Synthetic data only.
 */
import { describe, it, expect } from "vitest";
import {
  closeEmployeeMonth,
  toCloseMonthApprovedLeave,
  type CloseMonthInput,
} from "../close-employee-month";
import { monthRangeUtc, monthDayBounds } from "../timezone";

const TZ = "Europe/Berlin";
const { start: NOV_START, end: NOV_END } = monthRangeUtc(2026, 11, TZ);
const { firstDay: NOV_FIRST, lastDay: NOV_LAST } = monthDayBounds(NOV_START, NOV_END, TZ);

const D = (s: string) => new Date(s + "T00:00:00Z");
const nov = (day: number) => `2026-11-${String(day).padStart(2, "0")}`;

/** SHIFT_BASED 25 h, 4 contract days Mo/Di/Mi/Fr. */
const SHIFT_SCHEDULE: Record<string, unknown> = {
  type: "SHIFT_BASED",
  weeklyHours: 25,
  contractWorkDaysPerWeek: 4,
  workDays: [1, 2, 3, 5],
  usualWorkDays: [1, 2, 3, 5],
  mondayHours: 6.25,
  tuesdayHours: 6.25,
  wednesdayHours: 6.25,
  thursdayHours: 0,
  fridayHours: 6.25,
  saturdayHours: 0,
  sundayHours: 0,
};

const vacation = (day: number, halfDay: boolean) => ({
  startDate: D(nov(day)),
  endDate: D(nov(day)),
  halfDay,
  leaveType: { code: "VACATION" },
});

const absence = (day: number, type: "VOCATIONAL_SCHOOL" | "OTHER", halfDay: boolean) => ({
  startDate: D(nov(day)),
  endDate: D(nov(day)),
  type,
  source: "MANUAL",
  halfDay,
  unterrichtsMinutes: null,
});

/** 08:00-17:00 = 540 min brutto, 30 min break -> 510 netto. */
const SHIFT_DAYS = [2, 3, 4, 6, 10, 11, 12];

function buildInput(overrides: Partial<CloseMonthInput> = {}): CloseMonthInput {
  return {
    employeeId: "x",
    monthStart: NOV_START,
    monthEnd: NOV_END,
    monthFirstDay: NOV_FIRST,
    monthLastDay: NOV_LAST,
    tz: TZ,
    carryOverIn: 0,
    schedule: SHIFT_SCHEDULE,
    hireDate: D("2025-01-01"),
    exitDate: null,
    isTimeTrackingExempt: false,
    breakOver6hOverride: null,
    breakOver9hOverride: null,
    birthDate: null,
    entries: [],
    shifts: SHIFT_DAYS.map((day) => ({ date: D(nov(day)), startTime: "08:00", endTime: "17:00" })),
    approvedLeave: toCloseMonthApprovedLeave([
      vacation(3, false),
      vacation(4, true),
      vacation(10, true),
      vacation(11, true),
      vacation(12, true),
    ]),
    absences: [
      absence(6, "VOCATIONAL_SCHOOL", true),
      absence(11, "OTHER", true), // second half of a day that already carries a half-day request
      absence(12, "OTHER", false), // a full-day row wins over the half-day request
    ],
    holidayDateStrings: new Set([nov(10)]),
    tenantConfig: { defaultBreakOver6h: 30, defaultBreakOver9h: 45 },
    ...overrides,
  };
}

const goal = (overrides: Partial<CloseMonthInput> = {}) =>
  closeEmployeeMonth(buildInput(overrides)).rosterGoalMinutes;

describe("Issue #1188 - rosterGoalMinutes (pure core)", () => {
  it("adds half the netto of a half-day-only day to the uncovered planned netto", () => {
    // 2.11. uncovered 510, 4.11. half day 255; full day, Berufsschule, holiday, two halves and
    // half + full contribute nothing
    expect(goal()).toBe(765);
  });

  it("is 0 for a schedule that is not SHIFT_BASED", () => {
    expect(goal({ schedule: { ...SHIFT_SCHEDULE, type: "FIXED_WEEKLY" } })).toBe(0);
  });

  it("is 0 for a no-contract schedule", () => {
    expect(goal({ schedule: { ...SHIFT_SCHEDULE, noContract: true } })).toBe(0);
  });

  it("is 0 when the person left before the month", () => {
    expect(goal({ exitDate: D("2026-10-31") })).toBe(0);
  });
});
