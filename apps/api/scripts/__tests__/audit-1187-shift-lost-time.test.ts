/**
 * Issues #1187 / #1189 - audit-1187-shift-lost-time.ts is a read-only listing.
 *
 * The pure cases run the REAL `closeEmployeeMonth` on a literal December 2026 input (SHIFT_BASED
 * 25 h / 4 days, usual workdays Mon Tue Wed Fri). The integration case runs `main` against a seeded
 * tenant: a SHIFT_BASED person (38 h / 4 days Tue-Fri, exit 31.05.2026) with the holidays Good
 * Friday 3.4. (month closed) and 1.5. / 14.5. (month open); the FIXED_SCHEDULE admin of the tenant
 * is not listed. The case executes the real queries, asserts that no row changes and that no person
 * name reaches the output. Fixed past months only - no date relative to today.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { getTestApp, closeTestApp, seedTestData, cleanupTestData } from "../../src/__tests__/setup";
import { saldoSnapshotPeriodBounds } from "../../src/__tests__/test-dates";
import {
  closeEmployeeMonth,
  toCloseMonthApprovedLeave,
  type CloseMonthInput,
} from "../../src/contexts/working-time-account/close-employee-month";
import { monthRangeUtc, monthDayBounds } from "../../src/contexts/working-time-account/timezone";
import {
  EXIT_ERROR,
  EXIT_FINDINGS,
  EXIT_OK,
  formatMonthLine,
  main,
  monthFindingFromCore,
  parseCli,
  signed,
  type MonthMeta,
} from "../audit-1187-shift-lost-time";

const TZ = "Europe/Berlin";
const D = (s: string) => new Date(s + "T00:00:00Z");
const { start: DEC_START, end: DEC_END } = monthRangeUtc(2026, 12, TZ);
const { firstDay: DEC_FIRST, lastDay: DEC_LAST } = monthDayBounds(DEC_START, DEC_END, TZ);

const SB_25 = {
  type: "SHIFT_BASED",
  weeklyHours: 25,
  contractWorkDaysPerWeek: 4,
  workDays: [1, 2, 3, 5],
  usualWorkDays: [1, 2, 3, 5],
  mondayHours: 6.25,
  tuesdayHours: 6.25,
  wednesdayHours: 6.25,
  thursdayHours: 0,
  fridayHours: 6.25,
  saturdayHours: 0,
  sundayHours: 0,
};

/** Three Fridays of November 2026, 08:00-16:30 = 480 netto. */
const FRIDAY_REFERENCES = ["2026-11-13", "2026-11-20", "2026-11-27"].map((day) => ({
  date: D(day),
  startTime: "08:00",
  endTime: "16:30",
}));

function decemberInput(overrides: Partial<CloseMonthInput>): CloseMonthInput {
  return {
    employeeId: "x",
    monthStart: DEC_START,
    monthEnd: DEC_END,
    monthFirstDay: DEC_FIRST,
    monthLastDay: DEC_LAST,
    tz: TZ,
    carryOverIn: 0,
    schedule: SB_25,
    hireDate: D("2025-01-01"),
    exitDate: null,
    isTimeTrackingExempt: false,
    breakOver6hOverride: null,
    breakOver9hOverride: null,
    entries: [],
    shifts: [],
    referenceShifts: [],
    approvedLeave: [],
    absences: [],
    holidayDateStrings: new Set<string>(),
    tenantConfig: { defaultBreakOver6h: 30, defaultBreakOver9h: 45 },
    ...overrides,
  };
}

const sickFriday = toCloseMonthApprovedLeave([
  {
    startDate: D("2026-12-25"),
    endDate: D("2026-12-25"),
    halfDay: false,
    leaveType: { code: "SICK" },
  },
]);

const META: MonthMeta = {
  tenantId: "t-1",
  employeeId: "e-1",
  monthLabel: "2026-12",
  state: "OPEN",
  snapshotId: null,
  locked: null,
  storedBalanceMinutes: null,
};

const findingOf = (overrides: Partial<CloseMonthInput>) =>
  monthFindingFromCore(closeEmployeeMonth(decemberInput(overrides)), META);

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

describe("monthFindingFromCore (pure, real closeEmployeeMonth)", () => {
  it("measured case: lists the holiday 25.12. with 375 and the delta", () => {
    expect(findingOf({ holidayDateStrings: new Set(["2026-12-25"]) })).toMatchObject({
      holidays: [{ date: "2026-12-25", minutes: 375 }],
      sollReliefDeltaMinutes: 375,
      balanceDeltaMinutes: 0,
    });
  });

  it("#1189 only: a sick Friday without a shift, usual Fridays of 480: +105", () => {
    expect(
      findingOf({ approvedLeave: sickFriday, referenceShifts: FRIDAY_REFERENCES }),
    ).toMatchObject({ holidays: [], sollReliefDeltaMinutes: 105 });
  });

  it("no finding for a FIXED_SCHEDULE month and for a month without holiday and sick day", () => {
    expect(
      findingOf({
        schedule: { ...SB_25, type: "FIXED_SCHEDULE" },
        holidayDateStrings: new Set(["2026-12-25"]),
      }),
    ).toBeNull();
    expect(findingOf({ referenceShifts: FRIDAY_REFERENCES })).toBeNull();
  });

  it("formatMonthLine prints ids, month, state, dates and signed minutes only", () => {
    const figures = {
      holidays: [
        { date: "2026-12-25", minutes: 375 },
        { date: "2026-12-26", minutes: 0 },
      ],
      holidayReliefMinutes: 375,
      sollReliefDeltaMinutes: 375,
      balanceDeltaMinutes: 0,
    };
    expect(formatMonthLine({ ...META, ...figures })).toBe(
      "month tenantId=t-1 employeeId=e-1 month=2026-12 state=OPEN holidays=2026-12-25:375,2026-12-26:0 sollReliefDeltaMinutes=+375 balanceDeltaMinutes=0",
    );
    expect(
      formatMonthLine({
        ...META,
        ...figures,
        holidays: [],
        state: "CLOSED",
        snapshotId: "s-1",
        locked: false,
        storedBalanceMinutes: -30,
      }),
    ).toBe(
      "month tenantId=t-1 employeeId=e-1 month=2026-12 state=CLOSED snapshotId=s-1 locked=false storedBalanceMinutes=-30 holidays=- sollReliefDeltaMinutes=+375 balanceDeltaMinutes=0",
    );
    expect(signed(-5)).toBe("-5");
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
  let clean: Awaited<ReturnType<typeof seedTestData>>;

  beforeAll(async () => {
    app = await getTestApp();
    data = await seedTestData(app, "a1187");
    clean = await seedTestData(app, "b1187");
  });

  afterAll(async () => {
    try {
      await cleanupTestData(app, data.tenant.id);
      await cleanupTestData(app, clean.tenant.id);
    } finally {
      await closeTestApp();
    }
  });

  it("lists the closed April and the open May of the SHIFT_BASED person, nobody else, and changes no row", async () => {
    const prisma = app.prisma;
    const tenantId = data.tenant.id;
    const employeeId = data.employee.id;
    const fixedId = data.adminEmployee.id;

    await prisma.workSchedule.create({
      data: {
        employeeId,
        type: "SHIFT_BASED",
        weeklyHours: 38,
        contractWorkDaysPerWeek: 4,
        workDays: [2, 3, 4, 5],
        usualWorkDays: [2, 3, 4, 5],
        mondayHours: 0,
        tuesdayHours: 9.5,
        wednesdayHours: 9.5,
        thursdayHours: 9.5,
        fridayHours: 9.5,
        saturdayHours: 0,
        sundayHours: 0,
        validFrom: D("2026-04-01"),
      },
    });
    // The exit bounds the audited months to April and May, whatever the real date is.
    await prisma.employee.update({
      where: { id: employeeId },
      data: { exitDate: new Date("2026-05-31T10:00:00Z") },
    });

    const bounds = saldoSnapshotPeriodBounds(D("2026-04-01"));
    const snapshot = await prisma.saldoSnapshot.create({
      data: {
        employeeId,
        periodType: "MONTHLY",
        periodStart: bounds.start,
        periodEnd: bounds.end,
        workedMinutes: 0,
        expectedMinutes: 8000,
        balanceMinutes: -8000,
        carryOver: -8000,
        closedAt: new Date("2026-05-01T05:00:00Z"),
      },
    });

    const rowsOfTenant = async () => ({
      snapshots: await prisma.saldoSnapshot.findMany({
        where: { employee: { tenantId } },
        orderBy: { id: "asc" },
      }),
      schedules: await prisma.workSchedule.findMany({
        where: { employee: { tenantId } },
        orderBy: { id: "asc" },
      }),
      accounts: await prisma.overtimeAccount.findMany({
        where: { employee: { tenantId } },
        orderBy: { id: "asc" },
      }),
      audits: await prisma.auditLog.count(),
    });
    const before = await rowsOfTenant();

    const { code, lines } = await captureMain(["--tenant-id", tenantId], prisma);

    expect(code).toBe(EXIT_FINDINGS);
    expect(await rowsOfTenant()).toEqual(before);

    const monthLines = lines.filter((l) => l.startsWith("month "));
    expect(monthLines).toHaveLength(2);
    const april = monthLines.find((l) => l.includes("month=2026-04"));
    const may = monthLines.find((l) => l.includes("month=2026-05"));
    expect(april).toContain(`employeeId=${employeeId}`);
    expect(april).toContain("state=CLOSED");
    expect(april).toContain(`snapshotId=${snapshot.id}`);
    expect(april).toContain("locked=");
    expect(april).toContain("storedBalanceMinutes=-8000");
    // Good Friday 3.4.; Easter Monday is no usual day of this person.
    expect(april).toContain("holidays=2026-04-03:570 sollReliefDeltaMinutes=+570");
    expect(may).toContain("state=OPEN");
    expect(may).toContain("holidays=2026-05-01:570,2026-05-14:570 sollReliefDeltaMinutes=+1140");

    const all = lines.join("\n");
    expect(all).not.toContain(fixedId);
    // Ids, dates and minutes only: no fixture name reaches the output.
    for (const person of [data.employee, data.adminEmployee]) {
      expect(all).not.toContain(person.firstName);
      expect(all).not.toContain(person.lastName);
    }
  });

  it("returns EXIT_OK for a tenant without a SHIFT_BASED contract", async () => {
    const { code, lines } = await captureMain(["--tenant-id", clean.tenant.id], app.prisma);
    expect(code).toBe(EXIT_OK);
    expect(lines.filter((l) => l.startsWith("month "))).toHaveLength(0);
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
