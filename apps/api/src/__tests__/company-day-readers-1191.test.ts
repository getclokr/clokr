/**
 * Issue #1191 - every reader of the Soll computes the same figure for the company rule 24./31.12.:
 * month report (per person = bulk), open-month chain (per person = bulk), Monatsabschluss,
 * recalculation, MONTHLY_HOURS month Soll, close status / year status / gap check, live saldo and
 * the roster Planungs-Soll.
 *
 * Tenant rules: Christmas Eve FULL_DAY_OFF, New Year's Eve HALF_DAY, valid from 2025. December 2025:
 * 23 Mon-Fri days, 24.12. Wed, 25./26.12. statutory (Thu / Fri), 31.12. Wed. Every expected number
 * is derived from the rule next to it. Fixed dates only; synthetic data.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from "vitest";
import bcrypt from "bcryptjs";
import type { FastifyInstance } from "fastify";
import {
  getTestApp,
  closeTestApp,
  seedTestData,
  cleanupTestData,
  grantSystemRole,
  reissueTokenNow,
} from "./setup";
import { computeWeekProgress } from "../contexts/working-time-account";
import {
  computeMonthSaldo,
  computeMonthReportFigures,
  computeMonthReportFiguresForMany,
  monthReportFiguresKey,
} from "../contexts/working-time-account/month-saldo";
import {
  computeOvertimeBalanceHours,
  openMonthCarryInKey,
  openMonthCarryInMinutes,
  openMonthCarryInMinutesForMany,
} from "../contexts/working-time-account/overtime-balance";
import { recalculateSnapshots } from "../contexts/working-time-account/recalculate-snapshots";
import { detectMonthGaps } from "../contexts/working-time-account/month-gap-check";

const TZ = "Europe/Berlin";
const utcDay = (day: string) => new Date(`${day}T00:00:00Z`);
const dec = (d: number) => `2025-12-${String(d).padStart(2, "0")}`;
const MO_FR = [1, 2, 3, 4, 5];
/** Every Mo-Fr day of December 2025 a person works here: not 24./25./26.; 31.12. is the half day. */
const FULL_WORKDAYS = [1, 2, 3, 4, 5, 8, 9, 10, 11, 12, 15, 16, 17, 18, 19, 22, 23, 29, 30];

const hours = (h: number) => ({
  mondayHours: h,
  tuesdayHours: h,
  wednesdayHours: h,
  thursdayHours: h,
  fridayHours: h,
  saturdayHours: 0,
  sundayHours: 0,
});
const FIXED = { type: "FIXED_SCHEDULE" as const, weeklyHours: 40, workDays: MO_FR, ...hours(8) };
const FLEX = { type: "FLEXTIME" as const, weeklyHours: 40, workDays: MO_FR, ...hours(1) };
const MONTHLY = {
  type: "MONTHLY_HOURS" as const,
  weeklyHours: 0,
  monthlyHours: 80,
  workDays: MO_FR,
  ...hours(0),
};
const SHIFT = {
  type: "SHIFT_BASED" as const,
  weeklyHours: 25,
  contractWorkDaysPerWeek: 4,
  usualWorkDays: MO_FR,
  workDays: MO_FR,
  ...hours(5),
};
type Contract = typeof FIXED | typeof FLEX | typeof MONTHLY | typeof SHIFT;

/**
 * December 2025 Soll. FIXED / FLEXTIME: 23 x 480 = 11040, - 2 x 480 (25./26.) - 480 (FULL 24.)
 * - 240 (HALF 31.) = 9360. MONTHLY_HOURS: 4800 over 23 workdays, holidays {24, 25, 26}
 * round(3 x 4800 / 23) = 626, HALF 31.12. round(209 / 2) = 105 -> 4069. SHIFT_BASED: contract days
 * 4+4+4+4+3 = 19 x 375 = 7125. The person's earlier December shifts are 480 min, so the usual
 * Wednesday, Thursday and Friday are 480 (#1187): - 3 x 480 (24./25./26.) - 240 (HALF 31.) = 5445.
 */
const DECEMBER_SOLL = { fixed: 9360, flex: 9360, monthly: 4069, shift: 5445 };
/** 19 full days x 480 + the half day on 31.12. (240). */
const WORKED = 9360;

describe("Issue #1191 - every reader computes the same figure", () => {
  let app: FastifyInstance;
  let seed: Awaited<ReturnType<typeof seedTestData>>;
  let passwordHash: string;
  const people: Record<keyof typeof DECEMBER_SOLL, string> = {
    fixed: "",
    flex: "",
    monthly: "",
    shift: "",
  };

  beforeAll(async () => {
    app = await getTestApp();
    seed = await seedTestData(app, "cdrd1191");
    passwordHash = await bcrypt.hash("test1234", 4);
    await setRules("FULL_DAY_OFF", "HALF_DAY");
    for (const [key, contract] of [
      ["fixed", FIXED],
      ["flex", FLEX],
      ["monthly", MONTHLY],
      ["shift", SHIFT],
    ] as const) {
      people[key] = await createPerson(key, contract, { entries: true });
    }
    // An open SHIFT_BASED month without any roster has no Soll yet, so the days worked are rostered.
    for (const d of FULL_WORKDAYS) await addShift(people.shift, dec(d), "08:00", "16:30");
    await addShift(people.shift, dec(31), "08:00", "12:00");
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  afterAll(async () => {
    try {
      await cleanupTestData(app, seed.tenant.id);
    } catch (err) {
      console.error("Cleanup failed:", err);
    }
    await closeTestApp();
  });

  async function setRules(christmasEveRule: string, newYearsEveRule: string): Promise<void> {
    await app.prisma.tenantConfig.update({
      where: { tenantId: seed.tenant.id },
      data: { christmasEveRule, newYearsEveRule, holidayRulesValidFromYear: 2025 },
    });
  }

  async function createPerson(
    label: string,
    contract: Contract,
    options: {
      entries?: boolean;
      hireDate?: string;
      later?: { contract: Contract; validFrom: string };
    } = {},
  ): Promise<string> {
    const suffix = `${label}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    const hireDate = utcDay(options.hireDate ?? "2025-12-01");
    const user = await app.prisma.user.create({
      data: { email: `${suffix}@test.de`, passwordHash, isActive: true },
    });
    const employee = await app.prisma.employee.create({
      data: {
        tenantId: seed.tenant.id,
        userId: user.id,
        employeeNumber: suffix,
        firstName: label,
        lastName: "Readers1191",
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
    if (options.later) {
      await app.prisma.workSchedule.create({
        data: {
          employeeId: employee.id,
          ...options.later.contract,
          validFrom: utcDay(options.later.validFrom),
        },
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
    if (options.entries) {
      for (const d of FULL_WORKDAYS) await addEntry(employee.id, dec(d), "15:30", 30);
      await addEntry(employee.id, dec(31), "11:00", 0);
    }
    return employee.id;
  }

  /** A WORK entry from 07:00 UTC (08:00 Berlin). */
  async function addEntry(employeeId: string, day: string, endUtc: string, breakMinutes: number) {
    await app.prisma.timeEntry.create({
      data: {
        employeeId,
        date: utcDay(day),
        startTime: new Date(`${day}T07:00:00Z`),
        endTime: new Date(`${day}T${endUtc}:00Z`),
        breakMinutes,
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

  const get = async (url: string, token = seed.adminToken) => {
    const res = await app.inject({
      method: "GET",
      url,
      headers: { authorization: `Bearer ${token}` },
    });
    expect(res.statusCode, `${url}: ${res.body}`).toBe(200);
    return JSON.parse(res.body);
  };

  const activeSnapshot = async (employeeId: string) => {
    const rows = await app.prisma.saldoSnapshot.findMany({
      where: { employeeId, periodType: "MONTHLY", superseded: false },
    });
    expect(rows).toHaveLength(1);
    return rows[0]!;
  };

  /** Month figures and January carry-in, per person and in bulk, all equal to the pins. */
  async function expectFiguresAndCarry(): Promise<void> {
    const keys = Object.keys(DECEMBER_SOLL) as Array<keyof typeof DECEMBER_SOLL>;
    const bulkFigures = await computeMonthReportFiguresForMany(
      app,
      seed.tenant.id,
      keys.map((key) => ({ employeeId: people[key], year: 2025, month: 12 })),
    );
    const bulkCarry = await openMonthCarryInMinutesForMany(
      app,
      seed.tenant.id,
      keys.map((key) => ({ employeeId: people[key], year: 2026, month: 1 })),
    );
    for (const key of keys) {
      const id = people[key];
      const single = await computeMonthReportFigures(app, id, 2025, 12);
      expect(single.expectedMinutes, key).toBe(DECEMBER_SOLL[key]);
      expect(single.workedMinutes, key).toBe(WORKED);
      expect(bulkFigures.get(monthReportFiguresKey(id, 2025, 12)), key).toEqual(single);
      const carry = await openMonthCarryInMinutes(app, id, 2026, 1);
      expect(carry, key).toBe(WORKED - DECEMBER_SOLL[key]);
      expect(bulkCarry.get(openMonthCarryInKey(id, 2026, 1)), key).toBe(carry);
    }
  }

  it("open month: report figures and carry-in, per person = bulk", async () => {
    await expectFiguresAndCarry();
  });

  it("MONTHLY_HOURS month Soll: month view = dashboard = the close value", async () => {
    const view = await computeMonthSaldo(app, people.monthly, 2025, 12);
    expect(view.monthSollMinutes).toBe(DECEMBER_SOLL.monthly);

    const person = await app.prisma.employee.findUniqueOrThrow({
      where: { id: people.monthly },
      select: { user: { select: { email: true } } },
    });
    const login = await app.inject({
      method: "POST",
      url: "/api/v1/auth/login",
      payload: { email: person.user.email, password: "test1234" },
    });
    expect(login.statusCode).toBe(200);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2025-12-29T10:00:00Z"));
    const token = reissueTokenNow(app, JSON.parse(login.body).accessToken);
    const dashboard = await get("/api/v1/dashboard", token);
    expect(dashboard.month.targetHours).toBeCloseTo(DECEMBER_SOLL.monthly / 60, 2);
  });

  it("close status, year status and gap check: a FULL date is no gap, a HALF date is", async () => {
    const idle = await createPerson("idle", FIXED);
    const status = await get("/api/v1/overtime/close-month/status?year=2025&month=12");
    const row = (status.employees as Array<{ employeeId: string; missingDates?: string[] }>).find(
      (e) => e.employeeId === idle,
    );
    expect(row?.missingDates).toContain(dec(31));
    expect(row?.missingDates).not.toContain(dec(24));
    // 23 Mo-Fr days minus 25./26. and the FULL 24.12.
    expect(row?.missingDates).toHaveLength(20);

    const schedule = await app.prisma.workSchedule.findFirstOrThrow({
      where: { employeeId: idle },
    });
    const check = await detectMonthGaps(app.prisma, {
      tenantId: seed.tenant.id,
      employeeId: idle,
      hireDate: utcDay("2025-12-01"),
      exitDate: null,
      schedule: schedule as unknown as Record<string, unknown>,
      month: { year: 2025, month: 12 },
      tz: TZ,
    });
    expect(check.gapDates).toEqual(row?.missingDates);

    // Year status lists days only for the first open month of the year: the seeded persons (hired
    // 2024) are moved to December, so that December is that month.
    await app.prisma.employee.updateMany({
      where: { tenantId: seed.tenant.id, hireDate: { lt: utcDay("2025-12-01") } },
      data: { hireDate: utcDay("2025-12-01") },
    });
    const year = await get("/api/v1/overtime/close-month/year-status?year=2025");
    const december = (
      year.months as Array<{
        month: number;
        missing?: Array<{ employeeName: string; missingDates: string[]; missingDateCount: number }>;
      }>
    ).find((m) => m.month === 12);
    const yearRow = december?.missing?.find((e) => e.employeeName === "idle Readers1191");
    expect(yearRow?.missingDates).toEqual(row?.missingDates);
    expect(yearRow?.missingDateCount).toBe(20);
    await app.prisma.employee.update({
      where: { id: idle },
      data: { exitDate: utcDay("2025-11-30"), hireDate: utcDay("2025-11-01") },
    });
  });

  it("Monatsabschluss and recalculation store the same Soll", async () => {
    for (const key of Object.keys(DECEMBER_SOLL) as Array<keyof typeof DECEMBER_SOLL>) {
      const res = await app.inject({
        method: "POST",
        url: "/api/v1/overtime/close-month",
        headers: { authorization: `Bearer ${seed.adminToken}` },
        payload: { employeeId: people[key], year: 2025, month: 12 },
      });
      expect(res.statusCode, `${key}: ${res.body}`).toBeLessThan(300);
      expect((await activeSnapshot(people[key])).expectedMinutes, key).toBe(DECEMBER_SOLL[key]);
    }
    await expectFiguresAndCarry();

    for (const key of Object.keys(DECEMBER_SOLL) as Array<keyof typeof DECEMBER_SOLL>) {
      // Test setup only: unlock the month so the recalculation recomputes it.
      await app.prisma.timeEntry.updateMany({
        where: { employeeId: people[key] },
        data: { isLocked: false },
      });
      const before = await activeSnapshot(people[key]);
      await recalculateSnapshots(app, people[key], utcDay("2025-12-01"));
      const after = await activeSnapshot(people[key]);
      expect(after.id, key).not.toBe(before.id);
      expect(after.expectedMinutes, key).toBe(DECEMBER_SOLL[key]);
    }
  });

  it("live saldo = month series; a planned shift on the FULL date is in neither R figure", async () => {
    const fixed = await createPerson("livefixed", FIXED);
    for (const d of [1, 2, 3, 4, 5, 8, 9, 10, 11, 12, 15, 16, 17, 18, 19, 22, 23]) {
      await addEntry(fixed, dec(d), "15:30", 30);
    }
    // Two SHIFT_BASED persons with the same work: one also has a 375 min shift on 24.12. (08:00 to
    // 14:45, 30 min break). Its relief is 375 either way, so both accounts must be identical. They
    // work more than the pro-rated Soll, so a builder that counts the 24.12. shift shows.
    const planned = await createPerson("liveplanned", SHIFT);
    const plain = await createPerson("liveplain", SHIFT);
    for (const id of [planned, plain]) {
      for (const d of [8, 9, 10, 29, 30]) await addShift(id, dec(d), "08:00", "14:45");
      for (const d of [1, 2, 3, 4, 5, 8, 9, 10, 11, 12]) await addEntry(id, dec(d), "15:30", 30);
    }
    await addShift(planned, dec(24), "08:00", "14:45");

    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2025-12-27T10:00:00Z"));
    const live = async (id: string) =>
      Math.round((await computeOvertimeBalanceHours(app, id))! * 60);
    const series = async (id: string) => {
      const month = await computeMonthSaldo(app, id, 2025, 12);
      return month.days[month.days.length - 1]!.cumulativeSaldoMinutes;
    };
    // 1.-26.12.: 20 Mo-Fr days x 480 - 960 (statutory) - 480 (FULL 24.) = 8160 = 17 entries x 480.
    expect(await live(fixed)).toBe(0);
    expect(await series(fixed)).toBe(0);
    // Contract 19 x 375 = 7125, - 3 x 375 - 188 = 5812; to date R = 1125 of 1875, so the pro-rated
    // Soll is round(5812 x 0.6) = 3487 against 10 x 480 = 4800 worked.
    expect(await live(plain)).toBe(4800 - 3487);
    expect(await live(planned)).toBe(await series(planned));
    expect(await live(planned)).toBe(await live(plain));
    expect(await series(planned)).toBe(await series(plain));
  });

  const weekSollOf = async (id: string, date: string) =>
    (await computeWeekProgress(app, id, new Date(`${date}T10:00:00Z`)))!.weekSollMinutes;
  const rosterOf = (date: string) => get(`/api/v1/shifts/week?date=${date}`);

  it("roster Planungs-Soll = week progress for the FULL date", async () => {
    const id = await createPerson("roster", SHIFT, { hireDate: "2024-01-01" });
    // 22.-28.12.: contract 1500 - 24. (FULL), 25., 26. at 375 each.
    expect(await weekSollOf(id, dec(22))).toBe(375);
    expect((await rosterOf(dec(22))).contractSollMinutesByEmp[id]).toBe(375);
    // 29.12.-4.1.: the roster counts one contract week, 1500 - 188 (HALF 31.) - 375 (1.1.).
    expect((await rosterOf(dec(29))).contractSollMinutesByEmp[id]).toBe(937);
    // Issue #1196: one contract week 1500 - 188 (HALF 31.12.) - 375 (1.1.); before 1312.
    expect(await weekSollOf(id, dec(29))).toBe(937);
    const salon = await get(`/api/v1/shifts/week?date=${dec(29)}&salonId=${seed.salonId}`);
    expect(salon.contractSollMinutesByEmp).toBeNull();
  });

  it("roster: a HALF date alone, without leave or a holiday on a SHIFT day, is priced", async () => {
    // SHIFT until 31.12., FIXED from 1.1.: the holiday 1.1. falls on the FIXED contract, so only the
    // HALF 31.12. makes the roster ask the core for this person.
    const id = await createPerson("halfonly", SHIFT, {
      hireDate: "2024-01-01",
      later: { contract: FIXED, validFrom: "2026-01-01" },
    });
    // SHIFT 29.-31.12. 3 x 375 = 1125 - 188, FIXED 2.1. 480.
    const before = await rosterOf(dec(29));
    expect(before.contractSollMinutesByEmp[id]).toBe(1417);
    expect(before.leaveMinutesByEmp[id]).toBeUndefined();
    expect(await weekSollOf(id, dec(29))).toBe(1417);

    // An Absence on 31.12. relieves the remaining half only (375 - 188 = 187).
    await app.prisma.absence.create({
      data: {
        employeeId: id,
        type: "OTHER",
        startDate: utcDay(dec(31)),
        endDate: utcDay(dec(31)),
        days: 1,
        createdBy: seed.adminEmployee.id,
      },
    });
    expect(await weekSollOf(id, dec(29))).toBe(1230);
    expect((await rosterOf(dec(29))).contractSollMinutesByEmp[id]).toBe(1230);
  });

  // A 5-day contract: the two month pieces of this week add up to one contract week (3 + 2 days).
  it("roster Planungs-Soll = week progress across the year boundary, without any leave", async () => {
    const id = await createPerson(
      "yearweek",
      { ...SHIFT, contractWorkDaysPerWeek: 5 },
      { hireDate: "2024-01-01" },
    );
    // 5 x 300 = 1500, - 150 (HALF 31.) - 300 (1.1.).
    const week = await rosterOf(dec(29));
    expect(week.contractSollMinutesByEmp[id]).toBe(1050);
    expect(week.leaveMinutesByEmp[id]).toBeUndefined();
    expect(await weekSollOf(id, dec(29))).toBe(1050);
  });

  it("roster: a FIXED person's leave column excludes the FULL date", async () => {
    const id = await createPerson("fixedleave", FIXED, { hireDate: "2024-01-01" });
    const vacation = await app.prisma.leaveType.findFirstOrThrow({
      where: { tenantId: seed.tenant.id, code: "VACATION" },
    });
    await app.prisma.leaveRequest.create({
      data: {
        employeeId: id,
        leaveTypeId: vacation.id,
        startDate: utcDay(dec(22)),
        endDate: utcDay(dec(24)),
        status: "APPROVED",
        days: 2,
      },
    });
    const week = await get(`/api/v1/shifts/week?date=${dec(22)}`);
    expect(week.leaveMinutesByEmp[id]).toBe(960);
  });

  it.each([
    // FIXED Mo-Wed 29.-31.12. + SHIFT from 1.1. (a Thursday): 3 x 480 FIXED, SHIFT part 2 days x
    // 375 = 750 minus 1.1. (375). HALF 31.12. takes 240 of the FIXED day, FULL takes 480.
    ["HALF_DAY", 1575],
    ["FULL_DAY_OFF", 1335],
  ])(
    "roster: a mixed FIXED/SHIFT week applies 31.12. %s on the FIXED day",
    async (rule, expected) => {
      await setRules("FULL_DAY_OFF", rule);
      try {
        const id = await createPerson(`mixed-${rule}`, FIXED, {
          hireDate: "2024-01-01",
          later: { contract: SHIFT, validFrom: "2026-01-01" },
        });
        const week = await get(`/api/v1/shifts/week?date=${dec(29)}`);
        const progress = await computeWeekProgress(app, id, new Date(`${dec(29)}T10:00:00Z`));
        expect(progress!.weekSollMinutes).toBe(expected);
        expect(week.contractSollMinutesByEmp[id]).toBe(expected);
      } finally {
        await setRules("FULL_DAY_OFF", "HALF_DAY");
      }
    },
  );
});
