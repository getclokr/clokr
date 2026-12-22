/**
 * Issues #1187 / #1189 - every reader of the SHIFT_BASED Soll computes the same lost time: the
 * Monatsabschluss (manual close and recalculation), the live saldo, the month series, the report
 * figures (single and bulk), the open-month carry-in (single and bulk) and the roster
 * Planungs-Soll (`GET /shifts/week`).
 *
 * Contract of all SHIFT_BASED persons: 25 h, 4 contract days, usual workdays Mo/Di/Mi/Fr (average
 * day 375). May 2026 has 17 such days (Mon 4, Tue 4, Wed 4, Fri 5), contract Soll 6375. Holidays
 * of the salon's Bundesland: Fri 1.5. (usual), Thu 14.5. (not usual), Mon 25.5. (usual).
 *
 * Person A (hand-derived, May 2026):
 *   - reference shifts before May: Mondays 09:00-13:00 (240), Tuesdays 09:00-14:00 (300), Fridays
 *     08:00-16:30 (480 after the 30-min break); no May shift on 1.5., 5.5., 14.5. or 25.5.
 *   - 1.5.: Friday netto 480, capped at the Soll of the week part 1.-3.5. (one contract day) = 375
 *   - 25.5.: Monday netto 240
 *   - 14.5.: Thursday is no usual day = 0
 *   - 5.5.: SICK without a shift, Tuesday netto 300
 *   - C_net = 6375 - 375 - 240 - 300 = 5460; May shifts = entries = 3 x 240 + 11 x 480 = 6000,
 *     balance 6000 - 5460 = 540.
 *
 * Fixed dates and a frozen clock throughout - no date relative to today.
 */
import { vi, describe, it, expect, beforeAll, afterAll } from "vitest";
import type { FastifyInstance } from "fastify";
import bcrypt from "bcryptjs";
import {
  getTestApp,
  closeTestApp,
  cleanupTestData,
  createTestSalon,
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
  openMonthCarryInKey,
  openMonthCarryInMinutes,
  openMonthCarryInMinutesForMany,
} from "../contexts/working-time-account/overtime-balance";
import { recalculateSnapshots } from "../contexts/working-time-account/recalculate-snapshots";
import { monthRangeUtc } from "../contexts/working-time-account/timezone";
import { computeOvertimeBalanceHours } from "../contexts/time-tracking/api/time-entries";

const TZ = "Europe/Berlin";
const AFTER_MAY = new Date("2026-06-15T10:00:00Z");
const MID_MAY = new Date("2026-05-20T10:00:00Z");
const utcDay = (dayStr: string) => new Date(`${dayStr}T00:00:00Z`);

/** `count` weekly dates, the first one `first`. */
const weekly = (first: string, count: number) =>
  Array.from({ length: count }, (_, i) =>
    new Date(utcDay(first).getTime() + i * 7 * 86_400_000).toISOString().slice(0, 10),
  );

/** The 13 Mondays, Tuesdays and Fridays before May 2026. */
const REF_MONDAYS = weekly("2026-02-02", 13);
const REF_TUESDAYS = weekly("2026-02-03", 13);
const REF_FRIDAYS = weekly("2026-01-30", 13);

type Times = [start: string, end: string];
const SHORT: Times = ["09:00", "13:00"]; // 240 netto
const FIVE_HOURS: Times = ["09:00", "14:00"]; // 300 netto
const AVERAGE: Times = ["09:00", "15:45"]; // 375 netto, the contract average day
const LONG: Times = ["08:00", "16:30"]; // 480 netto
const TEN_HOURS: Times = ["08:00", "18:45"]; // 600 netto

type WeekBody = {
  contractSollMinutesByEmp: Record<string, number> | null;
  leaveMinutesByEmp: Record<string, number>;
  absenceMinutesByEmp: Record<string, number>;
};

describe("Issues #1187 / #1189 - every reader computes the same SHIFT_BASED figure", () => {
  let app: FastifyInstance;
  let tenantId: string;
  let salonId: string;
  let adminToken: string;
  let sickTypeId: string;
  let personA: string;
  let personB: string;
  let personC: string;
  let fixedPerson: string;
  const suffix = "r1187-" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);

  async function frozen<T>(now: Date, run: () => Promise<T>): Promise<T> {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(now);
    try {
      return await run();
    } finally {
      vi.useRealTimers();
    }
  }

  async function createPerson(label: string, type: "SHIFT_BASED" | "FIXED_SCHEDULE") {
    const user = await app.prisma.user.create({
      data: { email: `${label}-${suffix}@test.de`, passwordHash: "unused", isActive: true },
    });
    const employee = await app.prisma.employee.create({
      data: {
        tenantId,
        userId: user.id,
        employeeNumber: `${label}-${suffix}`,
        firstName: label,
        lastName: "Readers1187",
        hireDate: utcDay("2024-01-01"),
      },
    });
    await grantSystemRole(app.prisma, { tenantId, userId: user.id, role: "EMPLOYEE" });
    const shiftBased = type === "SHIFT_BASED";
    const days = shiftBased ? [1, 2, 3, 5] : [1, 2, 3, 4, 5];
    const dayHours = shiftBased ? 6.25 : 8;
    const hours = (dow: number) => (days.includes(dow) ? dayHours : 0);
    await app.prisma.workSchedule.create({
      data: {
        employeeId: employee.id,
        type,
        weeklyHours: shiftBased ? 25 : 40,
        ...(shiftBased ? { contractWorkDaysPerWeek: 4, usualWorkDays: days } : {}),
        workDays: days,
        mondayHours: hours(1),
        tuesdayHours: hours(2),
        wednesdayHours: hours(3),
        thursdayHours: hours(4),
        fridayHours: hours(5),
        saturdayHours: 0,
        sundayHours: 0,
        validFrom: utcDay("2024-01-01"),
      },
    });
    await app.prisma.employeeSalonAssignment.create({
      data: {
        tenantId,
        employeeId: employee.id,
        salonId,
        kind: "HOME",
        validFrom: utcDay("2024-01-01"),
        validUntil: null,
        weekdays: [],
      },
    });
    await app.prisma.overtimeAccount.create({
      data: { employeeId: employee.id, balanceHours: 0 },
    });
    // January to April 2026 closed with a zero carry: May is the first open month.
    for (const month of [1, 2, 3, 4]) {
      const bounds = monthRangeUtc(2026, month, TZ);
      await app.prisma.saldoSnapshot.create({
        data: {
          employeeId: employee.id,
          periodType: "MONTHLY",
          periodStart: bounds.start,
          periodEnd: bounds.end,
          workedMinutes: 0,
          expectedMinutes: 0,
          balanceMinutes: 0,
          carryOver: 0,
          closedAt: utcDay("2026-05-01"),
        },
      });
    }
    return employee.id;
  }

  async function shifts(employeeId: string, days: string[], [startTime, endTime]: Times) {
    await app.prisma.shift.createMany({
      data: days.map((d) => ({ employeeId, salonId, date: utcDay(d), startTime, endTime })),
    });
  }

  /** 08:00-16:30 local with a 30-min break (480), or the SHORT shift (240) without one. */
  async function entries(employeeId: string, days: string[], times: Times) {
    const long = times === LONG;
    await app.prisma.timeEntry.createMany({
      data: days.map((d) => ({
        employeeId,
        date: utcDay(d),
        startTime: new Date(`${d}T${times[0]}:00+02:00`),
        endTime: new Date(`${d}T${times[1]}:00+02:00`),
        breakMinutes: long ? 30 : 0,
        type: "WORK" as const,
        source: "MANUAL" as const,
        salonId,
      })),
    });
  }

  async function absence(employeeId: string, from: string, to: string, days: number) {
    await app.prisma.absence.create({
      data: {
        employeeId,
        type: "OTHER",
        startDate: utcDay(from),
        endDate: utcDay(to),
        days,
        createdBy: employeeId,
      },
    });
  }

  beforeAll(async () => {
    app = await getTestApp();
    const prisma = app.prisma;
    const tenant = await prisma.tenant.create({
      data: { name: `Readers 1187 ${suffix}`, slug: suffix, federalState: "NIEDERSACHSEN" },
    });
    tenantId = tenant.id;
    salonId = (await createTestSalon(prisma, tenantId)).id;
    await prisma.tenantConfig.create({
      data: { tenantId, defaultVacationDays: 30, timezone: TZ },
    });

    const adminEmail = `admin-${suffix}@test.de`;
    const adminUser = await prisma.user.create({
      data: {
        email: adminEmail,
        passwordHash: await bcrypt.hash("test1234", 10),
        isActive: true,
      },
    });
    await prisma.employee.create({
      data: {
        tenantId,
        userId: adminUser.id,
        employeeNumber: `ADM-${suffix}`,
        firstName: "Admin",
        lastName: "Readers1187",
        hireDate: utcDay("2024-01-01"),
      },
    });
    await grantSystemRole(prisma, { tenantId, userId: adminUser.id, role: "ADMIN" });
    const login = await app.inject({
      method: "POST",
      url: "/api/v1/auth/login",
      payload: { email: adminEmail, password: "test1234" },
    });
    adminToken = JSON.parse(login.body).accessToken;

    sickTypeId = (
      await prisma.leaveType.create({
        data: { tenantId, code: "SICK", name: "Krank", isPaid: true, requiresApproval: false },
      })
    ).id;

    // ── Person A: the derivation of the header ──────────────────────────────
    personA = await createPerson("a", "SHIFT_BASED");
    await shifts(personA, REF_MONDAYS, SHORT);
    await shifts(personA, REF_TUESDAYS, FIVE_HOURS);
    await shifts(personA, REF_FRIDAYS, LONG);
    const mayMondays = ["2026-05-04", "2026-05-11", "2026-05-18"];
    const mayLong = [
      "2026-05-06",
      "2026-05-08",
      "2026-05-12",
      "2026-05-13",
      "2026-05-15",
      "2026-05-19",
      "2026-05-20",
      "2026-05-22",
      "2026-05-26",
      "2026-05-27",
      "2026-05-29",
    ];
    await shifts(personA, mayMondays, SHORT);
    await shifts(personA, mayLong, LONG);
    await entries(personA, mayMondays, SHORT);
    await entries(personA, mayLong, LONG);
    await prisma.leaveRequest.create({
      data: {
        employeeId: personA,
        leaveTypeId: sickTypeId,
        startDate: utcDay("2026-05-05"),
        endDate: utcDay("2026-05-05"),
        status: "APPROVED",
        days: 1,
      },
    });

    // ── Person B: a planned shift ON the holiday 1.5.; usual Monday = 375 ───
    personB = await createPerson("b", "SHIFT_BASED");
    // Without a Monday in the roster the 25.5. would relieve nothing (not a usual day).
    await shifts(personB, REF_MONDAYS, AVERAGE);
    await shifts(personB, ["2026-05-01"], SHORT);
    await shifts(personB, ["2026-05-06", "2026-05-13", "2026-05-27"], LONG);
    await entries(
      personB,
      [
        "2026-05-04",
        "2026-05-05",
        "2026-05-06",
        "2026-05-08",
        "2026-05-11",
        "2026-05-12",
        "2026-05-13",
        "2026-05-18",
        "2026-05-19", // 9 x 480 = 4320 up to the mid-May Stichtag
        "2026-05-20",
        "2026-05-22",
        "2026-05-26",
        "2026-05-28",
        "2026-05-29", // 14 x 480 = 6720 for the whole month
      ],
      LONG,
    );

    // ── Person C: long Mondays and an Absence over Tue-Fri of the holiday week ─
    personC = await createPerson("c", "SHIFT_BASED");
    await shifts(personC, REF_MONDAYS, TEN_HOURS);
    await shifts(personC, ["2026-05-06"], LONG);
    await entries(personC, ["2026-05-06"], LONG);
    await absence(personC, "2026-05-26", "2026-05-29", 3);

    // ── A FIXED_SCHEDULE control with an Absence over the holiday Monday ────
    fixedPerson = await createPerson("f", "FIXED_SCHEDULE");
    await absence(fixedPerson, "2026-05-25", "2026-05-26", 1);
  });

  afterAll(async () => {
    vi.useRealTimers();
    try {
      await cleanupTestData(app, tenantId);
    } catch (err) {
      console.error("Readers 1187 cleanup failed:", err);
    }
    await closeTestApp();
  });

  const MAY_SNAPSHOT_WHERE = (employeeId: string) => ({
    employeeId,
    periodType: "MONTHLY" as const,
    periodEnd: monthRangeUtc(2026, 5, TZ).end,
    superseded: false,
  });

  async function closeMay(employeeId: string) {
    return frozen(AFTER_MAY, async () => {
      const res = await app.inject({
        method: "POST",
        url: "/api/v1/overtime/close-month",
        headers: { authorization: `Bearer ${reissueTokenNow(app, adminToken)}` },
        payload: { employeeId, year: 2026, month: 5, confirmGaps: true },
      });
      expect(res.statusCode, res.body).toBe(201);
      return app.prisma.saldoSnapshot.findFirstOrThrow({ where: MAY_SNAPSHOT_WHERE(employeeId) });
    });
  }

  async function getWeek(query = ""): Promise<WeekBody> {
    const res = await app.inject({
      method: "GET",
      url: `/api/v1/shifts/week?date=2026-05-25${query}`,
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(res.statusCode, res.body).toBe(200);
    return JSON.parse(res.body) as WeekBody;
  }

  const coreWeekSoll = async (employeeId: string) =>
    (await computeWeekProgress(app, employeeId, new Date("2026-05-25T10:00:00Z")))!.weekSollMinutes;

  // ── Roster ──────────────────────────────────────────────────────────────

  it("roster: the holiday relief enters the contract Soll only, like the week progress", async () => {
    const body = await getWeek();
    // 1500 - Monday netto 240
    expect(body.contractSollMinutesByEmp![personA]).toBe(1260);
    expect(await coreWeekSoll(personA)).toBe(1260);
    expect(body.leaveMinutesByEmp[personA]).toBeUndefined();
    expect(body.absenceMinutesByEmp[personA]).toBeUndefined();
    // B: holiday without a shift that week, Monday netto 375 in the reference weeks
    expect(body.contractSollMinutesByEmp![personB]).toBe(1125);
    expect(await coreWeekSoll(personB)).toBe(1125);
  });

  it("roster: absences and the holiday never exceed the week's contract Soll", async () => {
    const body = await getWeek();
    // Tue-Fri = 3 contract days (1125); the holiday gets the 375 that are left, not its 600
    expect(body.absenceMinutesByEmp[personC]).toBe(1125);
    expect(body.leaveMinutesByEmp[personC]).toBeUndefined();
    expect(body.contractSollMinutesByEmp![personC]).toBe(0);
    expect(await coreWeekSoll(personC)).toBe(0);
  });

  it("roster: a FIXED_SCHEDULE person keeps the previous figures", async () => {
    const body = await getWeek();
    expect(body.contractSollMinutesByEmp![fixedPerson]).toBeUndefined();
    // the holiday Monday stays excluded from the absence: Tuesday only
    expect(body.absenceMinutesByEmp[fixedPerson]).toBe(480);
    expect(await coreWeekSoll(fixedPerson)).toBe(1440);
  });

  it("roster: no contract Soll under a salon filter", async () => {
    const body = await getWeek(`&salonId=${salonId}`);
    expect(body.contractSollMinutesByEmp).toBeNull();
  });

  // ── Open month ──────────────────────────────────────────────────────────

  it("live saldo and month series agree mid-month and hold the whole month's holidays", async () => {
    await frozen(MID_MAY, async () => {
      const series = await computeMonthSaldo(app, personA, 2026, 5);
      // to date: shifts 3600 of 6000, C_toDate = round(5460 x 3600 / 6000) = 3276
      expect(series.days.at(-1)!.date).toBe("2026-05-19");
      expect(series.expectedMinutes).toBe(3276);
      expect(series.workedMinutes).toBe(3600);
      expect(series.days.at(-1)!.cumulativeSaldoMinutes).toBe(324);
      expect(await computeOvertimeBalanceHours(app, personA)).toBeCloseTo(324 / 60, 4);
    });
  });

  it("a planned shift on a holiday is no roster progress and no period roster", async () => {
    await frozen(MID_MAY, async () => {
      const series = await computeMonthSaldo(app, personB, 2026, 5);
      // C_net = 6375 - 240 (netto of the 1.5. shift) - 375 (25.5.) = 5760; roster without the 1.5.:
      // 960 of 1440, C_toDate = 3840; worked 4320.
      expect(series.expectedMinutes).toBe(3840);
      expect(series.days.at(-1)!.cumulativeSaldoMinutes).toBe(480);
      expect(await computeOvertimeBalanceHours(app, personB)).toBeCloseTo(480 / 60, 4);
    });
  });

  it("at month end the series, the live saldo and the report figures hold the close figures", async () => {
    await frozen(new Date("2026-06-01T10:00:00Z"), async () => {
      const series = await computeMonthSaldo(app, personB, 2026, 5);
      expect(series.expectedMinutes).toBe(5760);
      expect(series.balanceMinutes).toBe(960);
      expect(await computeOvertimeBalanceHours(app, personB)).toBeCloseTo(960 / 60, 4);
    });
  });

  it("report figures and carry-in of the open May: single equals bulk", async () => {
    await frozen(AFTER_MAY, async () => {
      const ids = [personA, personB, personC];
      const figures = await computeMonthReportFiguresForMany(
        app,
        tenantId,
        ids.map((employeeId) => ({ employeeId, year: 2026, month: 5 })),
      );
      const carries = await openMonthCarryInMinutesForMany(
        app,
        tenantId,
        ids.map((employeeId) => ({ employeeId, year: 2026, month: 6 })),
      );
      const expected = [
        { id: personA, expectedMinutes: 5460, balance: 540 },
        { id: personB, expectedMinutes: 5760, balance: 960 },
        // 6375 - 1125 (absence) - 375 (25.5., capped from 600) - 375 (1.5.) = 4500. Friday is in
        // C's Angabe, so 1.5. is usual although the roster held Mondays only: the average day.
        { id: personC, expectedMinutes: 4500, balance: 0 },
      ];
      for (const { id, expectedMinutes, balance } of expected) {
        const single = await computeMonthReportFigures(app, id, 2026, 5);
        expect(single.confirmed).toBe(false);
        expect(single.expectedMinutes).toBe(expectedMinutes);
        expect(single.balanceMinutes).toBe(balance);
        expect(figures.get(monthReportFiguresKey(id, 2026, 5))).toEqual(single);
        expect(await openMonthCarryInMinutes(app, id, 2026, 6)).toBe(balance);
        expect(carries.get(openMonthCarryInKey(id, 2026, 6))).toBe(balance);
      }
    });
  });

  // ── Closed month ────────────────────────────────────────────────────────

  it("the manual close stores the same figures, and the recalculation reproduces them", async () => {
    for (const [id, expectedMinutes, balance] of [
      [personA, 5460, 540],
      [personB, 5760, 960],
      [personC, 4500, 0],
    ] as const) {
      const closed = await closeMay(id);
      expect(closed.expectedMinutes).toBe(expectedMinutes);
      expect(closed.balanceMinutes).toBe(balance);
      expect(closed.carryOver).toBe(balance);

      // Unlock and spoil the stored Soll, so the recalculation has to compute it again.
      await app.prisma.timeEntry.updateMany({
        where: { employeeId: id, deletedAt: null },
        data: { isLocked: false, lockedAt: null },
      });
      await app.prisma.saldoSnapshot.update({
        where: { id: closed.id },
        data: { expectedMinutes: 0 },
      });
      await frozen(AFTER_MAY, () =>
        recalculateSnapshots(app, id, monthRangeUtc(2026, 5, TZ).start),
      );
      const recalculated = await app.prisma.saldoSnapshot.findFirstOrThrow({
        where: MAY_SNAPSHOT_WHERE(id),
      });
      expect(recalculated.id).not.toBe(closed.id);
      expect(recalculated.expectedMinutes).toBe(expectedMinutes);
      expect(recalculated.balanceMinutes).toBe(balance);
      expect(recalculated.carryOver).toBe(balance);
    }
  });
});
