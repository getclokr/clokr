/**
 * Issue #1188 (owner decision 22.12.2026) - the clock's day goal (`today.sollMinutes` of
 * GET /dashboard = `computeWeekProgress().todaySollMinutes`) of a SHIFT_BASED person is today's
 * planned roster netto after relief, computed by the working-time account core
 * (`closeEmployeeMonth().rosterGoalMinutes`), not the contract average day.
 *
 * Fixture: SHIFT_BASED 25 h, contract 4 days Mo/Di/Mi/Fr (average day 375), one past week that is
 * holiday-free and inside one calendar month. Production case: a shift 08:30-13:00 (270 netto) on
 * the Monday showed "Soll heute" 375 before the fix, and a usual workday without a shift showed 375
 * as well.
 *
 * The week figures (week Soll, to-date Soll and Ist) keep the contract average and are pinned on
 * both sides of the fix.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { fromZonedTime } from "date-fns-tz";
import { getTestApp, closeTestApp, seedTestData, cleanupTestData, grantSystemRole } from "./setup";
import { addDaysStr, holidayFreeMondayStr, todayStr, TEST_TZ } from "./test-dates";
import { computeWeekProgress } from "../contexts/working-time-account";

/** SHIFT_BASED 25 h, 4 contract days Mo/Di/Mi/Fr -> average day 375 minutes. */
const SHIFT_25H = {
  type: "SHIFT_BASED" as const,
  weeklyHours: 25,
  contractWorkDaysPerWeek: 4,
  usualWorkDays: [1, 2, 3, 5],
  workDays: [1, 2, 3, 5],
  mondayHours: 6.25,
  tuesdayHours: 6.25,
  wednesdayHours: 6.25,
  thursdayHours: 0,
  fridayHours: 6.25,
  saturdayHours: 0,
  sundayHours: 0,
};

describe("Issue #1188 - SHIFT_BASED day goal is the planned shift", () => {
  let app: FastifyInstance;
  let seed: Awaited<ReturnType<typeof seedTestData>>;
  // a PAST week (a future instant would outlive the token): holiday-free, inside one month
  const monday = holidayFreeMondayStr(-12, "NI", (m) => {
    const sunday = addDaysStr(m, 6);
    return sunday.slice(0, 7) === m.slice(0, 7) && sunday < todayStr();
  });
  /** The day `offset` days after the fixture Monday. */
  const day = (offset: number) => addDaysStr(monday, offset);
  const at10 = (dayStr: string) => fromZonedTime(`${dayStr}T10:00:00`, TEST_TZ);
  const utcDay = (dayStr: string) => new Date(`${dayStr}T00:00:00Z`);

  async function seedShift(employeeId: string, offset: number, start: string, end: string) {
    await app.prisma.shift.create({
      data: {
        employeeId,
        salonId: seed.salonId,
        date: utcDay(day(offset)),
        startTime: start,
        endTime: end,
      },
    });
  }

  beforeAll(async () => {
    app = await getTestApp();
    seed = await seedTestData(app, "tsoll1188");
    await app.prisma.workSchedule.updateMany({
      where: { employeeId: seed.employee.id },
      data: SHIFT_25H,
    });
    await seedShift(seed.employee.id, 0, "08:30", "13:00");
  });

  afterAll(async () => {
    try {
      await cleanupTestData(app, seed.tenant.id);
    } catch (err) {
      console.error("Cleanup failed:", err);
    }
    await closeTestApp();
  });

  async function sollOn(dayStr: string): Promise<number | null> {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(at10(dayStr));
    try {
      const res = await app.inject({
        method: "GET",
        url: "/api/v1/dashboard",
        headers: { authorization: `Bearer ${seed.empToken}` },
      });
      expect(res.statusCode, res.body).toBe(200);
      return (res.json() as { today: { sollMinutes: number | null } }).today.sollMinutes;
    } finally {
      vi.useRealTimers();
    }
  }

  it("shows the planned shift netto as the day goal (08:30-13:00 = 270, not the average 375)", async () => {
    expect(await sollOn(day(0))).toBe(270);
  });

  it("has no day goal on a usual workday without a planned shift", async () => {
    expect(await sollOn(day(2))).toBe(0);
  });

  it("keeps the week figures on the contract average", async () => {
    // Friday: week Soll 4 x 375; to-date Mon-Thu holds three contract days; nothing recorded
    const progress = await computeWeekProgress(app, seed.employee.id, at10(day(4)));
    expect(progress).toMatchObject({
      weekSollMinutes: 1500,
      toDateSollMinutes: 1125,
      toDateWorkedMinutes: 0,
    });
  });

  it("has no day goal on the Friday without a shift", async () => {
    const progress = await computeWeekProgress(app, seed.employee.id, at10(day(4)));
    expect(progress!.todaySollMinutes).toBe(0);
  });

  describe("relief and shift shapes", () => {
    let sickTypeId: string;

    beforeAll(async () => {
      const sick = await app.prisma.leaveType.create({
        data: {
          tenantId: seed.tenant.id,
          code: "SICK",
          name: "Krank",
          isPaid: true,
          requiresApproval: false,
          color: "#3B82F6",
        },
      });
      sickTypeId = sick.id;
    });

    async function createPerson(label: string, birthDate: string | null = null) {
      const suffix = `${label}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
      const user = await app.prisma.user.create({
        data: { email: `${suffix}@test.de`, passwordHash: "unused", isActive: true },
      });
      const employee = await app.prisma.employee.create({
        data: {
          tenantId: seed.tenant.id,
          userId: user.id,
          employeeNumber: suffix,
          firstName: label,
          lastName: "Goal1188",
          hireDate: utcDay("2024-01-01"),
          birthDate: birthDate ? utcDay(birthDate) : null,
        },
      });
      await grantSystemRole(app.prisma, {
        tenantId: seed.tenant.id,
        userId: user.id,
        role: "EMPLOYEE",
      });
      await app.prisma.workSchedule.create({
        data: { employeeId: employee.id, ...SHIFT_25H, validFrom: utcDay("2024-01-01") },
      });
      await app.prisma.employeeSalonAssignment.create({
        data: {
          tenantId: seed.tenant.id,
          employeeId: employee.id,
          salonId: seed.salonId,
          kind: "HOME",
          validFrom: utcDay("2024-01-01"),
          validUntil: null,
          weekdays: [],
        },
      });
      await app.prisma.overtimeAccount.create({
        data: { employeeId: employee.id, balanceHours: 0 },
      });
      return employee.id;
    }

    async function seedLeave(
      employeeId: string,
      leaveTypeId: string,
      offset: number,
      halfDay: boolean,
    ) {
      await app.prisma.leaveRequest.create({
        data: {
          employeeId,
          leaveTypeId,
          startDate: utcDay(day(offset)),
          endDate: utcDay(day(offset)),
          halfDay,
          status: "APPROVED",
          days: halfDay ? 0.5 : 1,
        },
      });
    }

    async function goalOn(employeeId: string, offset: number): Promise<number> {
      const progress = await computeWeekProgress(app, employeeId, at10(day(offset)));
      return progress!.todaySollMinutes;
    }

    it("shows the netto of a longer shift, a short shift and two shifts of one day", async () => {
      const id = await createPerson("Q");
      await seedShift(id, 1, "08:00", "17:00"); // 540 brutto, 30 min break
      await seedShift(id, 2, "08:00", "13:00"); // no break for an adult
      await seedShift(id, 4, "08:00", "11:00");
      await seedShift(id, 4, "14:00", "18:00");

      expect(await goalOn(id, 1)).toBe(510);
      expect(await goalOn(id, 2)).toBe(300);
      expect(await goalOn(id, 4)).toBe(420);
    });

    it("has no day goal on a holiday at the work location, even with a shift", async () => {
      const id = await createPerson("H");
      await seedShift(id, 3, "09:00", "14:00");
      await app.prisma.publicHoliday.create({
        data: {
          tenantId: seed.tenant.id,
          salonId: seed.salonId,
          date: utcDay(day(3)),
          name: "Feiertag 1188",
          federalState: "NIEDERSACHSEN",
          year: Number(day(3).slice(0, 4)),
        },
      });

      expect(await goalOn(id, 3)).toBe(0);
    });

    it("has no day goal on a full leave day and half the shift on a half day", async () => {
      const id = await createPerson("V");
      for (const offset of [0, 1, 2]) await seedShift(id, offset, "08:00", "17:00"); // 510 netto
      await seedLeave(id, seed.vacationType.id, 0, false);
      await seedLeave(id, seed.vacationType.id, 1, true);
      await seedLeave(id, sickTypeId, 2, true);

      expect(await goalOn(id, 0)).toBe(0);
      expect(await goalOn(id, 1)).toBe(255);
      expect(await goalOn(id, 2)).toBe(255);
    });

    it("nets a minor's shift with the § 11 JArbSchG break", async () => {
      const sixteenYearsBefore = `${Number(monday.slice(0, 4)) - 16}${monday.slice(4)}`;
      const id = await createPerson("K", sixteenYearsBefore);
      await seedShift(id, 1, "08:00", "13:00"); // 300 brutto, over 4.5 h -> 30 min break

      expect(await goalOn(id, 1)).toBe(270);
    });
  });
});
