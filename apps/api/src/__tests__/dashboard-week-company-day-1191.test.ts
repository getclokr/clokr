/**
 * Issue #1191 - the company rule for 24./31.12. read through `computeWeekProgress` (the dashboard
 * week block and the clock's day goal) and `GET /api/v1/holidays`.
 *
 * Week 21.-27.12.2026: Thu 24.12. is the company date, Fri 25.12. a statutory holiday everywhere.
 * Fixed dates throughout - no date relative to today.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from "vitest";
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

const utcDay = (dayStr: string) => new Date(`${dayStr}T00:00:00Z`);
const NOW = new Date("2026-12-22T10:00:00Z");
const ON_THE_EVE = new Date("2026-12-24T10:00:00Z");
const MO_FR = [1, 2, 3, 4, 5];

const SHIFT_25H = {
  type: "SHIFT_BASED" as const,
  weeklyHours: 25,
  contractWorkDaysPerWeek: 4,
  usualWorkDays: MO_FR,
  workDays: MO_FR,
  mondayHours: 5,
  tuesdayHours: 5,
  wednesdayHours: 5,
  thursdayHours: 5,
  fridayHours: 5,
  saturdayHours: 0,
  sundayHours: 0,
};

const FIXED_40H = {
  type: "FIXED_SCHEDULE" as const,
  weeklyHours: 40,
  workDays: MO_FR,
  mondayHours: 8,
  tuesdayHours: 8,
  wednesdayHours: 8,
  thursdayHours: 8,
  fridayHours: 8,
  saturdayHours: 0,
  sundayHours: 0,
};

type Rules = {
  christmasEveRule?: string;
  newYearsEveRule?: string;
  holidayRulesValidFromYear?: number | null;
};

describe("Issue #1191 - company rule in the week Soll, the day goal and the holiday display", () => {
  let app: FastifyInstance;
  let seed: Awaited<ReturnType<typeof seedTestData>>;

  beforeAll(async () => {
    app = await getTestApp();
    seed = await seedTestData(app, "cday1191");
  });

  afterEach(async () => {
    vi.useRealTimers();
    await setRules({});
    await app.prisma.publicHoliday.deleteMany({ where: { tenantId: seed.tenant.id } });
  });

  afterAll(async () => {
    try {
      await cleanupTestData(app, seed.tenant.id);
    } catch (err) {
      console.error("Cleanup failed:", err);
    }
    await closeTestApp();
  });

  async function setRules(rules: Rules): Promise<void> {
    await app.prisma.tenantConfig.update({
      where: { tenantId: seed.tenant.id },
      data: {
        christmasEveRule: "NORMAL",
        newYearsEveRule: "NORMAL",
        holidayRulesValidFromYear: 2026,
        ...rules,
      },
    });
  }

  async function createPerson(
    label: string,
    schedule: typeof SHIFT_25H | typeof FIXED_40H,
    shiftDays: string[] = [],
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
        lastName: "CompanyDay1191",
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
    if (shiftDays.length > 0) {
      await app.prisma.shift.createMany({
        data: shiftDays.map((day) => ({
          employeeId: employee.id,
          salonId: seed.salonId,
          date: utcDay(day),
          startTime: "08:00",
          endTime: "12:00",
        })),
      });
    }
    return employee.id;
  }

  const weekSoll = async (employeeId: string, now = NOW) =>
    (await computeWeekProgress(app, employeeId, now))!.weekSollMinutes;

  const CASES: Array<[string, Rules, number, number]> = [
    ["NORMAL", {}, 1920, 1125],
    ["FULL_DAY_OFF", { christmasEveRule: "FULL_DAY_OFF" }, 1440, 750],
    ["HALF_DAY", { christmasEveRule: "HALF_DAY" }, 1680, 937],
    [
      "FULL_DAY_OFF valid from 2027",
      { christmasEveRule: "FULL_DAY_OFF", holidayRulesValidFromYear: 2027 },
      1920,
      1125,
    ],
    [
      "FULL_DAY_OFF with an empty valid-from year",
      { christmasEveRule: "FULL_DAY_OFF", holidayRulesValidFromYear: null },
      1440,
      750,
    ],
  ];

  it.each(CASES)("week Soll under %s", async (_label, rules, fixed, shiftBased) => {
    await setRules(rules);
    const fixedId = await createPerson("fixed-week", FIXED_40H);
    const shiftId = await createPerson("shift-week", SHIFT_25H);
    expect(await weekSoll(fixedId)).toBe(fixed);
    expect(await weekSoll(shiftId)).toBe(shiftBased);
  });

  it("a manual holiday on 24.12. wins over HALF_DAY", async () => {
    await setRules({ christmasEveRule: "HALF_DAY" });
    await app.prisma.publicHoliday.create({
      data: {
        tenantId: seed.tenant.id,
        salonId: seed.salonId,
        date: utcDay("2026-12-24"),
        name: "Betriebsfeiertag",
        federalState: "NIEDERSACHSEN",
        year: 2026,
      },
    });
    const fixedId = await createPerson("fixed-manual", FIXED_40H);
    expect(await weekSoll(fixedId)).toBe(1440);
  });

  it.each([
    ["FULL_DAY_OFF", 0],
    ["HALF_DAY", 240],
  ] as const)("day goal on 24.12. under %s is %i", async (rule, goal) => {
    await setRules({ christmasEveRule: rule });
    const fixedId = await createPerson("fixed-goal", FIXED_40H);
    const shiftId = await createPerson("shift-goal", SHIFT_25H, ["2026-12-24"]);
    for (const id of [fixedId, shiftId]) {
      expect((await computeWeekProgress(app, id, ON_THE_EVE))!.todaySollMinutes).toBe(goal);
    }
  });

  async function holidayList(year: number) {
    const res = await app.inject({
      method: "GET",
      url: `/api/v1/holidays?year=${year}`,
      headers: { authorization: `Bearer ${reissueTokenNow(app, seed.adminToken)}` },
    });
    expect(res.statusCode).toBe(200);
    return (res.json() as Array<{ id: string; name: string; date: string }>).map((h) => ({
      id: h.id,
      name: h.name,
      date: h.date,
    }));
  }

  const companyOnly = (list: Array<{ id: string; name: string }>) =>
    list.filter((h) => h.id.startsWith("company-")).map((h) => [h.id, h.name]);

  it("GET /holidays lists the company days from the valid-from year on, in date order", async () => {
    await setRules({ christmasEveRule: "FULL_DAY_OFF", newYearsEveRule: "HALF_DAY" });
    const list = await holidayList(2026);
    expect(companyOnly(list)).toEqual([
      ["company-2026-12-24", "Heiligabend (frei)"],
      ["company-2026-12-31", "Silvester (halber Tag)"],
    ]);
    expect(list.map((h) => h.date)).toEqual(list.map((h) => h.date).sort());
    expect(companyOnly(await holidayList(2025))).toEqual([]);
  });

  it("GET /holidays reads an empty valid-from year as 2026, whatever today is", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2028-03-01T09:00:00Z"));
    await setRules({
      christmasEveRule: "HALF_DAY",
      newYearsEveRule: "FULL_DAY_OFF",
      holidayRulesValidFromYear: null,
    });
    expect(companyOnly(await holidayList(2026))).toEqual([
      ["company-2026-12-24", "Heiligabend (halber Tag)"],
      ["company-2026-12-31", "Silvester (frei)"],
    ]);
    expect(companyOnly(await holidayList(2025))).toEqual([]);
  });
});
