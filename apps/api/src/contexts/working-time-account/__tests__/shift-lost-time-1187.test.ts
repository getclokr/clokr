/**
 * shift-lost-time-1187.test.ts
 *
 * Issues #1187 and #1189 - for SHIFT_BASED a holiday at the work location (§ 2 Abs. 1 EFZG) and an
 * unplanned sick day (§ 4 Abs. 1 EFZG, Ausfallprinzip) relieve the LOST working time, by one
 * ranking: the planned shift netto of the day, else the mean planned netto of the same weekday in
 * the 13 preceding weeks, else the contract average day. A day still reduces the Soll exactly once,
 * and holiday plus absences never exceed the week's contract Soll.
 *
 * DB-free: literal inputs into the real saldo core. December 2026, Europe/Berlin, SHIFT_BASED
 * 25 h / 4 contract days, usual workdays Mon Tue Wed Fri (contract average day 375). The week
 * 21.-27.12.2026 lies wholly in December, its contract Soll is 1500. Synthetic data only.
 */
import { describe, it, expect } from "vitest";
import {
  bsDayPriority,
  closeEmployeeMonth,
  rosterPlannedNettoByDate,
  shiftBasedLeaveRelief,
  toCloseMonthApprovedLeave,
  type CloseMonthInput,
} from "../close-employee-month";
import {
  shiftBasedLostDayMinutes,
  usualNettoReferenceRange,
  USUAL_NETTO_LOOKBACK_WEEKS,
} from "../shift-based-leave-credit";
import { monthRangeUtc, monthDayBounds, calcLeaveAbsenceMinutesTz } from "../timezone";

const TZ = "Europe/Berlin";
const { start: DEC_START, end: DEC_END } = monthRangeUtc(2026, 12, TZ);
const { firstDay: DEC_FIRST, lastDay: DEC_LAST } = monthDayBounds(DEC_START, DEC_END, TZ);

const D = (s: string) => new Date(s + "T00:00:00Z");
const dec = (day: number) => `2026-12-${String(day).padStart(2, "0")}`;

/** 25 h / 4 days, usual workdays Mon Tue Wed Fri: average day 375. */
const SB_25: Record<string, unknown> = {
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
/** The same contract without a recorded Angabe. */
const SB_25_NO_ANGABE: Record<string, unknown> = { ...SB_25, usualWorkDays: [] };

/** Contract Soll of December 2026 without any relief: 18 usual days x 375. */
const DEC_SOLL = 6750;

type Shift = { date: string; start: string; end: string };
type Work = { date: string; start: string; end: string; brk: number };
type Leave = { s: string; e: string; code?: string; half?: boolean };
type Abs = { s: string; e?: string; type: string; source?: string };

/** 08:00-16:30 = 510 brutto, 30 min break -> 480 netto. */
const N480 = (date: string): Shift => ({ date, start: "08:00", end: "16:30" });
/** 09:00-13:00 = 240 netto, no break. */
const N240 = (date: string): Shift => ({ date, start: "09:00", end: "13:00" });
/** 09:00-14:00 = 300 netto, no break. */
const N300 = (date: string): Shift => ({ date, start: "09:00", end: "14:00" });
/** 09:00-15:45 = 405 brutto, 30 min break -> 375 netto, the contract average day. */
const N375 = (date: string): Shift => ({ date, start: "09:00", end: "15:45" });
/** 06:00-21:45 = 945 brutto, 45 min break -> 900 netto. */
const N900 = (date: string): Shift => ({ date, start: "06:00", end: "21:45" });

/** Reference rows of the weeks before December (November 2026). */
const FRIDAYS = ["2026-11-13", "2026-11-20", "2026-11-27"];
const MONDAYS = ["2026-11-16", "2026-11-23", "2026-11-30"];
const TUESDAYS = ["2026-11-10", "2026-11-17", "2026-11-24"];
const WEDNESDAYS = ["2026-11-11", "2026-11-18", "2026-11-25"];

const ADULT = { breakOver6hOverride: null, breakOver9hOverride: null, birthDate: null };
const TENANT_BREAK = { defaultBreakOver6h: 30, defaultBreakOver9h: 45 };

const shiftRows = (shifts: Shift[]) =>
  shifts.map((sh) => ({ date: D(sh.date), startTime: sh.start, endTime: sh.end }));

const leaveRows = (leave: Leave[]) =>
  toCloseMonthApprovedLeave(
    leave.map((l) => ({
      startDate: D(l.s),
      endDate: D(l.e),
      halfDay: Boolean(l.half),
      leaveType: { code: l.code ?? "SICK" },
    })),
  );

const absenceRows = (absences: Abs[]) =>
  absences.map((a) => ({
    startDate: D(a.s),
    endDate: D(a.e ?? a.s),
    type: a.type,
    source: a.source ?? "MANUAL",
    halfDay: false,
  }));

type Setup = {
  schedule?: Record<string, unknown>;
  leave?: Leave[];
  absences?: Abs[];
  shifts?: Shift[];
  refs?: Shift[];
  holidays?: string[];
  works?: Work[];
};

function run(setup: Setup, overrides: Partial<CloseMonthInput> = {}) {
  return closeEmployeeMonth({
    employeeId: "x",
    monthStart: DEC_START,
    monthEnd: DEC_END,
    monthFirstDay: DEC_FIRST,
    monthLastDay: DEC_LAST,
    tz: TZ,
    carryOverIn: 0,
    schedule: setup.schedule ?? SB_25,
    hireDate: D("2025-01-01"),
    exitDate: null,
    isTimeTrackingExempt: false,
    breakOver6hOverride: null,
    breakOver9hOverride: null,
    entries: (setup.works ?? []).map((w) => ({
      date: D(w.date),
      startTime: new Date(`${w.date}T${w.start}:00Z`),
      endTime: new Date(`${w.date}T${w.end}:00Z`),
      breakMinutes: w.brk,
    })),
    shifts: shiftRows(setup.shifts ?? []),
    referenceShifts: shiftRows(setup.refs ?? []),
    approvedLeave: leaveRows(setup.leave ?? []),
    absences: absenceRows(setup.absences ?? []),
    holidayDateStrings: new Set(setup.holidays ?? []),
    tenantConfig: { defaultBreakOver6h: 30, defaultBreakOver9h: 45 },
    ...overrides,
  });
}

/** What holidays, leave and absences take off the December contract Soll (no Berufsschule). */
const monthRelief = (setup: Setup): number => DEC_SOLL - run(setup).expectedMinutes;

/** The relief kernel over the week 21.-27.12., the way the core calls it. */
function weekRelief(setup: Setup) {
  const from = dec(21);
  const to = dec(27);
  const all = [...(setup.refs ?? []), ...(setup.shifts ?? [])];
  const referenceNettoByDate = rosterPlannedNettoByDate(
    shiftRows(all),
    ADULT,
    TENANT_BREAK,
    usualNettoReferenceRange(from).fromStr,
    to,
    TZ,
  );
  const plannedNettoByDate = new Map(
    [...referenceNettoByDate].filter(([dateStr]) => dateStr >= from),
  );
  const claimed = new Set<string>();
  const bsDates = new Set(
    (setup.absences ?? []).filter((a) => a.type === "VOCATIONAL_SCHOOL").map((a) => a.s),
  );
  const result = shiftBasedLeaveRelief({
    approvedLeave: leaveRows(setup.leave ?? []),
    schedule: setup.schedule ?? SB_25,
    defaultWorkDays: null,
    rangeStart: D(from),
    rangeEnd: D(to),
    tz: TZ,
    plannedNettoByDate,
    referenceNettoByDate,
    holidayDateStrings: new Set(setup.holidays ?? []),
    halfCompanyDateStrings: new Set(),
    absences: absenceRows(setup.absences ?? []),
    bsPriority: bsDayPriority(bsDates, TZ),
    claimed,
  });
  return { ...result, claimed };
}

describe("Issues #1187/#1189 - the one lost-time ranking", () => {
  /** No Angabe unless a case names one; 25.12.2026 is a Friday. */
  const base = { contractAverageDayMinutes: 375, usualWorkDays: [] as number[] };
  const fridays = (values: number[]) =>
    new Map(values.map((v, i) => [minusWeeks(dec(25), i + 1), v]));
  function minusWeeks(dateStr: string, weeks: number): string {
    return new Date(D(dateStr).getTime() - weeks * 7 * 86_400_000).toISOString().slice(0, 10);
  }

  it("rank 1: the planned netto of the date wins over every reference week", () => {
    expect(
      shiftBasedLostDayMinutes({
        ...base,
        dateStr: dec(25),
        plannedNettoByDate: new Map([[dec(25), 390]]),
        referenceNettoByDate: fridays([480, 480]),
      }),
    ).toBe(390);
  });

  it("rank 2: the mean of the same weekday over the weeks that have one, unrounded", () => {
    expect(USUAL_NETTO_LOOKBACK_WEEKS).toBe(13);
    expect(
      shiftBasedLostDayMinutes({
        ...base,
        dateStr: dec(25),
        plannedNettoByDate: new Map(),
        referenceNettoByDate: fridays([480, 480, 480, 480, 480, 300, 300]),
      }),
    ).toBeCloseTo(3000 / 7, 10);
  });

  it("rank 3: no reference week gives the contract average day", () => {
    expect(
      shiftBasedLostDayMinutes({
        ...base,
        dateStr: dec(25),
        plannedNettoByDate: new Map(),
        referenceNettoByDate: new Map(),
      }),
    ).toBe(375);
  });

  it("a roster in the window without that weekday: not a usual day, 0", () => {
    // Thursday 17.12. proves a roster; no Friday in the 13 weeks, the 14th is outside them.
    expect(
      shiftBasedLostDayMinutes({
        ...base,
        dateStr: dec(25),
        plannedNettoByDate: new Map(),
        referenceNettoByDate: new Map([
          [dec(17), 480],
          [minusWeeks(dec(25), 14), 480],
        ]),
      }),
    ).toBe(0);
  });

  it("with an Angabe that names the weekday the roster narrows nothing: the average day", () => {
    expect(
      shiftBasedLostDayMinutes({
        ...base,
        usualWorkDays: [1, 2, 3, 5],
        dateStr: dec(25),
        plannedNettoByDate: new Map(),
        referenceNettoByDate: new Map([[dec(17), 480]]),
      }),
    ).toBe(375);
  });

  it("with an Angabe that omits the weekday it is 0, whatever the reference weeks hold", () => {
    expect(
      shiftBasedLostDayMinutes({
        ...base,
        usualWorkDays: [1, 2, 3, 4],
        dateStr: dec(25),
        plannedNettoByDate: new Map(),
        referenceNettoByDate: fridays([480, 480]),
      }),
    ).toBe(0);
  });

  it("a planned shift counts on a weekday the Angabe omits", () => {
    expect(
      shiftBasedLostDayMinutes({
        ...base,
        usualWorkDays: [1, 2, 3, 4],
        dateStr: dec(25),
        plannedNettoByDate: new Map([[dec(25), 390]]),
        referenceNettoByDate: new Map(),
      }),
    ).toBe(390);
  });

  it("a shift earlier in the day's own week is no evidence: the average day", () => {
    // Monday 21.12. lies in the week of Friday 25.12.: it says nothing about Fridays.
    expect(
      shiftBasedLostDayMinutes({
        ...base,
        dateStr: dec(25),
        plannedNettoByDate: new Map(),
        referenceNettoByDate: new Map([[dec(21), 480]]),
      }),
    ).toBe(375);
  });

  it("a shift before the 13 weeks is no evidence: the average day", () => {
    expect(
      shiftBasedLostDayMinutes({
        ...base,
        dateStr: dec(25),
        plannedNettoByDate: new Map(),
        referenceNettoByDate: new Map([[minusWeeks(dec(25), 14), 480]]),
      }),
    ).toBe(375);
  });

  it("the window is the 91 days before the first day, as strings and as @db.Date bounds", () => {
    expect(usualNettoReferenceRange("2026-12-01")).toEqual({
      fromStr: "2026-09-01",
      toStr: "2026-11-30",
      from: D("2026-09-01"),
      to: D("2026-11-30"),
    });
  });
});

describe("Issue #1187 - a holiday on a usual day relieves the lost time (pure core)", () => {
  it("fixture guard: the December contract Soll is 6750", () => {
    expect(run({}).expectedMinutes).toBe(DEC_SOLL);
  });

  it("Friday with a usual Friday netto of 480 relieves 480", () => {
    expect(monthRelief({ holidays: [dec(25)], refs: FRIDAYS.map(N480) })).toBe(480);
  });

  it("a Tuesday holiday with a usual Tuesday netto of 240 relieves 240", () => {
    expect(monthRelief({ holidays: [dec(22)], refs: TUESDAYS.map(N240) })).toBe(240);
  });

  it("without reference weeks it relieves the contract average day", () => {
    expect(monthRelief({ holidays: [dec(25)] })).toBe(375);
  });

  it("a planned shift on the holiday relieves its netto", () => {
    const shift = { date: dec(25), start: "08:00", end: "15:00" };
    const netto = rosterPlannedNettoByDate(
      shiftRows([shift]),
      ADULT,
      TENANT_BREAK,
      dec(25),
      dec(25),
      TZ,
    ).get(dec(25));
    expect(netto).toBe(390);
    expect(monthRelief({ holidays: [dec(25)], shifts: [shift], refs: FRIDAYS.map(N480) })).toBe(
      390,
    );
  });

  it("a holiday on a non-usual day without a shift relieves nothing and claims nothing", () => {
    expect(monthRelief({ holidays: [dec(26)] })).toBe(0);
    const r = weekRelief({ holidays: [dec(26)] });
    expect(r.holidayMinutes).toBe(0);
    expect(r.claimed.has(dec(26))).toBe(false);
  });

  it("without an Angabe every weekday but Sunday is a candidate", () => {
    expect(monthRelief({ schedule: SB_25_NO_ANGABE, holidays: [dec(24)] })).toBe(375);
    expect(monthRelief({ schedule: SB_25_NO_ANGABE, holidays: [dec(27)] })).toBe(0);
  });

  it("inside a vacation the holiday counts once and the vacation days stay", () => {
    const setup: Setup = {
      leave: [{ s: dec(21), e: dec(25), code: "VACATION" }],
      holidays: [dec(25)],
      refs: FRIDAYS.map(N480),
    };
    const r = weekRelief(setup);
    expect(r.creditMinutes).toBe(1125);
    expect(r.holidayMinutes).toBe(375);
    expect(monthRelief(setup)).toBe(1500);
  });

  it("inside a sick leave without shifts the holiday counts once, the sick days by weekday", () => {
    const setup: Setup = {
      leave: [{ s: dec(21), e: dec(25) }],
      holidays: [dec(25)],
      refs: [
        ...MONDAYS.map(N240),
        ...TUESDAYS.map(N240),
        ...WEDNESDAYS.map(N240),
        ...FRIDAYS.map(N480),
      ],
    };
    const r = weekRelief(setup);
    expect(r.creditMinutes).toBe(720);
    expect(r.holidayMinutes).toBe(480);
    expect(monthRelief(setup)).toBe(1200);
  });

  it("an absence row over the holiday does not credit the holiday date a second time", () => {
    const setup: Setup = {
      absences: [{ s: dec(21), e: dec(25), type: "OTHER" }],
      holidays: [dec(25)],
      refs: FRIDAYS.map(N300),
    };
    // Mon-Wed 3 x 375 from the absence, Friday 300 from the holiday.
    expect(monthRelief(setup)).toBe(1425);
  });

  it("two holidays plus sick days never relieve more than the week's contract Soll", () => {
    const setup: Setup = {
      leave: [{ s: dec(22), e: dec(23) }],
      holidays: [dec(21), dec(25)],
      refs: [
        ...MONDAYS.map(N900),
        ...TUESDAYS.map(N375),
        ...WEDNESDAYS.map(N375),
        ...FRIDAYS.map(N900),
      ],
    };
    // 900 + 900 + 375 + 375 scaled into 1500: 529 per holiday date, 441 for the sick row (the
    // rounding per date and per row leaves 1 minute of the room).
    const r = weekRelief(setup);
    expect(r.holidayMinutes).toBe(1058);
    expect(r.creditMinutes).toBe(441);
    expect(monthRelief(setup)).toBe(1499);
  });

  it("absence plus long-day holiday: the holiday takes the room that is left (375)", () => {
    const setup: Setup = {
      absences: [{ s: dec(21), e: dec(23), type: "OTHER" }],
      holidays: [dec(25)],
      refs: FRIDAYS.map(N480),
    };
    const r = weekRelief(setup);
    expect(r.holidayMinutes).toBe(375);
    expect(monthRelief(setup)).toBe(1500);
    // The cap view of the absence row equals what the booking loop credits.
    const booked = calcLeaveAbsenceMinutesTz(SB_25, D(dec(21)), D(dec(23)), TZ);
    expect(booked).toBe(1125);
    expect(1500 - r.holidayMinutes).toBe(booked);
  });

  it("Berufsschule plus sick plus holiday: the school day keeps its share, the rest gives way", () => {
    const bs: Abs = { s: dec(22), type: "VOCATIONAL_SCHOOL", source: "PATTERN" };
    const setup: Setup = {
      absences: [bs],
      leave: [
        { s: dec(21), e: dec(21) },
        { s: dec(23), e: dec(23) },
      ],
      holidays: [dec(25)],
      refs: [...MONDAYS.map(N480), ...WEDNESDAYS.map(N480), ...FRIDAYS.map(N480)],
    };
    const r = weekRelief(setup);
    expect(r.creditMinutes).toBe(750);
    expect(r.holidayMinutes).toBe(375);
    const schoolOnly = run({ absences: [bs] }).expectedMinutes;
    // contract - 1125 (sick + holiday) - 375 (school share) + the school credit
    expect(run(setup).expectedMinutes).toBe(schoolOnly - 1125);
  });

  it("a school day with a planned shift and a sick row enters the room only once", () => {
    const bs: Abs = { s: dec(22), type: "VOCATIONAL_SCHOOL", source: "PATTERN" };
    const setup: Setup = {
      absences: [bs],
      leave: [{ s: dec(21), e: dec(22) }],
      shifts: [N480(dec(22))],
      holidays: [dec(25)],
      refs: [...MONDAYS.map(N375), ...FRIDAYS.map(N900)],
    };
    // Room = 1500 - 375 (school share). Sick Monday 375 and holiday 900 are scaled to 1125.
    const r = weekRelief(setup);
    expect(r.holidayMinutes).toBe(794);
    expect(r.creditMinutes).toBe(331);
    expect(run(setup).expectedMinutes).toBe(5625);
  });

  it("planned sick netto stays uncapped; the holiday gets 0 and is still claimed", () => {
    const setup: Setup = {
      leave: [{ s: dec(21), e: dec(24) }],
      shifts: [N480(dec(21)), N480(dec(22)), N480(dec(23)), N480(dec(24))],
      holidays: [dec(25)],
    };
    const r = weekRelief(setup);
    expect(r.creditMinutes).toBe(1920);
    expect(r.holidayMinutes).toBe(0);
    expect(r.claimed.has(dec(25))).toBe(true);
    expect(monthRelief(setup)).toBe(1920);
  });

  it("a worked holiday keeps the relief and counts the work on top of the reduced Soll", () => {
    const workDays = [1, 2, 4, 7, 8, 9, 11, 14, 15, 16, 18, 21, 22, 25];
    const result = run({
      shifts: [N480(dec(25))],
      holidays: [dec(25)],
      works: workDays.map((d) => ({ date: dec(d), start: "08:00", end: "16:30", brk: 30 })),
    });
    expect(result.expectedMinutes).toBe(DEC_SOLL - 480);
    expect(result.workedMinutes).toBe(14 * 480);
    expect(result.rosterGoalMinutes).toBe(0);
    expect(result.balanceMinutes).toBe(14 * 480 - (DEC_SOLL - 480));
  });

  it("a Berufsschultag on a holiday date keeps its priority: no holiday relief", () => {
    const bs: Abs = { s: dec(25), type: "VOCATIONAL_SCHOOL", source: "PATTERN" };
    const setup: Setup = { absences: [bs], holidays: [dec(25)], refs: FRIDAYS.map(N480) };
    expect(weekRelief(setup).holidayMinutes).toBe(0);
    expect(run(setup).expectedMinutes).toBe(run({ absences: [bs] }).expectedMinutes);
  });
});

describe("Issues #1187/#1189 - the roster of the reference weeks proves the usual days", () => {
  /** Monday to Friday of the last three November weeks, 480 netto each. */
  const weekdayRefs = [
    ...MONDAYS,
    ...TUESDAYS,
    ...WEDNESDAYS,
    ...["2026-11-12", "2026-11-19", "2026-11-26"],
    ...FRIDAYS,
  ].map(N480);

  it("never planned on Saturdays: the Saturday holiday relieves 0, the Friday one the mean", () => {
    const setup: Setup = {
      schedule: SB_25_NO_ANGABE,
      holidays: [dec(25), dec(26)],
      refs: weekdayRefs,
    };
    const r = weekRelief(setup);
    expect(r.holidayReliefByDate.get(dec(25))).toBe(480);
    expect(r.holidayReliefByDate.has(dec(26))).toBe(false);
    expect(r.claimed.has(dec(26))).toBe(false);
    expect(monthRelief(setup)).toBe(480);
  });

  it("no reference shift at all and no Angabe: the average day", () => {
    expect(monthRelief({ schedule: SB_25_NO_ANGABE, holidays: [dec(26)] })).toBe(375);
  });

  it("sick without a shift on a never-planned weekday: the Angabe decides, else 0", () => {
    // The reference weeks hold Tuesday shifts only. Friday is in the Angabe: the average day.
    const setup: Setup = {
      leave: [{ s: dec(25), e: dec(25) }],
      refs: TUESDAYS.map(N240),
    };
    expect(monthRelief(setup)).toBe(375);
    expect(monthRelief({ ...setup, schedule: SB_25_NO_ANGABE })).toBe(0);
  });

  it("measured case: Friday of the Angabe, roster Monday to Wednesday only, week Soll 1125", () => {
    const setup: Setup = {
      holidays: [dec(25)],
      refs: [...MONDAYS, ...TUESDAYS, ...WEDNESDAYS].map(N480),
    };
    const r = weekRelief(setup);
    expect(r.holidayMinutes).toBe(375);
    expect(1500 - r.creditMinutes - r.holidayMinutes).toBe(1125);
  });

  it("an Angabe with Saturday and no Saturday reference: the average day", () => {
    const withSaturday = { ...SB_25, usualWorkDays: [1, 2, 3, 5, 6] };
    expect(monthRelief({ schedule: withSaturday, holidays: [dec(26)], refs: weekdayRefs })).toBe(
      375,
    );
  });

  it("an Angabe without Friday: a Friday with a reference shift relieves 0", () => {
    const withoutFriday = { ...SB_25, usualWorkDays: [1, 2, 3, 4] };
    expect(monthRelief({ schedule: withoutFriday, holidays: [dec(25)], refs: weekdayRefs })).toBe(
      0,
    );
  });

  it("a never-planned weekday takes no share of the contract week", () => {
    // Sick Monday to Saturday, no Angabe, roster Monday to Friday: five candidate days for the
    // four contract days, Saturday is not one of them. The week is relieved in full.
    const setup: Setup = {
      schedule: SB_25_NO_ANGABE,
      leave: [{ s: dec(21), e: dec(26) }],
      refs: weekdayRefs,
    };
    expect(weekRelief(setup).creditMinutes).toBe(1500);
  });
});

describe("Issue #1189 - a sick day without a planned shift relieves the lost time", () => {
  const refs = [...FRIDAYS.map(N480), ...TUESDAYS.map(N240)];
  const sick = (day: number, half = false): Leave => ({ s: dec(day), e: dec(day), half });

  it("long weekday 480 instead of the average 375, short weekday 240", () => {
    expect(monthRelief({ leave: [sick(25)], refs })).toBe(480);
    expect(monthRelief({ leave: [sick(22)], refs })).toBe(240);
  });

  it("without reference weeks it stays the average day, a half day halves the value", () => {
    expect(monthRelief({ leave: [sick(25)] })).toBe(375);
    expect(monthRelief({ leave: [sick(25, true)], refs })).toBe(240);
  });

  it("with a planned shift its netto counts, as before", () => {
    const shifts = [{ date: dec(25), start: "08:00", end: "15:00" }];
    expect(monthRelief({ leave: [sick(25)], shifts, refs })).toBe(390);
  });

  it("vacation and Freizeitausgleich keep the contract average day", () => {
    for (const code of ["VACATION", "OVERTIME_COMP"]) {
      expect(monthRelief({ leave: [{ ...sick(25), code }], refs }), code).toBe(375);
    }
  });

  it("references before the month and planned shifts inside it both feed the mean", () => {
    const setup: Setup = {
      leave: [sick(11)],
      refs: [N300("2026-11-27"), N900(dec(4))], // the December row of the input is ignored
      shifts: [N480(dec(4))],
    };
    expect(monthRelief(setup)).toBe(390);
  });
});

describe("Issues #1187/#1189 - other schedule types are unchanged", () => {
  it("FIXED_SCHEDULE: the same holidays and a sick day give the same result as before", () => {
    const fixed: Record<string, unknown> = {
      type: "FIXED_SCHEDULE",
      weeklyHours: 40,
      workDays: [1, 2, 3, 4, 5],
      mondayHours: 8,
      tuesdayHours: 8,
      wednesdayHours: 8,
      thursdayHours: 8,
      fridayHours: 8,
      saturdayHours: 0,
      sundayHours: 0,
    };
    const result = run({
      schedule: fixed,
      holidays: [dec(25), dec(26)],
      leave: [{ s: dec(22), e: dec(22) }],
      shifts: [N480(dec(25))],
      refs: FRIDAYS.map(N900),
      works: [{ date: dec(21), start: "08:00", end: "16:30", brk: 30 }],
    });
    expect(result).toMatchObject({
      workedMinutes: 480,
      workedDays: 1,
      expectedMinutes: 10080,
      balanceMinutes: -9600,
      carryOverOut: -9600,
      snapshotExpectedMinutes: 10080,
      overtimeCompensationMinutes: 0,
      rosterGoalMinutes: 0,
      rosterLeaveNoShift: { sollReliefMinutes: 0, balanceDeltaMinutes: 0 },
    });
  });
});

describe("Issues #1187/#1189 - the diagnostic shiftLostTime (current rule against v2.1.1)", () => {
  const none = {
    holidays: [],
    holidayReliefMinutes: 0,
    sollReliefDeltaMinutes: 0,
    balanceDeltaMinutes: 0,
  };

  it("measured case: the Friday holiday and the 375 it takes off the Soll", () => {
    const result = run({
      holidays: [dec(25)],
      refs: [...MONDAYS, ...TUESDAYS, ...WEDNESDAYS].map(N480),
    });
    expect(result.shiftLostTime).toEqual({
      holidays: [{ date: dec(25), minutes: 375 }],
      holidayReliefMinutes: 375,
      sollReliefDeltaMinutes: 375,
      balanceDeltaMinutes: 0,
    });
  });

  it("an unplanned sick Friday against usual Fridays of 480: 105 more than the average day", () => {
    const result = run({
      leave: [{ s: dec(25), e: dec(25) }],
      refs: FRIDAYS.map(N480),
    });
    expect(result.shiftLostTime).toEqual({ ...none, sollReliefDeltaMinutes: 105 });
  });

  it("a holiday on a Freizeitausgleich day: same Soll, the withdrawal is gone", () => {
    const result = run({
      leave: [{ s: dec(25), e: dec(25), code: "OVERTIME_COMP" }],
      holidays: [dec(25)],
    });
    expect(result.overtimeCompensationMinutes).toBe(0);
    expect(result.shiftLostTime).toMatchObject({
      sollReliefDeltaMinutes: 0,
      balanceDeltaMinutes: 375,
    });
  });

  it("a month without holiday and without an unplanned sick day changes nothing", () => {
    expect(run({ leave: [{ s: dec(21), e: dec(23), code: "VACATION" }] }).shiftLostTime).toEqual(
      none,
    );
  });

  it("another schedule type and an early return report nothing", () => {
    const fixed = { ...SB_25, type: "FIXED_SCHEDULE" };
    expect(run({ schedule: fixed, holidays: [dec(25)] }).shiftLostTime).toEqual(none);
    expect(run({ holidays: [dec(25)] }, { exitDate: D("2026-11-30") }).shiftLostTime).toEqual(none);
  });
});
