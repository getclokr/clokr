/**
 * Issue #1196 - the dashboard week Soll of a week that spans two calendar months.
 *
 * The week progress used to price such a week in two calendar-month pieces. For a SHIFT_BASED
 * contract with fewer contract days than listed weekdays each piece was capped at the contract days
 * on its own, so the week carried more contract days than the contract week has. A single-contract
 * week is now priced as one ISO week, like the roster Planungs-Soll (`GET /shifts/week`,
 * `contractSollMinutesByEmp`), which is the oracle of every SHIFT_BASED case here (except the two
 * Berufsschule cases, see there). Schedules with a linear day sum (5 of 5, FIXED_SCHEDULE,
 * FLEXTIME), MONTHLY_HOURS, a contract change on the 1st, a week inside one month and the day goal
 * keep the figures they had before.
 *
 * Week W = Mon 28.12.2026 - Sun 3.1.2027 (Neujahr, Fri 1.1.2027, is statutory everywhere).
 * SHIFT_4 = SHIFT_BASED, 25 h/week, 4 contract days, usual days and workDays Mo-Fr: Ø-day
 * 25 x 60 / 4 = 375, contract week 4 x 375 = 1500. Fixed dates only; synthetic data.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach } from "vitest";
import bcrypt from "bcryptjs";
import type { FastifyInstance } from "fastify";
import { getTestApp, closeTestApp, seedTestData, cleanupTestData, grantSystemRole } from "./setup";
import { computeWeekProgress, monthRangeUtc } from "../contexts/working-time-account";
import { weekContractSegments } from "../contexts/working-time-account/close-employee-month";
import { loadBsSlotOverrides } from "../contexts/absence";
import { leaveTypeFields } from "../contexts/absence/leave-type";

const utcDay = (day: string) => new Date(`${day}T00:00:00Z`);
const MO_FR = [1, 2, 3, 4, 5];
/** A date inside week W (the roster query and the default Stichtag). */
const WEEK_DATE = "2026-12-28";
/** Wednesday of week W. */
const NOW = "2026-12-30T10:00:00Z";

const hours = (h: number) => ({
  mondayHours: h,
  tuesdayHours: h,
  wednesdayHours: h,
  thursdayHours: h,
  fridayHours: h,
  saturdayHours: 0,
  sundayHours: 0,
});
const SHIFT_4 = {
  type: "SHIFT_BASED" as const,
  weeklyHours: 25,
  contractWorkDaysPerWeek: 4,
  usualWorkDays: MO_FR,
  workDays: MO_FR,
  ...hours(5),
};
/** 25 h on 5 of 5 days: Ø-day 300, contract week 1500; the count is linear in the range. */
const SHIFT_5 = { ...SHIFT_4, contractWorkDaysPerWeek: 5 };
/** 30 h on 4 days: Ø-day 450, contract week 1800. */
const SHIFT_30H = { ...SHIFT_4, weeklyHours: 30 };
const FIXED = { type: "FIXED_SCHEDULE" as const, weeklyHours: 40, workDays: MO_FR, ...hours(8) };
const FLEX = { type: "FLEXTIME" as const, weeklyHours: 40, workDays: MO_FR, ...hours(1) };
const MONTHLY = {
  type: "MONTHLY_HOURS" as const,
  weeklyHours: 0,
  monthlyHours: 80,
  workDays: MO_FR,
  ...hours(0),
};
type Contract = typeof SHIFT_4 | typeof FIXED | typeof FLEX | typeof MONTHLY;

describe("Issue #1196 - week progress across a month boundary", () => {
  let app: FastifyInstance;
  let seed: Awaited<ReturnType<typeof seedTestData>>;
  let passwordHash: string;

  beforeAll(async () => {
    app = await getTestApp();
    seed = await seedTestData(app, "wpmb1196");
    passwordHash = await bcrypt.hash("test1234", 4);
    await setRules("NORMAL", "NORMAL");
    await app.prisma.leaveType.create({
      data: {
        tenantId: seed.tenant.id,
        ...leaveTypeFields("SICK"),
        isPaid: true,
        requiresApproval: false,
      },
    });
  });

  afterEach(async () => {
    await setRules("NORMAL", "NORMAL");
  });

  afterAll(async () => {
    try {
      await cleanupTestData(app, seed.tenant.id);
    } catch (err) {
      console.error("Cleanup failed:", err);
    }
    await closeTestApp();
  });

  async function setRules(
    christmasEveRule: string,
    newYearsEveRule: string,
    validFromYear = 2026,
  ): Promise<void> {
    await app.prisma.tenantConfig.update({
      where: { tenantId: seed.tenant.id },
      data: { christmasEveRule, newYearsEveRule, holidayRulesValidFromYear: validFromYear },
    });
  }

  async function createPerson(
    label: string,
    contract: Contract,
    later?: { contract: Contract; validFrom: string },
  ): Promise<string> {
    const suffix = `${label}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    const hireDate = utcDay("2024-01-01");
    const user = await app.prisma.user.create({
      data: { email: `${suffix}@test.de`, passwordHash, isActive: true },
    });
    const employee = await app.prisma.employee.create({
      data: {
        tenantId: seed.tenant.id,
        userId: user.id,
        employeeNumber: suffix,
        firstName: label,
        lastName: "Week1196",
        hireDate,
      },
    });
    await grantSystemRole(app.prisma, {
      tenantId: seed.tenant.id,
      userId: user.id,
      role: "EMPLOYEE",
    });
    await app.prisma.workSchedule.create({
      data: { employeeId: employee.id, ...contract, validFrom: hireDate },
    });
    if (later) {
      await app.prisma.workSchedule.create({
        data: { employeeId: employee.id, ...later.contract, validFrom: utcDay(later.validFrom) },
      });
    }
    await app.prisma.employeeSalonAssignment.create({
      data: {
        tenantId: seed.tenant.id,
        employeeId: employee.id,
        salonId: seed.salonId,
        kind: "HOME",
        validFrom: hireDate,
        validUntil: null,
        weekdays: [],
      },
    });
    await app.prisma.overtimeAccount.create({ data: { employeeId: employee.id, balanceHours: 0 } });
    return employee.id;
  }

  /** A WORK entry 07:00-11:00 UTC (08:00-12:00 Berlin in winter), no break: 240 min. */
  async function addMorningEntry(employeeId: string, day: string) {
    await app.prisma.timeEntry.create({
      data: {
        employeeId,
        date: utcDay(day),
        startTime: new Date(`${day}T07:00:00Z`),
        endTime: new Date(`${day}T11:00:00Z`),
        breakMinutes: 0,
        type: "WORK",
        source: "MANUAL",
        salonId: seed.salonId,
      },
    });
  }

  async function addShift(employeeId: string, day: string, start: string, end: string) {
    await app.prisma.shift.create({
      data: {
        employeeId,
        salonId: seed.salonId,
        date: utcDay(day),
        startTime: start,
        endTime: end,
      },
    });
  }

  async function addLeave(
    employeeId: string,
    code: "SICK" | "VACATION",
    start: string,
    end: string,
    days: number,
  ) {
    const type = await app.prisma.leaveType.findFirstOrThrow({
      where: { tenantId: seed.tenant.id, code },
    });
    await app.prisma.leaveRequest.create({
      data: {
        employeeId,
        leaveTypeId: type.id,
        startDate: utcDay(start),
        endDate: utcDay(end),
        status: "APPROVED",
        days,
      },
    });
  }

  const progressOf = async (employeeId: string, now = NOW) =>
    (await computeWeekProgress(app, employeeId, new Date(now)))!;

  async function rosterSollOf(employeeId: string, date = WEEK_DATE): Promise<number | undefined> {
    const res = await app.inject({
      method: "GET",
      url: `/api/v1/shifts/week?date=${date}`,
      headers: { authorization: `Bearer ${seed.adminToken}` },
    });
    expect(res.statusCode, res.body).toBe(200);
    return JSON.parse(res.body).contractSollMinutesByEmp[employeeId];
  }

  /** The dashboard week Soll and the roster Planungs-Soll both equal the pinned value. */
  async function expectWeekSoll(employeeId: string, expected: number): Promise<void> {
    expect((await progressOf(employeeId)).weekSollMinutes).toBe(expected);
    expect(await rosterSollOf(employeeId)).toBe(expected);
  }

  it("SHIFT_BASED 4 of Mo-Fr: one contract week, less Neujahr", async () => {
    const id = await createPerson("normal", SHIFT_4);
    // 4 contract days 1500 - Neujahr lost time 375 (before #1196: 1500 + 0).
    await expectWeekSoll(id, 1125);
  });

  it("SHIFT_BASED 4 of Mo-Fr: Silvester free takes a second day", async () => {
    await setRules("NORMAL", "FULL_DAY_OFF");
    const id = await createPerson("silvester", SHIFT_4);
    // 1500 - 375 (31.12.) - 375 (1.1.); before #1196: 1125.
    await expectWeekSoll(id, 750);
  });

  it("to-date pair: Monday..yesterday is priced as one ISO week", async () => {
    const id = await createPerson("todate", SHIFT_4);
    await addMorningEntry(id, "2026-12-28");
    await addMorningEntry(id, "2026-12-31");
    // Saturday 2.1.2027, yesterday is Fri 1.1.: Mon-Fri 1500 - 375 (before #1196: 1500).
    expect(await progressOf(id, "2027-01-02T10:00:00Z")).toEqual({
      weekSollMinutes: 1125,
      toDateSollMinutes: 1125,
      toDateWorkedMinutes: 480,
      todaySollMinutes: 0,
    });
  });

  it("SHIFT_BASED 5 of 5: unchanged, the day count is linear", async () => {
    const id = await createPerson("five", SHIFT_5);
    // 5 x 300 = 1500 - 300 (1.1.).
    await expectWeekSoll(id, 1200);
    // 1500 - 300 (31.12.) - 300 (1.1.).
    await setRules("NORMAL", "FULL_DAY_OFF");
    await expectWeekSoll(id, 900);
  });

  it.each([
    ["FIXED_SCHEDULE", FIXED],
    ["FLEXTIME", FLEX],
  ])("%s 40 h: unchanged, a linear day sum", async (label, contract) => {
    const id = await createPerson(label.toLowerCase(), contract);
    // Mon-Thu 4 x 480; Fri 1.1. owes nothing.
    expect((await progressOf(id)).weekSollMinutes).toBe(1920);
    // contractSollMinutesByEmp is a SHIFT_BASED figure only.
    expect(await rosterSollOf(id)).toBeUndefined();
    await setRules("NORMAL", "FULL_DAY_OFF");
    // Thu 31.12. free as well: 3 x 480.
    expect((await progressOf(id)).weekSollMinutes).toBe(1440);
  });

  it("MONTHLY_HOURS keeps its month view: no week answer", async () => {
    const id = await createPerson("monthly", MONTHLY);
    expect(await computeWeekProgress(app, id, new Date(NOW))).toBeNull();
  });

  it("a contract change on the 1st keeps one segment per contract", async () => {
    const id = await createPerson("change", SHIFT_4, {
      contract: SHIFT_30H,
      validFrom: "2027-01-01",
    });
    // Dec segment Mon-Thu 4 x 375 = 1500; Jan segment Fri 450 - 450 (1.1.) = 0.
    await expectWeekSoll(id, 1500);
    await setRules("NORMAL", "FULL_DAY_OFF");
    // Dec segment 1500 - 375 (31.12.).
    await expectWeekSoll(id, 1125);
  });

  it("sick on a day with a planned shift takes the shift netto", async () => {
    const id = await createPerson("sick", SHIFT_4);
    await addShift(id, "2026-12-29", "08:00", "12:00");
    await addLeave(id, "SICK", "2026-12-29", "2026-12-29", 1);
    // 1500 - 240 (shift netto) - 375 (1.1.); before #1196: 1260.
    await expectWeekSoll(id, 885);
  });

  it("vacation across the boundary is credited once for the whole week", async () => {
    const whole = await createPerson("vacwhole", SHIFT_4);
    await addLeave(whole, "VACATION", "2026-12-28", "2027-01-01", 4);
    // Mon-Thu vacation and the holiday cover the whole contract week (before #1196: 300).
    await expectWeekSoll(whole, 0);

    const two = await createPerson("vactwo", SHIFT_4);
    await addLeave(two, "VACATION", "2026-12-29", "2026-12-30", 2);
    // 1500 - 2 x 375 (vacation) - 375 (1.1.); before #1196: 750.
    await expectWeekSoll(two, 375);
  });

  it("a week inside one month: the figures of before", async () => {
    const id = await createPerson("inside", SHIFT_4);
    // 21.-27.12.2026: 1500 - 375 (25.12.); to date Mon-Tue 2 x 375.
    expect(await progressOf(id, "2026-12-23T10:00:00Z")).toEqual({
      weekSollMinutes: 1125,
      toDateSollMinutes: 750,
      toDateWorkedMinutes: 0,
      todaySollMinutes: 0,
    });
    expect(await rosterSollOf(id, "2026-12-21")).toBe(1125);
  });

  it("the day goal stays today's planned roster netto", async () => {
    const id = await createPerson("goal", SHIFT_4);
    await addShift(id, "2026-12-30", "08:00", "12:00");
    expect((await progressOf(id)).todaySollMinutes).toBe(240);
    await expectWeekSoll(id, 1125);
  });

  it("the week cap applies once per ISO week across the year boundary", async () => {
    await setRules("NORMAL", "NORMAL", 2025);
    const id = await createPerson("cap", SHIFT_4);
    await addShift(id, "2025-12-29", "08:00", "18:30");
    await addShift(id, "2026-01-01", "08:00", "18:30");
    await addLeave(id, "SICK", "2025-12-29", "2025-12-29", 1);
    await addLeave(id, "SICK", "2026-01-02", "2026-01-02", 1);
    // Lost: 585 (sick shift) + 585 (holiday shift) + 375 (sick Fri, no shift) = 1545 > 1500.
    // The roster says 165 here: it prices relief per calendar-month run, so its week cap is the
    // part's contract Soll (finding on #1196, deliberately not pinned).
    expect((await progressOf(id, "2025-12-31T10:00:00Z")).weekSollMinutes).toBe(0);
  });

  // No roster parity for Berufsschule: the roster keeps the school-day credit out of the Soll by
  // design (#1089).
  it("Berufsschule: the school day keeps the slot set of its own month", async () => {
    // The loader gets each month's tenant-local start as an instant and `validFrom` is a date, so
    // the set of January 2027 is the one in force on 31.12.2026 - pattern B starts that day.
    async function createAzubi(label: string): Promise<string> {
      const id = await createPerson(label, SHIFT_4);
      for (const [validFrom, validUntil, minutes] of [
        ["2026-01-01", "2026-12-30", 400],
        ["2026-12-31", "2027-12-31", 420],
      ] as const) {
        await app.prisma.employeeVocationalSchoolPattern.create({
          data: {
            employeeId: id,
            daysOfWeek: [1],
            blockWeeks: [],
            validFrom: utcDay(validFrom),
            validUntil: utcDay(validUntil),
            isActive: true,
            bsSlotFirstLongDayMinutes: minutes,
          },
        });
      }
      return id;
    }

    const free = await createAzubi("bsfree");
    const december = await loadBsSlotOverrides(
      app.prisma,
      free,
      monthRangeUtc(2026, 12, "Europe/Berlin").start,
    );
    const january = await loadBsSlotOverrides(
      app.prisma,
      free,
      monthRangeUtc(2027, 1, "Europe/Berlin").start,
    );
    // Without two different sets the case below would prove nothing about the choice.
    expect(december.patternSlots?.bsSlotFirstLongDayMinutes).toBe(400);
    expect(january.patternSlots?.bsSlotFirstLongDayMinutes).toBe(420);
    // No school day in the week: merged although the sets differ.
    expect((await progressOf(free)).weekSollMinutes).toBe(1125);

    const school = await createAzubi("bsschool");
    await app.prisma.absence.create({
      data: {
        employeeId: school,
        type: "VOCATIONAL_SCHOOL",
        source: "MANUAL",
        startDate: utcDay("2026-12-29"),
        endDate: utcDay("2026-12-29"),
        days: 1,
        createdBy: seed.adminEmployee.id,
      },
    });
    // 1500 - 375 (school day Ø) - 375 (1.1.) + 400 (December's slot); before #1196: 1525.
    expect((await progressOf(school)).weekSollMinutes).toBe(1150);
  });
});

describe("Issue #1196 - the segment rule (weekContractSegments)", () => {
  const dec = {
    start: "2026-12-28",
    end: "2026-12-31",
    contractId: "c1" as string | null,
    bsSlotKey: "a",
    hasSchoolDay: false,
  };
  const jan = { ...dec, start: "2027-01-01", end: "2027-01-03" };
  const merged = (piece: typeof dec) => [{ start: "2026-12-28", end: "2027-01-03", piece }];
  const apart = (first: typeof dec, second: typeof dec) => [
    { start: first.start, end: first.end, piece: first },
    { start: second.start, end: second.end, piece: second },
  ];

  it("one piece is one segment", () => {
    expect(weekContractSegments([dec])).toEqual([{ start: dec.start, end: dec.end, piece: dec }]);
  });

  it("the same contract and slot set merge", () => {
    expect(weekContractSegments([dec, jan])).toEqual(merged(dec));
  });

  it("different slot sets without a school day merge", () => {
    expect(weekContractSegments([dec, { ...jan, bsSlotKey: "b" }])).toEqual(merged(dec));
  });

  it("a school day in the first piece only: merged, reads the first", () => {
    const first = { ...dec, hasSchoolDay: true };
    expect(weekContractSegments([first, { ...jan, bsSlotKey: "b" }])).toEqual(merged(first));
  });

  it("a school day in the second piece only: merged, reads the second", () => {
    const second = { ...jan, bsSlotKey: "b", hasSchoolDay: true };
    expect(weekContractSegments([dec, second])).toEqual(merged(second));
  });

  it("school days on both sides with different slot sets stay apart", () => {
    const first = { ...dec, hasSchoolDay: true };
    const second = { ...jan, bsSlotKey: "b", hasSchoolDay: true };
    expect(weekContractSegments([first, second])).toEqual(apart(first, second));
  });

  it("different contract rows stay apart", () => {
    const second = { ...jan, contractId: "c2" };
    expect(weekContractSegments([dec, second])).toEqual(apart(dec, second));
  });

  it("pieces without a contract never merge", () => {
    const first = { ...dec, contractId: null };
    const second = { ...jan, contractId: null };
    expect(weekContractSegments([first, second])).toEqual(apart(first, second));
  });
});
