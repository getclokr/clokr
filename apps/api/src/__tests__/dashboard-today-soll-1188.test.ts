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
import { getTestApp, closeTestApp, seedTestData, cleanupTestData } from "./setup";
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
});
