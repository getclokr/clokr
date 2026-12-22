/**
 * Issue #1191 - audit-1191-company-day-soll.ts is a read-only listing.
 *
 * The pure cases run the REAL `closeEmployeeMonth` on a literal December 2026 input with and without
 * the company rules. The integration cases run `main` against seeded tenants: a FIXED_SCHEDULE
 * person with a closed December 2025 and an open December 2026, approved requests over 24.12., and a
 * tenant whose rule has no valid-from year. They assert that no row changes and that no person name
 * reaches the output. Fixed dates only; synthetic data.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { getTestApp, closeTestApp, seedTestData, cleanupTestData } from "../../src/__tests__/setup";
import { saldoSnapshotPeriodBounds } from "../../src/__tests__/test-dates";
import {
  closeEmployeeMonth,
  type CloseMonthInput,
} from "../../src/contexts/working-time-account/close-employee-month";
import { monthRangeUtc, monthDayBounds } from "../../src/contexts/working-time-account/timezone";
import type { CompanyDayRules } from "../../src/contexts/platform";
import {
  EXIT_ERROR,
  EXIT_FINDINGS,
  EXIT_OK,
  formatLeaveLine,
  formatMonthLine,
  leaveFinding,
  main,
  monthFindingFromCorePair,
  parseCli,
  signed,
  type LeaveFinding,
  type MonthMeta,
} from "../audit-1191-company-day-soll";

const TZ = "Europe/Berlin";
const D = (s: string) => new Date(s + "T00:00:00Z");
const { start: DEC_START, end: DEC_END } = monthRangeUtc(2026, 12, TZ);
const { firstDay: DEC_FIRST, lastDay: DEC_LAST } = monthDayBounds(DEC_START, DEC_END, TZ);

const RULES: CompanyDayRules = {
  christmasEveRule: "FULL_DAY_OFF",
  newYearsEveRule: "NORMAL",
  holidayRulesValidFromYear: 2026,
};

const META: MonthMeta = {
  tenantId: "t-1",
  employeeId: "e-1",
  monthLabel: "2026-12",
  state: "OPEN",
  snapshotId: null,
  locked: null,
  storedBalanceMinutes: null,
};

const INPUT: CloseMonthInput = {
  employeeId: "x",
  monthStart: DEC_START,
  monthEnd: DEC_END,
  monthFirstDay: DEC_FIRST,
  monthLastDay: DEC_LAST,
  tz: TZ,
  carryOverIn: 0,
  schedule: {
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
  },
  hireDate: D("2025-01-01"),
  exitDate: null,
  isTimeTrackingExempt: false,
  breakOver6hOverride: null,
  breakOver9hOverride: null,
  entries: [],
  shifts: [],
  approvedLeave: [],
  absences: [],
  holidayDateStrings: new Set(["2026-12-25"]),
  tenantConfig: { defaultBreakOver6h: 30, defaultBreakOver9h: 45 },
};

const pairOf = (rules: CompanyDayRules) =>
  monthFindingFromCorePair(
    closeEmployeeMonth({ ...INPUT, companyDayRules: rules }),
    closeEmployeeMonth({ ...INPUT, companyDayRules: null }),
    [{ date: "2026-12-24", kind: "FULL_DAY_OFF" }],
    META,
  );

async function captureMain(
  argv: string[],
  prisma: FastifyInstance["prisma"],
): Promise<{ code: number; lines: string[] }> {
  const lines: string[] = [];
  const spy = vi.spyOn(console, "info").mockImplementation((line: unknown) => {
    lines.push(String(line));
  });
  try {
    const code = await main(argv, prisma);
    return { code, lines };
  } finally {
    spy.mockRestore();
  }
}

describe("monthFindingFromCorePair (pure, real closeEmployeeMonth)", () => {
  it("lists a December with a free 24.12.: 480 minutes less Soll", () => {
    expect(pairOf(RULES)).toMatchObject({ sollDeltaMinutes: -480, balanceDeltaMinutes: 480 });
  });

  it("has no finding without a company day or with all rules NORMAL", () => {
    expect(pairOf({ ...RULES, christmasEveRule: "NORMAL" })).toBeNull();
    expect(pairOf({ ...RULES, holidayRulesValidFromYear: 2027 })).toBeNull();
  });

  it("formatMonthLine prints ids, month, state, dates and signed minutes only", () => {
    const figures = {
      companyDays: [
        { date: "2026-12-24", kind: "FULL_DAY_OFF" as const },
        { date: "2026-12-31", kind: "HALF_DAY" as const },
      ],
      sollDeltaMinutes: -720,
      balanceDeltaMinutes: 720,
    };
    expect(formatMonthLine({ ...META, ...figures })).toBe(
      "month tenantId=t-1 employeeId=e-1 month=2026-12 state=OPEN companyDays=2026-12-24:FULL_DAY_OFF,2026-12-31:HALF_DAY sollDeltaMinutes=-720 balanceDeltaMinutes=+720",
    );
    expect(
      formatMonthLine({
        ...META,
        ...figures,
        companyDays: [],
        state: "CLOSED",
        snapshotId: "s-1",
        locked: false,
        storedBalanceMinutes: -30,
      }),
    ).toBe(
      "month tenantId=t-1 employeeId=e-1 month=2026-12 state=CLOSED snapshotId=s-1 locked=false storedBalanceMinutes=-30 companyDays=- sollDeltaMinutes=-720 balanceDeltaMinutes=+720",
    );
    expect(signed(0)).toBe("0");
  });
});

describe("leaveFinding", () => {
  const row: LeaveFinding = {
    tenantId: "t-1",
    employeeId: "e-1",
    requestId: "r-1",
    typeCode: "VACATION",
    status: "APPROVED",
    storedDays: 4,
    currentDays: 3,
    storedMinutes: null,
    currentMinutes: null,
  };

  it("lists a stored price that differs, and nothing for an equal one", () => {
    expect(leaveFinding(row)).toEqual(row);
    expect(leaveFinding({ ...row, currentDays: 4 })).toBeNull();
    expect(formatLeaveLine(row)).toBe(
      "leave tenantId=t-1 employeeId=e-1 requestId=r-1 type=VACATION status=APPROVED storedDays=4 currentDays=3",
    );
  });

  it("lists differing Überstundenausgleich minutes even when the days match", () => {
    const comp = {
      ...row,
      typeCode: "OVERTIME_COMP",
      currentDays: 4,
      storedMinutes: 480,
      currentMinutes: 0,
    };
    expect(formatLeaveLine(leaveFinding(comp)!)).toContain("storedMinutes=480 currentMinutes=0");
  });
});

describe("parseCli", () => {
  it("rejects an unknown or write flag by strict parsing", () => {
    expect(() => parseCli(["--tenant-id", "x", "--confirm"])).toThrow();
    expect(() => parseCli(["--apply"])).toThrow();
  });
});

describe("main (read-only)", () => {
  let app: FastifyInstance;
  let data: Awaited<ReturnType<typeof seedTestData>>;
  let fallback: Awaited<ReturnType<typeof seedTestData>>;
  let clean: Awaited<ReturnType<typeof seedTestData>>;

  beforeAll(async () => {
    app = await getTestApp();
    data = await seedTestData(app, "a1191a");
    fallback = await seedTestData(app, "b1191a");
    clean = await seedTestData(app, "c1191a");
    for (const seed of [data, fallback, clean]) {
      // Only the seeded employee is audited; the admin records no time.
      await app.prisma.employee.update({
        where: { id: seed.adminEmployee.id },
        data: { isTimeTrackingExempt: true },
      });
      await app.prisma.employee.update({
        where: { id: seed.employee.id },
        data: { hireDate: D("2025-01-01") },
      });
    }
  });

  afterAll(async () => {
    try {
      for (const seed of [data, fallback, clean]) await cleanupTestData(app, seed.tenant.id);
    } finally {
      await closeTestApp();
    }
  });

  async function rowsOf(tenantId: string) {
    return {
      snapshots: await app.prisma.saldoSnapshot.findMany({
        where: { employee: { tenantId } },
        orderBy: { id: "asc" },
      }),
      requests: await app.prisma.leaveRequest.findMany({
        where: { employee: { tenantId } },
        orderBy: { id: "asc" },
      }),
      entitlements: await app.prisma.leaveEntitlement.findMany({
        where: { employee: { tenantId } },
        orderBy: { id: "asc" },
      }),
      accounts: await app.prisma.overtimeAccount.findMany({
        where: { employee: { tenantId } },
        orderBy: { id: "asc" },
      }),
      transactions: await app.prisma.overtimeTransaction.count(),
      audits: await app.prisma.auditLog.count(),
    };
  }

  it("lists the closed and the open December and the differing leave prices, and changes no row", async () => {
    const prisma = app.prisma;
    const tenantId = data.tenant.id;
    const employeeId = data.employee.id;
    await prisma.tenantConfig.update({
      where: { tenantId },
      data: {
        christmasEveRule: "FULL_DAY_OFF",
        newYearsEveRule: "NORMAL",
        holidayRulesValidFromYear: 2025,
      },
    });
    const bounds = saldoSnapshotPeriodBounds(D("2025-12-01"));
    const snapshot = await prisma.saldoSnapshot.create({
      data: {
        employeeId,
        periodType: "MONTHLY",
        periodStart: bounds.start,
        periodEnd: bounds.end,
        workedMinutes: 0,
        expectedMinutes: 10080,
        balanceMinutes: -10080,
        carryOver: -10080,
        closedAt: new Date("2026-01-02T05:00:00Z"),
      },
    });
    const request = (from: string, to: string, days: number) =>
      prisma.leaveRequest.create({
        data: {
          // A second person who records no time: a leave over 24.12. would otherwise already take
          // that day off the Soll of the person whose months are audited.
          employeeId: data.adminEmployee.id,
          leaveTypeId: data.vacationType.id,
          startDate: D(from),
          endDate: D(to),
          days,
          status: "APPROVED",
        },
      });
    // Stored with the price from before #1191.
    const stale = await request("2026-12-21", "2026-12-24", 4);
    // Already carries the current price (Mon-Tue, 24.12. free).
    const current = await request("2025-12-22", "2025-12-24", 2);

    const before = await rowsOf(tenantId);
    const { code, lines } = await captureMain(["--tenant-id", tenantId], prisma);

    expect(code).toBe(EXIT_FINDINGS);
    expect(await rowsOf(tenantId)).toEqual(before);

    const monthLines = lines.filter((l) => l.startsWith("month "));
    expect(monthLines.filter((l) => l.includes(`employeeId=${employeeId}`))).toHaveLength(
      monthLines.length,
    );
    const closed = monthLines.find((l) => l.includes("month=2025-12"));
    expect(closed).toContain("state=CLOSED");
    expect(closed).toContain(`snapshotId=${snapshot.id}`);
    expect(closed).toContain("locked=");
    expect(closed).toContain("storedBalanceMinutes=-10080");
    expect(closed).toContain("companyDays=2025-12-24:FULL_DAY_OFF sollDeltaMinutes=-480");
    const open = monthLines.find((l) => l.includes("month=2026-12"));
    expect(open).toContain("state=OPEN");
    expect(open).toContain("companyDays=2026-12-24:FULL_DAY_OFF sollDeltaMinutes=-480");

    const leaveLines = lines.filter((l) => l.startsWith("leave "));
    expect(leaveLines).toHaveLength(1);
    expect(leaveLines[0]).toContain(`requestId=${stale.id}`);
    expect(leaveLines[0]).toContain("type=VACATION status=APPROVED storedDays=4 currentDays=3");
    expect(lines.join("\n")).not.toContain(current.id);

    for (const person of [data.employee, data.adminEmployee]) {
      expect(lines.join("\n")).not.toContain(person.firstName);
      expect(lines.join("\n")).not.toContain(person.lastName);
    }
  });

  it("names the 2026 fallback once for a rule without a valid-from year", async () => {
    await app.prisma.tenantConfig.update({
      where: { tenantId: fallback.tenant.id },
      data: { christmasEveRule: "HALF_DAY", holidayRulesValidFromYear: null },
    });
    const { code, lines } = await captureMain(["--tenant-id", fallback.tenant.id], app.prisma);
    expect(code).toBe(EXIT_FINDINGS);
    expect(lines.filter((l) => l.startsWith("info "))).toEqual([
      `info tenantId=${fallback.tenant.id} holidayRulesValidFromYear=null fallback=2026`,
    ]);
    const monthLines = lines.filter((l) => l.startsWith("month "));
    expect(monthLines.some((l) => l.includes("month=2026-12"))).toBe(true);
    expect(monthLines.some((l) => l.includes("month=2025-12"))).toBe(false);
  });

  it("returns EXIT_OK for a tenant with all rules NORMAL", async () => {
    const { code, lines } = await captureMain(["--tenant-id", clean.tenant.id], app.prisma);
    expect(code).toBe(EXIT_OK);
    expect(lines.filter((l) => /^(month|leave|info) /.test(l))).toHaveLength(0);
  });

  it("answers EXIT_ERROR for neither or both of --tenant-id and --all-tenants and rejects --confirm", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      expect(await main([], app.prisma)).toBe(EXIT_ERROR);
      expect(await main(["--tenant-id", data.tenant.id, "--all-tenants"], app.prisma)).toBe(
        EXIT_ERROR,
      );
    } finally {
      err.mockRestore();
    }
    await expect(main(["--tenant-id", data.tenant.id, "--confirm"], app.prisma)).rejects.toThrow();
  });
});
