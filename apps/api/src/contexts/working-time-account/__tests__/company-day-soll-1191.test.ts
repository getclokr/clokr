/**
 * Issue #1191 - the company rule for 24./31.12. in the saldo core: FULL_DAY_OFF reduces the Soll of
 * a usual workday like a statutory holiday, HALF_DAY by half, for every schedule type, once per day.
 *
 * DB-free: literal inputs into the real core, December 2026, Europe/Berlin. 2026-12-24 and
 * 2026-12-31 are Thursdays, 2026-12-25 is a Friday (statutory), December 2026 has 23 Mon-Fri days.
 * Every pinned number is derived from the rule in the comment next to it. Synthetic data only.
 */
import { describe, it, expect } from "vitest";
import { closeEmployeeMonth, type CloseMonthInput } from "../close-employee-month";
import { monthRangeUtc, monthDayBounds, calcLeaveAbsenceMinutesTz } from "../timezone";
import type { CompanyDayRules } from "../../platform";

const TZ = "Europe/Berlin";
const D = (s: string) => new Date(s + "T00:00:00Z");
const dec = (day: number) => `2026-12-${String(day).padStart(2, "0")}`;
/** The two statutory days of the fixture month that could matter (26.12. is a Saturday). */
const STATUTORY = [dec(25), dec(26)];

const rules = (
  christmasEveRule: string,
  newYearsEveRule = "NORMAL",
  holidayRulesValidFromYear: number | null = 2026,
): CompanyDayRules => ({ christmasEveRule, newYearsEveRule, holidayRulesValidFromYear });
const FULL = rules("FULL_DAY_OFF");
const HALF = rules("HALF_DAY");
const FULL_BOTH = rules("FULL_DAY_OFF", "FULL_DAY_OFF");
const HALF_BOTH = rules("HALF_DAY", "HALF_DAY");

const hours = (h: number, days: number[]) => ({
  sundayHours: days.includes(0) ? h : 0,
  mondayHours: days.includes(1) ? h : 0,
  tuesdayHours: days.includes(2) ? h : 0,
  wednesdayHours: days.includes(3) ? h : 0,
  thursdayHours: days.includes(4) ? h : 0,
  fridayHours: days.includes(5) ? h : 0,
  saturdayHours: days.includes(6) ? h : 0,
});
const MO_FR = [1, 2, 3, 4, 5];

const FIXED_40: Record<string, unknown> = {
  type: "FIXED_SCHEDULE",
  weeklyHours: 40,
  workDays: MO_FR,
  ...hours(8, MO_FR),
};
/** Thursday is not a contract day. */
const FIXED_NO_THU: Record<string, unknown> = {
  type: "FIXED_SCHEDULE",
  weeklyHours: 32,
  workDays: [1, 2, 3, 5],
  ...hours(8, [1, 2, 3, 5]),
};
const FLEX_40: Record<string, unknown> = {
  type: "FLEXTIME",
  weeklyHours: 40,
  workDays: MO_FR,
  ...hours(1, MO_FR),
};
const FLEX_30_NO_THU: Record<string, unknown> = {
  type: "FLEXTIME",
  weeklyHours: 30,
  workDays: [1, 2, 3, 5],
  ...hours(1, [1, 2, 3, 5]),
};
const MH_80: Record<string, unknown> = {
  type: "MONTHLY_HOURS",
  monthlyHours: 80,
  workDays: MO_FR,
};
/** 25 h / 4 contract days, Angabe Mo-Fr: contract average day 375, December Soll 20 x 375 = 7500. */
const SB: Record<string, unknown> = {
  type: "SHIFT_BASED",
  weeklyHours: 25,
  contractWorkDaysPerWeek: 4,
  workDays: MO_FR,
  usualWorkDays: MO_FR,
  ...hours(5, MO_FR),
};
const SB_DEC_SOLL = 7500;

type Overrides = Partial<CloseMonthInput> & {
  companyDayRules?: CompanyDayRules | null;
};

function input(
  schedule: Record<string, unknown>,
  holidays: string[],
  overrides: Overrides = {},
  window: { from?: string; to?: string } = {},
): CloseMonthInput {
  const { start: monthStart, end: monthEnd } = monthRangeUtc(2026, 12, TZ);
  const { firstDay, lastDay } = monthDayBounds(monthStart, monthEnd, TZ);
  return {
    employeeId: "emp-1191",
    tz: TZ,
    carryOverIn: 0,
    schedule,
    hireDate: D("2025-01-01"),
    exitDate: null,
    isTimeTrackingExempt: false,
    breakOver6hOverride: null,
    breakOver9hOverride: null,
    birthDate: null,
    entries: [],
    shifts: [],
    referenceShifts: [],
    approvedLeave: [],
    absences: [],
    holidayDateStrings: new Set<string>(holidays),
    accountCorrections: [],
    tenantConfig: {
      defaultBreakOver6h: 30,
      defaultBreakOver9h: 45,
      defaultWorkDays: MO_FR,
    },
    monthStart: window.from ? D(window.from) : monthStart,
    monthEnd: window.to ? D(window.to) : monthEnd,
    monthFirstDay: window.from ? D(window.from) : firstDay,
    monthLastDay: window.to ? D(window.to) : lastDay,
    ...overrides,
  };
}

const run = (
  schedule: Record<string, unknown>,
  holidays: string[],
  overrides: Overrides = {},
  window: { from?: string; to?: string } = {},
) => closeEmployeeMonth(input(schedule, holidays, overrides, window));
const soll = (schedule: Record<string, unknown>, holidays: string[], overrides: Overrides = {}) =>
  run(schedule, holidays, overrides).expectedMinutes;

const leave = (
  start: string,
  end: string,
  opts: { half?: boolean; basis?: "CONTRACT" | "ROSTER"; probe?: boolean } = {},
): CloseMonthInput["approvedLeave"][number] => ({
  startDate: D(start),
  endDate: D(end),
  halfDay: Boolean(opts.half),
  // `probe` marks the row as Überstundenausgleich: `overtimeCompensationMinutes` then reports
  // exactly what THIS row relieved, which makes the company half and the row half separable.
  isOvertimeCompensation: Boolean(opts.probe),
  creditBasis: opts.basis ?? "CONTRACT",
});
const sick = (start: string, end: string, half = false) =>
  leave(start, end, { half, basis: "ROSTER", probe: true });

const absence = (start: string, end: string, type = "OTHER", source = "MANUAL") => ({
  startDate: D(start),
  endDate: D(end),
  type,
  source,
  halfDay: false,
});
const shift = (date: string, startTime = "08:00", endTime = "12:00") => ({
  date: D(date),
  startTime,
  endTime,
});
/** The 13 Thursdays before December 2026, 08:00-16:30 = 510 gross - 30 break = 480 net. */
const THURSDAY_REFS = Array.from({ length: 13 }, (_, i) =>
  shift(
    new Date(D("2026-11-26").getTime() - i * 7 * 86_400_000).toISOString().slice(0, 10),
    "08:00",
    "16:30",
  ),
);
/** Monday, Tuesday and Wednesday of the 13 weeks before December: the roster never used Thursdays. */
const MON_TUE_WED_REFS = ["2026-11-23", "2026-11-24", "2026-11-25"].flatMap((day) =>
  Array.from({ length: 13 }, (_, i) =>
    shift(new Date(D(day).getTime() - i * 7 * 86_400_000).toISOString().slice(0, 10)),
  ),
);

describe("Issue #1191 - FIXED_SCHEDULE", () => {
  // 23 Mo-Fr days x 480 = 11040, minus the statutory 25.12. = 10560.
  it("reduces 24. and 31.12. like holidays (FULL) and by half (HALF)", () => {
    expect(soll(FIXED_40, STATUTORY)).toBe(10560);
    expect(soll(FIXED_40, STATUTORY, { companyDayRules: FULL_BOTH })).toBe(10560 - 960);
    expect(soll(FIXED_40, STATUTORY, { companyDayRules: HALF_BOTH })).toBe(10560 - 480);
  });

  it("has no effect before the valid-from year; a stored null means 2026", () => {
    expect(
      soll(FIXED_40, STATUTORY, { companyDayRules: rules("FULL_DAY_OFF", "FULL_DAY_OFF", 2027) }),
    ).toBe(10560);
    expect(
      soll(FIXED_40, STATUTORY, { companyDayRules: rules("FULL_DAY_OFF", "FULL_DAY_OFF", null) }),
    ).toBe(9600);
  });

  it("reduces nothing on a weekday the contract does not work", () => {
    // 18 Mo/Tu/We/Fr days x 480 = 8640, minus 25.12. (a Friday).
    expect(soll(FIXED_NO_THU, STATUTORY)).toBe(8160);
    expect(soll(FIXED_NO_THU, STATUTORY, { companyDayRules: FULL_BOTH })).toBe(8160);
    expect(soll(FIXED_NO_THU, STATUTORY, { companyDayRules: HALF_BOTH })).toBe(8160);
  });
});

describe("Issue #1191 - FLEXTIME", () => {
  it("takes the Ø-day (FULL 480, HALF 240 per date)", () => {
    expect(soll(FLEX_40, STATUTORY)).toBe(10560);
    expect(soll(FLEX_40, STATUTORY, { companyDayRules: FULL_BOTH })).toBe(9600);
    expect(soll(FLEX_40, STATUTORY, { companyDayRules: HALF_BOTH })).toBe(10080);
  });

  it("reduces nothing on a weekday the contract does not work", () => {
    // 18 days x 450 = 8100, minus 25.12.
    expect(soll(FLEX_30_NO_THU, STATUTORY, { companyDayRules: FULL })).toBe(7650);
    expect(soll(FLEX_30_NO_THU, STATUTORY, { companyDayRules: HALF })).toBe(7650);
  });
});

describe("Issue #1191 - MONTHLY_HOURS", () => {
  // 80 h = 4800 min over 23 workdays: one day = round(4800 / 23) = 209.
  it("FULL reduces like a holiday over the merged set", () => {
    expect(soll(MH_80, STATUTORY)).toBe(4800 - 209);
    // {24, 25, 31}: round(3 x 4800 / 23) = 626.
    expect(soll(MH_80, STATUTORY, { companyDayRules: FULL_BOTH })).toBe(4800 - 626);
  });

  it("HALF reduces half the one-day value per date (105)", () => {
    expect(soll(MH_80, STATUTORY, { companyDayRules: HALF_BOTH })).toBe(4800 - 209 - 105 - 105);
  });

  it("pure tracking (null monthlyHours) stays 0", () => {
    expect(soll({ ...MH_80, monthlyHours: null }, STATUTORY, { companyDayRules: HALF_BOTH })).toBe(
      0,
    );
  });
});

describe("Issue #1191 - SHIFT_BASED without roster evidence", () => {
  const relief = (r: ReturnType<typeof run>) => r.shiftLostTime.holidayReliefMinutes;

  it("FULL relieves the Ø-day 375, HALF 188, NORMAL nothing", () => {
    expect(relief(run(SB, []))).toBe(0);
    expect(run(SB, [], { companyDayRules: FULL }).expectedMinutes).toBe(SB_DEC_SOLL - 375);
    expect(relief(run(SB, [], { companyDayRules: FULL }))).toBe(375);
    expect(run(SB, [], { companyDayRules: HALF }).expectedMinutes).toBe(SB_DEC_SOLL - 188);
    expect(relief(run(SB, [], { companyDayRules: HALF }))).toBe(188);
  });

  it("an Angabe without Thursday relieves nothing", () => {
    const noThu = { ...SB, workDays: [1, 2, 3, 5], usualWorkDays: [1, 2, 3, 5] };
    // 18 Mo/Tu/We/Fr days x 375 = 6750, unchanged.
    expect(soll(noThu, [], { companyDayRules: FULL })).toBe(6750);
    expect(soll(noThu, [], { companyDayRules: HALF })).toBe(6750);
  });

  it("uses the usual Thursday netto of the reference weeks (480 / 240)", () => {
    expect(relief(run(SB, [], { companyDayRules: FULL, referenceShifts: THURSDAY_REFS }))).toBe(
      480,
    );
    expect(relief(run(SB, [], { companyDayRules: HALF, referenceShifts: THURSDAY_REFS }))).toBe(
      240,
    );
  });

  it("empty Angabe: a weekday the reference roster never used is not usual", () => {
    const noAngabe = { ...SB, usualWorkDays: [] };
    const over = { referenceShifts: MON_TUE_WED_REFS };
    expect(relief(run(noAngabe, [], { ...over, companyDayRules: FULL }))).toBe(0);
    expect(relief(run(noAngabe, [], { ...over, companyDayRules: HALF }))).toBe(0);
  });
});

describe("Issue #1191 - SHIFT_BASED with a planned shift 08:00-12:00 (240) on 24.12.", () => {
  const planned = { shifts: [shift(dec(24))] };

  it("FULL relieves the planned netto and drops the shift from R", () => {
    const r = run(SB, [], { ...planned, companyDayRules: FULL });
    expect(r.shiftLostTime.holidayReliefMinutes).toBe(240);
    expect(r.rosterGoalMinutes).toBe(0);
  });

  it("HALF ignores the planned shift for the value and keeps it in R", () => {
    const r = run(SB, [], { ...planned, companyDayRules: HALF });
    expect(r.shiftLostTime.holidayReliefMinutes).toBe(188);
    expect(r.rosterGoalMinutes).toBe(240);
  });

  it("the day goal of a window that is 24.12. only: FULL 0, HALF 240 (#1188)", () => {
    const window = { from: dec(24), to: dec(24) };
    expect(run(SB, [], { ...planned, companyDayRules: FULL }, window).rosterGoalMinutes).toBe(0);
    expect(run(SB, [], { ...planned, companyDayRules: HALF }, window).rosterGoalMinutes).toBe(240);
  });
});

describe("Issue #1191 - a statutory or manual holiday wins", () => {
  it("24.12. as a holiday under HALF_DAY gives the full value and no extra half", () => {
    const withEve = [dec(24), ...STATUTORY];
    expect(soll(FIXED_40, withEve, { companyDayRules: HALF })).toBe(soll(FIXED_40, withEve));
    expect(soll(FIXED_40, withEve, { companyDayRules: HALF })).toBe(11040 - 960);
    expect(run(SB, [dec(24)], { companyDayRules: HALF }).shiftLostTime.holidayReliefMinutes).toBe(
      375,
    );
  });
});

describe("Issue #1191 - a day reduces the Soll exactly once", () => {
  it("VACATION 21.-24.12. over a FULL date credits Mon-Wed only (1440 + company 480)", () => {
    const r = run(FIXED_40, STATUTORY, {
      companyDayRules: FULL,
      approvedLeave: [leave(dec(21), dec(24), { probe: true })],
    });
    expect(r.overtimeCompensationMinutes).toBe(1440);
    expect(r.expectedMinutes).toBe(10560 - 1440 - 480);
  });

  it("VACATION 21.-24.12. over a HALF date credits 1440 + the remaining half 240", () => {
    const r = run(FIXED_40, STATUTORY, {
      companyDayRules: HALF,
      approvedLeave: [leave(dec(21), dec(24), { probe: true })],
    });
    expect(r.overtimeCompensationMinutes).toBe(1440 + 240);
    expect(r.expectedMinutes).toBe(10560 - 1440 - 240 - 240);
  });

  it("a half-day vacation on a HALF 24.12. keeps its value 240", () => {
    const r = run(FIXED_40, STATUTORY, {
      companyDayRules: HALF,
      approvedLeave: [leave(dec(24), dec(24), { half: true, probe: true })],
    });
    expect(r.overtimeCompensationMinutes).toBe(240);
    expect(r.expectedMinutes).toBe(10560 - 240 - 240);
  });

  it("an Absence OTHER over a FULL or HALF 24.12. never double-counts", () => {
    const absences = [absence(dec(23), dec(24))];
    expect(soll(FIXED_40, STATUTORY, { companyDayRules: FULL, absences })).toBe(10560 - 960);
    expect(soll(FIXED_40, STATUTORY, { companyDayRules: HALF, absences })).toBe(10560 - 960);
    const only24 = [absence(dec(24), dec(24))];
    expect(soll(FIXED_40, STATUTORY, { companyDayRules: HALF, absences: only24 })).toBe(
      10560 - 480,
    );
    expect(soll(SB, [], { companyDayRules: FULL, absences: only24 })).toBe(SB_DEC_SOLL - 375);
    // company 188 + remaining half 375 - 188 = 187
    expect(soll(SB, [], { companyDayRules: HALF, absences: only24 })).toBe(SB_DEC_SOLL - 375);
  });

  it("SHIFT_BASED absence week with a per-week day cap never exceeds the week contract", () => {
    // workDays Mo-Sa with 4 contract days: the absence of the week is capped at 1500 on its own,
    // so the remaining half of the HALF date must not come on top of it.
    const sixDays = { ...SB, workDays: [1, 2, 3, 4, 5, 6] };
    const absences = [absence(dec(21), dec(26))];
    expect(soll(sixDays, [dec(25)], { companyDayRules: FULL, absences })).toBe(SB_DEC_SOLL - 1500);
    expect(soll(sixDays, [dec(25)], { companyDayRules: HALF, absences })).toBe(SB_DEC_SOLL - 1500);
  });
});

describe("Issue #1191 - SHIFT_BASED sick and vacation on a company date", () => {
  const relief = (r: ReturnType<typeof run>) => r.shiftLostTime.holidayReliefMinutes;
  const total = (r: ReturnType<typeof run>) => SB_DEC_SOLL - r.expectedMinutes;

  it("sick without a shift on a FULL date: company 375, the sick row nothing", () => {
    const r = run(SB, [], { companyDayRules: FULL, approvedLeave: [sick(dec(24), dec(24))] });
    expect(relief(r)).toBe(375);
    expect(r.overtimeCompensationMinutes).toBe(0);
    expect(total(r)).toBe(375);
  });

  it("sick without a shift on a HALF date is ONE day split: company 188 + sick 187", () => {
    const r = run(SB, [], { companyDayRules: HALF, approvedLeave: [sick(dec(24), dec(24))] });
    expect(relief(r)).toBe(188);
    expect(r.overtimeCompensationMinutes).toBe(187);
    expect(total(r)).toBe(375);
  });

  it("sick with a planned shift on a HALF date: company 188 + planned netto 240", () => {
    const r = run(SB, [], {
      companyDayRules: HALF,
      shifts: [shift(dec(24))],
      approvedLeave: [sick(dec(24), dec(24))],
    });
    expect(relief(r)).toBe(188);
    expect(r.overtimeCompensationMinutes).toBe(240);
    expect(total(r)).toBe(428);
  });

  it("a half-day sick row without a shift on a HALF date: company 188 + row 187", () => {
    const r = run(SB, [], {
      companyDayRules: HALF,
      approvedLeave: [sick(dec(24), dec(24), true)],
    });
    expect(relief(r)).toBe(188);
    expect(r.overtimeCompensationMinutes).toBe(187);
  });

  it("vacation 22.-24.12. (contract) + HALF: the 24.12. credit is the remaining half", () => {
    const r = run(SB, [], {
      companyDayRules: HALF,
      approvedLeave: [leave(dec(22), dec(24), { probe: true })],
    });
    // 375 + 375 + (375 - 188) = 937 for the row, company 188; together 1125 <= week 1500.
    expect(r.overtimeCompensationMinutes).toBe(937);
    expect(relief(r)).toBe(188);
    expect(total(r)).toBe(1125);
  });

  it.each([
    ["FULL", FULL],
    ["HALF", HALF],
  ] as const)(
    "sick Mon-Wed + %s 24.12. + holiday 25.12. stays at the week contract",
    (_n, rule) => {
      const r = run(SB, [dec(25)], {
        companyDayRules: rule,
        approvedLeave: [sick(dec(21), dec(23))],
      });
      // The week-part 21.-27.12. owes 1500: everything together relieves exactly that (C_net 0 there).
      expect(total(r)).toBe(1500);
    },
  );
});

describe("Issue #1191 - a half-day row on a half company date relieves only the remaining half", () => {
  // A day of 375 minutes: company Math.round(375 / 2) = 188, the row 375 - 188 = 187.
  const ODD_DAY: Record<string, unknown> = {
    type: "FIXED_SCHEDULE",
    weeklyHours: 31.25,
    workDays: MO_FR,
    ...hours(6.25, MO_FR),
  };
  const halfRow = leave(dec(24), dec(24), { half: true, probe: true });
  const halfAbsence = { ...absence(dec(24), dec(24)), halfDay: true };

  it.each([
    ["FIXED", ODD_DAY, 375, 188],
    ["FLEXTIME", { ...FLEX_40, weeklyHours: 31.25 }, 375, 188],
    ["MONTHLY_HOURS", MH_80, 209, 105],
    ["SHIFT_BASED", SB, 375, 188],
  ] as const)(
    "%s: a half-day leave row and the company half are one day",
    (_n, s, day, company) => {
      const before = run(s, [], {}).expectedMinutes;
      const r = run(s, [], { companyDayRules: HALF, approvedLeave: [halfRow] });
      expect(r.overtimeCompensationMinutes).toBe(day - company);
      expect(before - r.expectedMinutes).toBe(day);
    },
  );

  it.each([
    ["FIXED", ODD_DAY, 375],
    ["MONTHLY_HOURS", MH_80, 209],
    ["SHIFT_BASED", SB, 375],
  ] as const)("%s: a half-day Absence row and the company half are one day", (_n, s, day) => {
    const r = run(s, [], { companyDayRules: HALF, absences: [halfAbsence] });
    expect(run(s, [], {}).expectedMinutes - r.expectedMinutes).toBe(day);
  });

  it("without a company date a half-day row keeps its value", () => {
    const r = run(ODD_DAY, [], { approvedLeave: [halfRow] });
    expect(r.overtimeCompensationMinutes).toBe(188);
  });
});

describe("Issue #1191 - Berufsschule keeps its priority", () => {
  const bs = [absence(dec(24), dec(24), "VOCATIONAL_SCHOOL", "PATTERN")];

  it.each([
    ["FIXED", FIXED_40],
    ["SHIFT_BASED", SB],
  ] as const)("%s: no company relief on a HALF Berufsschultag", (_n, schedule) => {
    expect(run(schedule, STATUTORY, { companyDayRules: HALF, absences: bs })).toEqual(
      run(schedule, STATUTORY, { absences: bs }),
    );
  });

  it.each([
    ["FIXED", FIXED_40],
    ["FLEXTIME", FLEX_40],
    ["MONTHLY_HOURS", MH_80],
    ["SHIFT_BASED", SB],
  ] as const)("%s: a FULL Berufsschultag behaves like a holiday", (_n, schedule) => {
    expect(run(schedule, STATUTORY, { companyDayRules: FULL, absences: bs })).toEqual(
      run(schedule, [dec(24), ...STATUTORY], { absences: bs }),
    );
  });
});

describe("Issue #1191 - missing days", () => {
  it("a FULL date without entry is not a gap, a HALF date still is", () => {
    const gapDates = (rule: CompanyDayRules) =>
      run(FIXED_40, STATUTORY, { companyDayRules: rule }).gaps.map((g) => g.date);
    expect(gapDates(rules("NORMAL"))).toContain(dec(24));
    expect(gapDates(FULL)).not.toContain(dec(24));
    expect(gapDates(HALF)).toContain(dec(24));
  });
});

describe("Issue #1191 - calcLeaveAbsenceMinutesTz halfReliefDates", () => {
  const range = [D(dec(21)), D(dec(24))] as const;
  const call = (
    schedule: Record<string, unknown>,
    opts?: Parameters<typeof calcLeaveAbsenceMinutesTz>[4],
    r: readonly [Date, Date] = range,
  ) => calcLeaveAbsenceMinutesTz(schedule, r[0], r[1], TZ, opts);
  const half24 = new Set([dec(24)]);

  it("is byte-identical when the option is absent or empty", () => {
    for (const schedule of [FIXED_40, FLEX_40, MH_80, SB]) {
      expect(call(schedule, { halfReliefDates: new Set() })).toBe(call(schedule));
    }
  });

  it("counts the remaining half of a date", () => {
    expect(call(FIXED_40, { halfReliefDates: half24 })).toBe(1440 + 240);
    expect(call(FLEX_40, { halfReliefDates: half24 })).toBe(1440 + 240);
    // 23.-24.12. monthly: one day 209 + remaining 209 - 105 = 104.
    expect(call(MH_80, { halfReliefDates: half24 }, [D(dec(23)), D(dec(24))])).toBe(313);
  });

  it("leaves a half-day row unchanged where the day value is even", () => {
    expect(call(FIXED_40, { halfDay: true, halfReliefDates: half24 })).toBe(
      call(FIXED_40, { halfDay: true }),
    );
  });

  it("skips a half date already excluded", () => {
    expect(call(FIXED_40, { halfReliefDates: half24, excludeHolidays: new Set([dec(24)]) })).toBe(
      1440,
    );
  });
});

describe("Issue #1191 - control: no rules changes nothing", () => {
  it.each([
    ["FIXED", FIXED_40, 10560],
    ["FLEXTIME", FLEX_40, 10560],
    ["MONTHLY_HOURS", MH_80, 4591],
    ["SHIFT_BASED", SB, 7500 - 375],
  ] as const)("%s", (_n, schedule, expected) => {
    const without = run(schedule, STATUTORY);
    expect(without.expectedMinutes).toBe(expected);
    expect(run(schedule, STATUTORY, { companyDayRules: null })).toEqual(without);
    expect(run(schedule, STATUTORY, { companyDayRules: rules("NORMAL") })).toEqual(without);
  });
});
