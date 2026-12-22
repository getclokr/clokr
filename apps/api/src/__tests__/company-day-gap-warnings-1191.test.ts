/**
 * Issue #1191 - a `FULL_DAY_OFF` company date is never a missing day in the two gap-warning jobs
 * (end-of-month reminder to the person, start-of-month reminder to the manager).
 *
 * December 2026: the person has a WORK entry on every Mo-Fr day except 24.12. and the statutory
 * 25.12.; `newYearsEveRule` is NORMAL, so 31.12. is an ordinary workday with an entry. Only the
 * Christmas-Eve rule decides whether 24.12. is a gap. Fake `Date` only, one isolated tenant per case.
 */
import { vi, describe, it, expect, beforeAll, afterAll, afterEach } from "vitest";
import type { FastifyInstance } from "fastify";
import {
  getTestApp,
  closeTestApp,
  cleanupTestData,
  createTestSalon,
  salonIdForEmployee,
  grantSystemRole,
} from "./setup";

const DEC_2026_WORKDAYS = [
  1, 2, 3, 4, 7, 8, 9, 10, 11, 14, 15, 16, 17, 18, 21, 22, 23, 28, 29, 30, 31,
].map((d) => `2026-12-${String(d).padStart(2, "0")}`);
const MONTH_END_RUN = new Date("2026-12-29T07:00:00.000Z");
const NEXT_MONTH_RUN = new Date("2027-01-02T07:00:00.000Z");

describe("Issue #1191 - gap warnings and the company rule", () => {
  let app: FastifyInstance;
  const tenantIds: string[] = [];

  beforeAll(async () => {
    app = await getTestApp();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  afterAll(async () => {
    for (const tenantId of tenantIds) {
      try {
        await cleanupTestData(app, tenantId);
      } catch (err) {
        console.error("Cleanup failed:", err);
      }
    }
    await closeTestApp();
  });

  async function seedPerson(tenantId: string, label: string, exempt: boolean) {
    const suffix = `${label}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    const user = await app.prisma.user.create({
      data: { email: `${suffix}@test.de`, passwordHash: "unused", isActive: true },
    });
    const employee = await app.prisma.employee.create({
      data: {
        tenantId,
        userId: user.id,
        employeeNumber: suffix,
        firstName: label,
        lastName: "Gap1191",
        hireDate: new Date("2024-01-01"),
        isTimeTrackingExempt: exempt,
      },
    });
    await app.prisma.workSchedule.create({
      data: {
        employeeId: employee.id,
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
        validFrom: new Date("2024-01-01"),
      },
    });
    await app.prisma.overtimeAccount.create({ data: { employeeId: employee.id, balanceHours: 0 } });
    return { user, employee };
  }

  async function seedTenantWithRule(christmasEveRule: string) {
    const s = `gap1191-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    const tenant = await app.prisma.tenant.create({
      data: { name: `Gap1191 ${s}`, slug: s, federalState: "NIEDERSACHSEN" },
    });
    tenantIds.push(tenant.id);
    await createTestSalon(app.prisma, tenant.id);
    await app.prisma.tenantConfig.create({
      data: {
        tenantId: tenant.id,
        timezone: "Europe/Berlin",
        christmasEveRule,
        newYearsEveRule: "NORMAL",
        holidayRulesValidFromYear: 2026,
      },
    });
    // The manager records no time, so only the person under test can have gaps.
    const manager = await seedPerson(tenant.id, "manager", true);
    await grantSystemRole(app.prisma, {
      tenantId: tenant.id,
      userId: manager.user.id,
      role: "MANAGER",
    });
    const person = await seedPerson(tenant.id, "person", false);
    await grantSystemRole(app.prisma, {
      tenantId: tenant.id,
      userId: person.user.id,
      role: "EMPLOYEE",
    });
    const salonId = await salonIdForEmployee(app.prisma, person.employee.id);
    for (const day of DEC_2026_WORKDAYS) {
      await app.prisma.timeEntry.create({
        data: {
          employeeId: person.employee.id,
          date: new Date(`${day}T00:00:00Z`),
          startTime: new Date(`${day}T07:00:00Z`),
          endTime: new Date(`${day}T15:30:00Z`),
          breakMinutes: 30,
          source: "MANUAL",
          salonId,
        },
      });
    }
    return { manager, person };
  }

  const notificationsOf = (userId: string, type: string) =>
    app.prisma.notification.findMany({ where: { userId, type }, select: { id: true } });

  it.each([
    ["FULL_DAY_OFF", 0],
    ["NORMAL", 1],
  ])(
    "christmasEveRule %s: %i reminder(s) to the person and to the manager",
    async (rule, count) => {
      const { manager, person } = await seedTenantWithRule(rule);

      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(MONTH_END_RUN);
      await app.tryEndOfMonthGapReminder();
      expect(await notificationsOf(person.user.id, "GAP_WARNING_EMPLOYEE")).toHaveLength(count);

      vi.setSystemTime(NEXT_MONTH_RUN);
      await app.tryBeginningOfMonthGapReminder();
      expect(await notificationsOf(manager.user.id, "GAP_WARNING_MANAGER")).toHaveLength(count);
    },
  );
});
