/**
 * Issue #1187 - a holiday at the work location on a usual SHIFT_BASED workday reduces the week Soll
 * by the lost time (§ 2 Abs. 1 EFZG), read through `computeWeekProgress` (the dashboard week block).
 *
 * Fixture: SHIFT_BASED 25 h, contract 4 days Mo/Di/Mi/Fr (average day 375), week 21.-27.12.2026,
 * Fri 25.12. a holiday in every Bundesland. Measured case: the week showed 1500 instead of 1125.
 * Fixed dates throughout - no date relative to today.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import type { FastifyInstance } from "fastify";
import { getTestApp, closeTestApp, seedTestData, cleanupTestData, grantSystemRole } from "./setup";
import { computeWeekProgress } from "../contexts/working-time-account";

const utcDay = (dayStr: string) => new Date(`${dayStr}T00:00:00Z`);
const NOW = new Date("2026-12-22T10:00:00Z");

/** The same weekday as `dayStr` in each of the 13 weeks before it. */
const weeksBefore = (dayStr: string) =>
  Array.from({ length: 13 }, (_, i) =>
    new Date(utcDay(dayStr).getTime() - (i + 1) * 7 * 86_400_000).toISOString().slice(0, 10),
  );

/** The 13 Fridays before the fixture week (25.9. - 18.12.2026). */
const FRIDAYS = weeksBefore("2026-12-25");
/** The Mondays, Tuesdays and Wednesdays before the fixture week: a roster that never used Fridays. */
const MON_TO_WED = ["2026-12-21", "2026-12-22", "2026-12-23"].flatMap(weeksBefore);

function shiftSchedule(usualWorkDays: number[]) {
  const hours = (dow: number) => (usualWorkDays.includes(dow) ? 6.25 : 0);
  return {
    type: "SHIFT_BASED" as const,
    weeklyHours: 25,
    contractWorkDaysPerWeek: 4,
    usualWorkDays,
    workDays: usualWorkDays,
    mondayHours: hours(1),
    tuesdayHours: hours(2),
    wednesdayHours: hours(3),
    thursdayHours: hours(4),
    fridayHours: hours(5),
    saturdayHours: 0,
    sundayHours: 0,
  };
}

const FIXED_40H = {
  type: "FIXED_SCHEDULE" as const,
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

describe("Issue #1187 - SHIFT_BASED week Soll of a holiday week", () => {
  let app: FastifyInstance;
  let seed: Awaited<ReturnType<typeof seedTestData>>;

  beforeAll(async () => {
    app = await getTestApp();
    seed = await seedTestData(app, "hol1187");
  });

  afterAll(async () => {
    try {
      await cleanupTestData(app, seed.tenant.id);
    } catch (err) {
      console.error("Cleanup failed:", err);
    }
    await closeTestApp();
  });

  async function createPerson(
    label: string,
    schedule: ReturnType<typeof shiftSchedule> | typeof FIXED_40H,
    referenceDays: string[] = [],
  ): Promise<string> {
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
        lastName: "Holiday1187",
        hireDate: utcDay("2024-01-01"),
      },
    });
    await grantSystemRole(app.prisma, {
      tenantId: seed.tenant.id,
      userId: user.id,
      role: "EMPLOYEE",
    });
    await app.prisma.workSchedule.create({
      data: { employeeId: employee.id, ...schedule, validFrom: utcDay("2024-01-01") },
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
    if (referenceDays.length > 0) {
      await app.prisma.shift.createMany({
        data: referenceDays.map((day) => ({
          employeeId: employee.id,
          salonId: seed.salonId,
          date: utcDay(day),
          startTime: "08:00",
          endTime: "16:30",
        })),
      });
    }
    return employee.id;
  }

  async function weekSoll(employeeId: string): Promise<number> {
    const progress = await computeWeekProgress(app, employeeId, NOW);
    return progress!.weekSollMinutes;
  }

  it("relieves the contract average day when no Friday shift was planned before (1125)", async () => {
    const id = await createPerson("plain", shiftSchedule([1, 2, 3, 5]));
    expect(await weekSoll(id)).toBe(1125);
  });

  it("relieves the Friday of the Angabe although the roster only used Mon-Wed (1125)", async () => {
    const id = await createPerson("monwed", shiftSchedule([1, 2, 3, 5]), MON_TO_WED);
    expect(await weekSoll(id)).toBe(1125);
  });

  it("relieves the usual Friday netto of the 13 preceding weeks (1020)", async () => {
    const id = await createPerson("fridays", shiftSchedule([1, 2, 3, 5]), FRIDAYS);
    expect(await weekSoll(id)).toBe(1020);
  });

  it("has no day goal on the holiday", async () => {
    const id = await createPerson("goal", shiftSchedule([1, 2, 3, 5]), FRIDAYS);
    const progress = await computeWeekProgress(app, id, new Date("2026-12-25T10:00:00Z"));
    expect(progress!.todaySollMinutes).toBe(0);
  });

  // Issue #1191 supersedes #1187 D4: the company rule now reduces the Soll. SHIFT Angabe
  // [1,2,3,4]: Fri 25.12. is outside the Angabe and relieves 0; Thu 24.12. relieves the average day
  // 375 (FULL) or Math.round(187.5) = 188 (HALF) off 1500. FIXED: 1920 - 480 / - 240.
  it.each([
    ["HALF_DAY", 1312, 1680],
    ["FULL_DAY_OFF", 1125, 1440],
  ] as const)(
    "24.12. reduces the week under the company rule %s (#1191)",
    async (rule, shiftSoll, fixedSoll) => {
      await app.prisma.tenantConfig.update({
        where: { tenantId: seed.tenant.id },
        data: { christmasEveRule: rule },
      });
      // Thursday is a usual day, Friday is not: only the 24.12. can relieve anything.
      const shiftId = await createPerson(`eve-${rule}`, shiftSchedule([1, 2, 3, 4]));
      const fixedId = await createPerson(`fixed-${rule}`, FIXED_40H);
      expect(await weekSoll(shiftId)).toBe(shiftSoll);
      expect(await weekSoll(fixedId)).toBe(fixedSoll);
    },
  );
});
