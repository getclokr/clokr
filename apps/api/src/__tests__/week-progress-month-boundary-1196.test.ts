/**
 * Issue #1196 - the dashboard week Soll of a week that spans two calendar months.
 *
 * The week progress used to price such a week in two calendar-month pieces. For a SHIFT_BASED
 * contract with fewer contract days than listed weekdays each piece was capped at the contract days
 * on its own, so the week carried more contract days than the contract week has. A single-contract
 * week is now priced as one ISO week, like the roster Planungs-Soll (`GET /shifts/week`,
 * `contractSollMinutesByEmp`), which is the oracle of every SHIFT_BASED case here.
 *
 * Week W = Mon 28.12.2026 - Sun 3.1.2027 (Neujahr, Fri 1.1.2027, is statutory everywhere).
 * SHIFT_4 = SHIFT_BASED, 25 h/week, 4 contract days, usual days and workDays Mo-Fr: Ø-day
 * 25 x 60 / 4 = 375, contract week 4 x 375 = 1500. Fixed dates only; synthetic data.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach } from "vitest";
import bcrypt from "bcryptjs";
import type { FastifyInstance } from "fastify";
import { getTestApp, closeTestApp, seedTestData, cleanupTestData, grantSystemRole } from "./setup";
import { computeWeekProgress } from "../contexts/working-time-account";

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
type Contract = typeof SHIFT_4;

describe("Issue #1196 - week progress across a month boundary", () => {
  let app: FastifyInstance;
  let seed: Awaited<ReturnType<typeof seedTestData>>;
  let passwordHash: string;

  beforeAll(async () => {
    app = await getTestApp();
    seed = await seedTestData(app, "wpmb1196");
    passwordHash = await bcrypt.hash("test1234", 4);
    await setRules("NORMAL", "NORMAL");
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
});
