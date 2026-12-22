/**
 * Issue #1191 (D-06) - the leave price follows the company rule 24./31.12.: a `FULL_DAY_OFF` date
 * costs no leave day (like a holiday), a `HALF_DAY` date half of what it costs, a half-day request
 * on it 0 respectively 0.5. Priced only in `resolveLeaveDays`; the non-SHIFT Überstundenausgleich
 * minutes (`scheduledLeaveMinutes`) mirror the saldo credit.
 *
 * December 2026: Mon 21. - Thu 24.12., Fri 25. and Sat 26.12. statutory. Fixed dates only; the route
 * cases fake `Date` so the requested days lie in the future. Synthetic data.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from "vitest";
import bcrypt from "bcryptjs";
import type { FastifyInstance } from "fastify";
import {
  getTestApp,
  closeTestApp,
  seedTestData,
  seedEntitlementYears,
  cleanupTestData,
  grantSystemRole,
  reissueTokenNow,
} from "./setup";
import { getHolidayMap, resolveLeaveDays } from "../contexts/absence/leave-days";
import { scheduledLeaveMinutes } from "../contexts/absence/overtime-comp-minutes";

const TZ = "Europe/Berlin";
const utcDay = (day: string) => new Date(`${day}T00:00:00Z`);
const dec = (d: number) => `2026-12-${String(d).padStart(2, "0")}`;
const MO_FR = [1, 2, 3, 4, 5];

const hours = (h: number) => ({
  mondayHours: h,
  tuesdayHours: h,
  wednesdayHours: h,
  thursdayHours: h,
  fridayHours: h,
  saturdayHours: 0,
  sundayHours: 0,
});
const CONTRACTS = {
  fixed: { type: "FIXED_SCHEDULE" as const, weeklyHours: 40, workDays: MO_FR, ...hours(8) },
  flex: { type: "FLEXTIME" as const, weeklyHours: 40, workDays: MO_FR, ...hours(1) },
  monthly: {
    type: "MONTHLY_HOURS" as const,
    weeklyHours: 0,
    monthlyHours: 80,
    workDays: MO_FR,
    ...hours(0),
  },
  shift: {
    type: "SHIFT_BASED" as const,
    weeklyHours: 25,
    contractWorkDaysPerWeek: 4,
    usualWorkDays: MO_FR,
    workDays: MO_FR,
    ...hours(5),
  },
};
type PersonKey = keyof typeof CONTRACTS;
type Rule = "NORMAL" | "HALF_DAY" | "FULL_DAY_OFF";

describe("Issue #1191 - the leave price follows the company rule", () => {
  let app: FastifyInstance;
  let seed: Awaited<ReturnType<typeof seedTestData>>;
  const people = {} as Record<PersonKey, string>;
  let fixedToken = "";

  beforeAll(async () => {
    app = await getTestApp();
    seed = await seedTestData(app, "cdld1191");
    const passwordHash = await bcrypt.hash("test1234", 4);
    const hireDate = utcDay("2025-01-01");
    for (const key of Object.keys(CONTRACTS) as PersonKey[]) {
      const suffix = `${key}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
      const email = `${suffix}@test.de`;
      const user = await app.prisma.user.create({
        data: { email, passwordHash, isActive: true },
      });
      const employee = await app.prisma.employee.create({
        data: {
          tenantId: seed.tenant.id,
          userId: user.id,
          employeeNumber: suffix,
          firstName: key,
          lastName: "Price1191",
          hireDate,
        },
      });
      await grantSystemRole(app.prisma, {
        tenantId: seed.tenant.id,
        userId: user.id,
        role: "EMPLOYEE",
      });
      await app.prisma.workSchedule.create({
        data: { employeeId: employee.id, ...CONTRACTS[key], validFrom: hireDate },
      });
      await app.prisma.overtimeAccount.create({
        data: { employeeId: employee.id, balanceHours: 0 },
      });
      await seedEntitlementYears(app, {
        employeeId: employee.id,
        leaveTypeId: seed.vacationType.id,
        years: [2026],
      });
      people[key] = employee.id;
      if (key === "fixed") {
        const login = await app.inject({
          method: "POST",
          url: "/api/v1/auth/login",
          payload: { email, password: "test1234" },
        });
        fixedToken = JSON.parse(login.body).accessToken as string;
      }
    }
  });

  afterEach(async () => {
    vi.useRealTimers();
    await app.prisma.publicHoliday.deleteMany({ where: { salonId: seed.salonId } });
    await app.prisma.leaveRequest.deleteMany({
      where: { employeeId: { in: Object.values(people) } },
    });
  });

  afterAll(async () => {
    try {
      await cleanupTestData(app, seed.tenant.id);
    } catch (err) {
      console.error("Cleanup failed:", err);
    }
    await closeTestApp();
  });

  async function setRules(christmasEveRule: Rule, holidayRulesValidFromYear: number | null = 2026) {
    await app.prisma.tenantConfig.update({
      where: { tenantId: seed.tenant.id },
      data: { christmasEveRule, newYearsEveRule: "NORMAL", holidayRulesValidFromYear },
    });
  }

  async function holidaysFor(employeeId: string, from: string, to: string): Promise<Set<string>> {
    const map = await getHolidayMap(
      app.prisma,
      seed.tenant.id,
      employeeId,
      utcDay(from),
      utcDay(to),
    );
    return new Set(map.keys());
  }

  /** The price of one request (`from`..`to`) of a person, exactly as a new request is priced. */
  async function price(
    key: PersonKey,
    from: string,
    to: string,
    options: { halfDay?: boolean; type?: string } = {},
  ): Promise<number> {
    const holidays = await holidaysFor(people[key], from, to);
    const given = [...holidays];
    const result = await resolveLeaveDays(
      app.prisma,
      people[key],
      seed.tenant.id,
      utcDay(from),
      utcDay(to),
      options.halfDay ?? false,
      holidays,
      { mode: "request", leaveTypeCode: options.type ?? "VACATION" },
    );
    expect([...holidays], "the caller's holiday set is never mutated").toEqual(given);
    return result.days;
  }

  async function prices(key: PersonKey, from: string, to: string, type?: string) {
    const out = {} as Record<Rule, number>;
    for (const rule of ["NORMAL", "FULL_DAY_OFF", "HALF_DAY"] as const) {
      await setRules(rule);
      out[rule] = await price(key, from, to, { type });
    }
    return out;
  }

  it.each(["fixed", "flex", "monthly"] as const)(
    "%s: VACATION 21.-24.12. costs 4 / 3 / 3.5 days",
    async (key) => {
      expect(await prices(key, dec(21), dec(24))).toEqual({
        NORMAL: 4,
        FULL_DAY_OFF: 3,
        HALF_DAY: 3.5,
      });
    },
  );

  it("SICK is priced the same way", async () => {
    expect(await prices("fixed", dec(21), dec(24), "SICK")).toEqual({
      NORMAL: 4,
      FULL_DAY_OFF: 3,
      HALF_DAY: 3.5,
    });
  });

  it("a half-day request on 24.12. costs 0.5 on a half day and nothing on a free day", async () => {
    await setRules("HALF_DAY");
    expect(await price("fixed", dec(24), dec(24), { halfDay: true })).toBe(0.5);
    expect(await price("shift", dec(24), dec(24), { halfDay: true })).toBe(0.5);
    await setRules("FULL_DAY_OFF");
    expect(await price("fixed", dec(24), dec(24), { halfDay: true })).toBe(0);
    expect(await price("shift", dec(24), dec(24), { halfDay: true })).toBe(0);
    // Without a company day the half day is unchanged.
    await setRules("NORMAL");
    expect(await price("fixed", dec(24), dec(24), { halfDay: true })).toBe(0.5);
  });

  it("a year before holidayRulesValidFromYear keeps the old price", async () => {
    await setRules("FULL_DAY_OFF", 2027);
    expect(await price("fixed", dec(21), dec(24))).toBe(4);
    await setRules("FULL_DAY_OFF", null);
    expect(await price("fixed", dec(21), dec(24))).toBe(3);
  });

  it("a manual holiday on 24.12. wins over a half day", async () => {
    await app.prisma.publicHoliday.create({
      data: {
        tenantId: seed.tenant.id,
        salonId: seed.salonId,
        date: utcDay(dec(24)),
        name: "Test 1191",
        federalState: "NIEDERSACHSEN",
        year: 2026,
      },
    });
    await setRules("HALF_DAY");
    expect(await price("fixed", dec(21), dec(24))).toBe(3);
  });

  it("SHIFT_BASED: the part week 21.-24.12. and the whole week 21.-27.12.", async () => {
    // Part week: the four requested usual days, capped at the 4 contract days.
    const part = await prices("shift", dec(21), dec(24));
    expect(part).toEqual({ NORMAL: 4, FULL_DAY_OFF: 3, HALF_DAY: 3.5 });
    // Whole week: 4 contract days minus the statutory 25. and 26.12.
    const week = await prices("shift", dec(21), dec(27));
    expect(week).toEqual({ NORMAL: 2, FULL_DAY_OFF: 1, HALF_DAY: 1.5 });
    for (const p of [part, week]) {
      expect(p.HALF_DAY).toBe((p.FULL_DAY_OFF + p.NORMAL) / 2);
      expect(p.FULL_DAY_OFF).toBeLessThan(p.NORMAL);
    }
  });

  async function postRequest(from: string, to: string) {
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/leave/requests",
      headers: { authorization: `Bearer ${reissueTokenNow(app, fixedToken)}` },
      payload: { type: "VACATION", startDate: from, endDate: to, halfDay: false },
    });
    return { status: res.statusCode, body: JSON.parse(res.body) };
  }

  it("a request on a free 24.12. only is answered like one on the statutory 25.12.", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-16T09:00:00Z"));
    await setRules("FULL_DAY_OFF");
    const holiday = await postRequest(dec(25), dec(25));
    await app.prisma.leaveRequest.deleteMany({ where: { employeeId: people.fixed } });
    const companyDay = await postRequest(dec(24), dec(24));
    expect(companyDay.status).toBe(holiday.status);
    expect(companyDay.body.code).toBe(holiday.body.code);
    expect(companyDay.body.error).toBe(holiday.body.error);
    if (companyDay.status < 300) {
      expect(Number(companyDay.body.days)).toBe(Number(holiday.body.days));
    }
  });

  it("a new request stores 3.5 days over a half 24.12.", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-16T09:00:00Z"));
    await setRules("HALF_DAY");
    const created = await postRequest(dec(21), dec(24));
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const rows = await app.prisma.leaveRequest.findMany({
      where: { employeeId: people.fixed, deletedAt: null },
    });
    expect(rows).toHaveLength(1);
    expect(Number(rows[0]!.days)).toBe(3.5);
  });

  async function compMinutes(key: PersonKey, day: string, halfDay = false): Promise<number> {
    return scheduledLeaveMinutes(
      app.prisma,
      people[key],
      seed.tenant.id,
      utcDay(day),
      utcDay(day),
      halfDay,
      await holidaysFor(people[key], day, day),
      TZ,
    );
  }

  it("Überstundenausgleich minutes of a FIXED_SCHEDULE person mirror the saldo credit", async () => {
    await setRules("NORMAL");
    expect(await compMinutes("fixed", dec(24))).toBe(480);
    expect(await compMinutes("fixed", dec(24), true)).toBe(240);
    await setRules("FULL_DAY_OFF");
    expect(await compMinutes("fixed", dec(24))).toBe(0);
    expect(await compMinutes("fixed", dec(24), true)).toBe(0);
    await setRules("HALF_DAY");
    expect(await compMinutes("fixed", dec(24))).toBe(240);
    expect(await compMinutes("fixed", dec(24), true)).toBe(240);
  });

  it("the SHIFT_BASED Überstundenausgleich minutes are unchanged (follow-up #1195)", async () => {
    await setRules("NORMAL");
    const before = await compMinutes("shift", dec(24));
    await setRules("FULL_DAY_OFF");
    expect(await compMinutes("shift", dec(24))).toBe(before);
    expect(before).toBe(375);
  });
});
