/**
 * Audit tool - Issue #1191.
 *
 * Before v2.2.0 the tenant company rules for 24./31.12. (`christmasEveRule` / `newYearsEveRule`)
 * only appeared in the holiday list; they never reduced a Soll or a leave price. Since #1191 a
 * `FULL_DAY_OFF` day reduces the Soll like a holiday and a `HALF_DAY` day by half, and a leave day on
 * such a date costs nothing or half. A closed month keeps the figures it was closed with and a
 * stored leave price is never repriced; an open month follows the new rule at its next computation.
 *
 * For every tenant with a rule other than `NORMAL` this script lists:
 *   - per person and December (from the year the rule is valid, an empty valid-from year meaning
 *     2026, to the current year) the months whose Soll or saldo differ with the rule, CLOSED (stored
 *     MONTHLY snapshot: id, lock flag, stored balance) or OPEN. One `closeEmployeeMonth` run with the
 *     rules and one without them over the same close-path inputs, never re-derived here;
 *   - the effective and pending leave requests covering such a date whose stored `days` differ from
 *     what a request costs today (`resolveLeaveDays`), and for a non-SHIFT_BASED Überstundenausgleich
 *     also stored against current minutes. A difference can also come from a later change of the
 *     contract or the holidays, not only from this rule.
 *
 * `sollDeltaMinutes` = Soll with the rule minus Soll without it (negative = less Soll),
 * `balanceDeltaMinutes` = the same for the saldo of the month (positive = better for the person).
 * Both run over TODAY'S data, so for a closed month this is the effect of the rule, not the
 * difference to the stored snapshot.
 *
 * `audit-1187-shift-lost-time.ts` passes no company rules and keeps measuring #1187 / #1189 alone;
 * this script is the one that measures #1191.
 *
 * READ-ONLY. ZERO mutations. There is no write flag and none may ever be added: `--confirm` /
 * `--apply` are rejected. Closed months are never recalculated; a correction runs only by hand,
 * through a Monatskorrektur (#599, four eyes) booked in the running month. A stored leave price
 * changes only through the audited correction of the request
 * (`PATCH /api/v1/leave/requests/:id/correct`, approved requests; a pending one is repriced when it
 * is edited). Output contains ids, months, dates, codes, minutes and days only - no name, no
 * employee number, no mail, no birth date (DSGVO).
 *
 * Usage:
 *   DATABASE_URL=<dsn> pnpm --filter @clokr/api exec tsx \
 *     scripts/audit-1191-company-day-soll.ts ( --tenant-id <uuid> | --all-tenants ) [--help]
 *
 * Exit codes: 0 nothing listed; 1 error or bad CLI; 2 one or more months or requests listed.
 */
import { PrismaClient } from "@clokr/db";
import { PrismaPg } from "@prisma/adapter-pg";
import pg from "pg";
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";
import {
  closeEmployeeMonth,
  resolveMonthContract,
  toCloseMonthApprovedLeave,
  type CloseMonthInput,
  type CloseMonthResult,
} from "../src/contexts/working-time-account/close-employee-month";
import { usualNettoReferenceRange } from "../src/contexts/working-time-account/shift-based-leave-credit";
import {
  periodStartWindow,
  monthlySnapshotOrder,
} from "../src/contexts/working-time-account/snapshot-period";
import {
  getTenantTimezone,
  dateStrInTz,
  monthRangeUtc,
  monthDayBounds,
  isSnapshotLocked,
} from "../src/contexts/working-time-account";
import {
  COMPANY_DAY_RULES_DEFAULT_FROM_YEAR,
  companyDayRulesOf,
  companyDaysInRange,
  holidaysAtWorkLocation,
  type CompanyDayKind,
  type CompanyDayRules,
} from "../src/contexts/platform";
import {
  getValidWorkedEntriesInRange,
  getWorkedEntriesInRange,
} from "../src/contexts/time-tracking";
import { getShiftsInRange } from "../src/contexts/scheduling";
import {
  EFFECTIVE_LEAVE_STATUSES,
  getActiveLeaveOverlapping,
  getAbsencesOverlapping,
  getHolidayMap,
  loadBsSlotOverrides,
  resolveLeaveDays,
} from "../src/contexts/absence";
import { scheduledLeaveMinutes } from "../src/contexts/absence/overtime-comp-minutes";

export const EXIT_OK = 0;
export const EXIT_ERROR = 1;
export const EXIT_FINDINGS = 2;

export type CliArgs = { tenantId: string | null; allTenants: boolean; help: boolean };

export function parseCli(argv: string[]): CliArgs {
  const { values } = parseArgs({
    args: argv,
    options: {
      "tenant-id": { type: "string" },
      "all-tenants": { type: "boolean", default: false },
      help: { type: "boolean", default: false },
    },
    strict: true, // rejects any unknown flag, in particular --confirm / --apply
  });
  return {
    tenantId: values["tenant-id"] ?? null,
    allTenants: Boolean(values["all-tenants"]),
    help: Boolean(values.help),
  };
}

export const USAGE = `
Usage:
  DATABASE_URL=<dsn> pnpm --filter @clokr/api exec tsx \\
    scripts/audit-1191-company-day-soll.ts ( --tenant-id <uuid> | --all-tenants ) [--help]

READ-ONLY - lists what the company rule for 24./31.12. (Issue #1191) changes: per person the
December months whose Soll or saldo differ (CLOSED with snapshot id, lock flag and stored balance,
or OPEN) and the leave requests whose stored price differs from today's. Ids, months, dates, codes,
minutes and days only. Closed months are never recalculated; a correction is a Monatskorrektur
(#599) by hand.

Exit codes:
  0 - nothing listed
  1 - DATABASE_URL missing, bad CLI, or a DB connection/query failure
  2 - one or more months or requests listed
`;

/** Signed minutes: "+120", "-60", "0". ASCII hyphen on purpose (copied into issues and notes). */
export function signed(minutes: number): string {
  if (minutes > 0) return `+${minutes}`;
  return String(minutes);
}

export type MonthMeta = {
  tenantId: string;
  employeeId: string;
  monthLabel: string; // YYYY-MM
  state: "CLOSED" | "OPEN";
  snapshotId: string | null;
  locked: boolean | null;
  storedBalanceMinutes: number | null;
};

export type CompanyDay = { date: string; kind: CompanyDayKind };

export type MonthFinding = MonthMeta & {
  companyDays: CompanyDay[];
  sollDeltaMinutes: number;
  balanceDeltaMinutes: number;
};

type CoreFigures = Pick<CloseMonthResult, "expectedMinutes" | "balanceMinutes">;

/**
 * The finding of one pair of core runs over the same input, with and without the company rules:
 * `null` when neither the Soll nor the saldo of the month differs.
 */
export function monthFindingFromCorePair(
  withRules: CoreFigures,
  withoutRules: CoreFigures,
  companyDays: CompanyDay[],
  meta: MonthMeta,
): MonthFinding | null {
  const sollDeltaMinutes = withRules.expectedMinutes - withoutRules.expectedMinutes;
  const balanceDeltaMinutes = withRules.balanceMinutes - withoutRules.balanceMinutes;
  if (sollDeltaMinutes === 0 && balanceDeltaMinutes === 0) return null;
  return { ...meta, companyDays, sollDeltaMinutes, balanceDeltaMinutes };
}

export function formatMonthLine(f: MonthFinding): string {
  const head = `month tenantId=${f.tenantId} employeeId=${f.employeeId} month=${f.monthLabel} state=${f.state}`;
  const days = f.companyDays.map((d) => `${d.date}:${d.kind}`).join(",") || "-";
  const tail =
    `companyDays=${days} sollDeltaMinutes=${signed(f.sollDeltaMinutes)} ` +
    `balanceDeltaMinutes=${signed(f.balanceDeltaMinutes)}`;
  if (f.state === "OPEN") return `${head} ${tail}`;
  return `${head} snapshotId=${f.snapshotId} locked=${f.locked} storedBalanceMinutes=${f.storedBalanceMinutes} ${tail}`;
}

export type LeaveFinding = {
  tenantId: string;
  employeeId: string;
  requestId: string;
  typeCode: string;
  status: string;
  storedDays: number;
  currentDays: number;
  /** Only for a non-SHIFT_BASED Überstundenausgleich with a stored booking. */
  storedMinutes: number | null;
  currentMinutes: number | null;
};

/** `null` when the stored price (and, where given, the stored minutes) still match. */
export function leaveFinding(row: LeaveFinding): LeaveFinding | null {
  return row.storedDays === row.currentDays && row.storedMinutes === row.currentMinutes
    ? null
    : row;
}

export function formatLeaveLine(f: LeaveFinding): string {
  const line =
    `leave tenantId=${f.tenantId} employeeId=${f.employeeId} requestId=${f.requestId} ` +
    `type=${f.typeCode} status=${f.status} storedDays=${f.storedDays} currentDays=${f.currentDays}`;
  if (f.storedMinutes === null) return line;
  return `${line} storedMinutes=${f.storedMinutes} currentMinutes=${f.currentMinutes}`;
}

const activeRule = (rule: string) => rule === "FULL_DAY_OFF" || rule === "HALF_DAY";

/** Effective and pending requests covering a company date, priced as they would be today. */
async function leaveFindingsOfTenant(
  prisma: PrismaClient,
  tenantId: string,
  rules: CompanyDayRules,
  fromYear: number,
  tz: string,
): Promise<LeaveFinding[]> {
  const rows = await prisma.leaveRequest.findMany({
    where: {
      employee: { tenantId },
      deletedAt: null,
      status: { in: ["PENDING", ...EFFECTIVE_LEAVE_STATUSES] },
      endDate: { gte: new Date(`${fromYear}-12-24T00:00:00Z`) },
    },
    select: {
      id: true,
      employeeId: true,
      startDate: true,
      endDate: true,
      halfDay: true,
      days: true,
      status: true,
      overtimeCompMinutes: true,
      leaveType: { select: { code: true } },
    },
    orderBy: [{ employeeId: "asc" }, { startDate: "asc" }, { id: "asc" }],
  });

  const findings: LeaveFinding[] = [];
  for (const row of rows) {
    const startKey = row.startDate.toISOString().slice(0, 10);
    const endKey = row.endDate.toISOString().slice(0, 10);
    if (companyDaysInRange(rules, startKey, endKey).size === 0) continue;

    const holidayMap = await getHolidayMap(
      prisma,
      tenantId,
      row.employeeId,
      row.startDate,
      row.endDate,
    );
    const holidays = new Set(holidayMap.keys());
    const priced = await resolveLeaveDays(
      prisma,
      row.employeeId,
      tenantId,
      row.startDate,
      row.endDate,
      row.halfDay,
      holidays,
      { mode: "request", leaveTypeCode: row.leaveType.code, excludeRequestId: row.id },
    );

    let storedMinutes: number | null = null;
    let currentMinutes: number | null = null;
    if (row.leaveType.code === "OVERTIME_COMP" && row.overtimeCompMinutes !== null) {
      // The contract `scheduledLeaveMinutes` itself prices with; its SHIFT_BASED branch knows no
      // company day, so there is nothing to compare there.
      const contract = await prisma.workSchedule.findFirst({
        where: { employeeId: row.employeeId, validFrom: { lte: row.startDate } },
        orderBy: { validFrom: "desc" },
        select: { type: true },
      });
      if (contract?.type !== "SHIFT_BASED") {
        storedMinutes = row.overtimeCompMinutes;
        currentMinutes = await scheduledLeaveMinutes(
          prisma,
          row.employeeId,
          tenantId,
          row.startDate,
          row.endDate,
          row.halfDay,
          holidays,
          tz,
        );
      }
    }

    const finding = leaveFinding({
      tenantId,
      employeeId: row.employeeId,
      requestId: row.id,
      typeCode: row.leaveType.code,
      status: row.status,
      storedDays: Number(row.days),
      currentDays: priced.days,
      storedMinutes,
      currentMinutes,
    });
    if (finding) findings.push(finding);
  }
  return findings;
}

/** The December months of one tenant whose Soll or saldo differ with the company rules. */
async function monthFindingsOfTenant(
  prisma: PrismaClient,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  app: any,
  tenantId: string,
  rules: CompanyDayRules,
  fromYear: number,
  tz: string,
): Promise<{ checked: number; findings: MonthFinding[] }> {
  const tenantConfigRow = await prisma.tenantConfig.findUnique({ where: { tenantId } });
  const employees = await prisma.employee.findMany({
    where: { tenantId, isTimeTrackingExempt: false, workSchedules: { some: {} } },
    select: {
      id: true,
      hireDate: true,
      exitDate: true,
      birthDate: true,
      breakOver6hOverride: true,
      breakOver9hOverride: true,
      workSchedules: { orderBy: { validFrom: "asc" }, take: 1, select: { validFrom: true } },
    },
    orderBy: { id: "asc" },
  });

  const lastYear = Number(dateStrInTz(new Date(), tz).slice(0, 4));
  const findings: MonthFinding[] = [];
  let checked = 0;

  for (const emp of employees) {
    const hireDay = new Date(dateStrInTz(emp.hireDate, tz) + "T00:00:00Z");
    const scope = { kind: "employee" as const, employeeId: emp.id, tenantId };
    let counted = false;

    for (let year = fromYear; year <= lastYear; year++) {
      const { start: monthStart, end: monthEnd } = monthRangeUtc(year, 12, tz);
      const { firstDay: monthFirstDay, lastDay: monthLastDay } = monthDayBounds(
        monthStart,
        monthEnd,
        tz,
      );
      const monthFirstStr = monthFirstDay.toISOString().slice(0, 10);
      const monthLastStr = monthLastDay.toISOString().slice(0, 10);
      if (emp.hireDate > monthEnd) continue;
      if (emp.exitDate && dateStrInTz(emp.exitDate, tz) < monthFirstStr) continue;
      if (dateStrInTz(emp.workSchedules[0]!.validFrom, tz) > monthLastStr) continue;
      if (companyDaysInRange(rules, monthFirstStr, monthLastStr).size === 0) continue;
      if (!counted) {
        counted = true;
        checked++;
      }

      const effectiveStart = hireDay > monthFirstDay ? hireDay : monthFirstDay;
      const workLocationEntries = await getWorkedEntriesInRange(
        prisma,
        scope,
        effectiveStart,
        monthLastDay,
      );
      const holidaysByEmployee = await holidaysAtWorkLocation(
        prisma,
        tenantId,
        [emp.id],
        dateStrInTz(effectiveStart, tz),
        dateStrInTz(monthEnd, tz),
        workLocationEntries,
      );
      const holidayDateStrings = new Set<string>(holidaysByEmployee.get(emp.id)?.keys() ?? []);

      // The close convention: the contract in force at the month's midpoint.
      const midMonth = new Date((monthStart.getTime() + monthEnd.getTime()) / 2);
      const schedule = await resolveMonthContract(app, emp.id, monthEnd, midMonth);

      const reference = usualNettoReferenceRange(monthFirstStr);
      const [entries, monthShifts, referenceShifts, leaveRows, absenceRows, bsSlots] =
        await Promise.all([
          getValidWorkedEntriesInRange(prisma, scope, effectiveStart, monthLastDay),
          getShiftsInRange(prisma, scope, effectiveStart, monthLastDay),
          getShiftsInRange(prisma, scope, reference.from, reference.to),
          getActiveLeaveOverlapping(prisma, scope, monthStart, monthEnd),
          getAbsencesOverlapping(prisma, scope, effectiveStart, monthEnd),
          loadBsSlotOverrides(prisma, emp.id, monthFirstDay),
        ]);
      const input: CloseMonthInput = {
        employeeId: emp.id,
        monthStart,
        monthEnd,
        monthFirstDay,
        monthLastDay,
        tz,
        carryOverIn: 0, // the figures are independent of the carry-in
        schedule: schedule as unknown as Record<string, unknown>,
        hireDate: emp.hireDate,
        exitDate: emp.exitDate ?? null,
        isTimeTrackingExempt: false,
        breakOver6hOverride: emp.breakOver6hOverride ?? null,
        breakOver9hOverride: emp.breakOver9hOverride ?? null,
        birthDate: emp.birthDate ?? null,
        entries: entries.map((e) => ({
          date: e.date,
          startTime: e.startTime,
          endTime: e.endTime!,
          breakMinutes: e.breakMinutes,
        })),
        shifts: monthShifts.map((sh) => ({
          date: sh.date,
          startTime: sh.startTime,
          endTime: sh.endTime,
        })),
        referenceShifts: referenceShifts.map((sh) => ({
          date: sh.date,
          startTime: sh.startTime,
          endTime: sh.endTime,
        })),
        approvedLeave: toCloseMonthApprovedLeave(leaveRows),
        absences: absenceRows.map((ab) => ({
          startDate: ab.startDate,
          endDate: ab.endDate,
          type: ab.type,
          source: ab.source,
          halfDay: ab.halfDay,
          unterrichtsMinutes: ab.unterrichtsMinutes ?? null,
        })),
        holidayDateStrings,
        accountCorrections: [],
        tenantConfig: tenantConfigRow
          ? {
              defaultBreakOver6h: tenantConfigRow.defaultBreakOver6h,
              defaultBreakOver9h: tenantConfigRow.defaultBreakOver9h,
              defaultWorkDays: tenantConfigRow.defaultWorkDays ?? undefined,
              vocationalSchoolMinutesPerDay:
                tenantConfigRow.vocationalSchoolMinutesPerDay ?? undefined,
              vocationalSchoolBlockMinutesPerWeek:
                tenantConfigRow.vocationalSchoolBlockMinutesPerWeek ?? undefined,
              bsSlotFirstLongDayMinutes: tenantConfigRow.bsSlotFirstLongDayMinutes ?? undefined,
              bsSlotSecondLongDayMinutes: tenantConfigRow.bsSlotSecondLongDayMinutes ?? undefined,
              bsSlotShortDayMinutes: tenantConfigRow.bsSlotShortDayMinutes ?? undefined,
              bsSlotBlockWeekMinutes: tenantConfigRow.bsSlotBlockWeekMinutes ?? undefined,
            }
          : null,
        employeeSlots: bsSlots.employeeSlots,
        patternSlots: bsSlots.patternSlots,
        patternUnterrichtsMinutenByDow: bsSlots.patternUnterrichtsMinutenByDow,
      };

      const companyDays = [...companyDaysInRange(rules, monthFirstStr, monthLastStr)]
        .filter(([date]) => !holidayDateStrings.has(date))
        .map(([date, kind]) => ({ date, kind }));

      // A closed month is found by the one rule of Issue #595, never by an exact periodStart match.
      const snapshot = await prisma.saldoSnapshot.findFirst({
        where: {
          employeeId: emp.id,
          periodType: "MONTHLY",
          periodStart: periodStartWindow(monthStart),
          superseded: false,
        },
        orderBy: monthlySnapshotOrder(),
        select: { id: true, balanceMinutes: true, periodEnd: true },
      });
      const locked = snapshot
        ? await isSnapshotLocked(prisma, emp.id, tenantId, monthStart, snapshot.periodEnd)
        : null;
      const finding = monthFindingFromCorePair(
        closeEmployeeMonth({ ...input, companyDayRules: rules }),
        closeEmployeeMonth({ ...input, companyDayRules: null }),
        companyDays,
        {
          tenantId,
          employeeId: emp.id,
          monthLabel: monthFirstStr.slice(0, 7),
          state: snapshot ? "CLOSED" : "OPEN",
          snapshotId: snapshot?.id ?? null,
          locked,
          storedBalanceMinutes: snapshot?.balanceMinutes ?? null,
        },
      );
      if (finding) findings.push(finding);
    }
  }
  return { checked, findings };
}

/**
 * Exported for unit-testability - pass a PrismaClient to inject a test connection (worker test DB
 * only); without one the CLI entrypoint below bootstraps its own connection from DATABASE_URL.
 */
export async function main(argv: string[], injectedPrisma?: PrismaClient): Promise<number> {
  const args = parseCli(argv);
  if (args.help) {
    console.info(USAGE);
    return EXIT_OK;
  }
  if ((!args.tenantId && !args.allTenants) || (args.tenantId && args.allTenants)) {
    console.error(
      "Tenant-Auswahl erforderlich: bitte --tenant-id <uuid> ODER --all-tenants angeben.",
    );
    return EXIT_ERROR;
  }
  if (!injectedPrisma && !process.env.DATABASE_URL) {
    console.error("DATABASE_URL is required");
    return EXIT_ERROR;
  }

  let pool: pg.Pool | undefined;
  let prisma: PrismaClient;
  if (injectedPrisma) {
    prisma = injectedPrisma;
  } else {
    pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const adapter = new PrismaPg(pool as any);
    prisma = new PrismaClient({ adapter });
  }

  // The computations only read `app.prisma` / `app.log` (same shim as audit-1187).
  const log = {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    warn: (...a: any[]) => console.warn(...a),
    info: () => undefined,
  };
  const app = { prisma, log };

  try {
    const tenantIds = args.allTenants
      ? (await prisma.tenant.findMany({ select: { id: true }, orderBy: { id: "asc" } })).map(
          (t) => t.id,
        )
      : [args.tenantId!];

    let tenantsWithRules = 0;
    let checked = 0;
    let closedListed = 0;
    let openListed = 0;
    let leaveListed = 0;
    let sollDeltaSum = 0;
    let balanceDeltaSum = 0;

    for (const tenantId of tenantIds) {
      const rules = companyDayRulesOf(
        await prisma.tenantConfig.findUnique({ where: { tenantId } }),
      );
      if (!rules || (!activeRule(rules.christmasEveRule) && !activeRule(rules.newYearsEveRule))) {
        continue;
      }
      tenantsWithRules++;
      if (rules.holidayRulesValidFromYear === null) {
        console.info(
          `info tenantId=${tenantId} holidayRulesValidFromYear=null fallback=${COMPANY_DAY_RULES_DEFAULT_FROM_YEAR}`,
        );
      }
      const fromYear = rules.holidayRulesValidFromYear ?? COMPANY_DAY_RULES_DEFAULT_FROM_YEAR;
      const tz = await getTenantTimezone(prisma, tenantId);

      const months = await monthFindingsOfTenant(prisma, app, tenantId, rules, fromYear, tz);
      checked += months.checked;
      for (const m of months.findings) {
        console.info(formatMonthLine(m));
        if (m.state === "CLOSED") closedListed++;
        else openListed++;
        sollDeltaSum += m.sollDeltaMinutes;
        balanceDeltaSum += m.balanceDeltaMinutes;
      }

      for (const leave of await leaveFindingsOfTenant(prisma, tenantId, rules, fromYear, tz)) {
        console.info(formatLeaveLine(leave));
        leaveListed++;
      }
    }

    console.info(
      `\nSummary: ${tenantIds.length} tenant(s) checked, ${tenantsWithRules} with a company rule for ` +
        `24./31.12.; ${checked} person(s) with a December in the rule's years; ${closedListed} CLOSED ` +
        `and ${openListed} OPEN month(s), ${leaveListed} leave request(s) listed; ` +
        `sollDeltaMinutes=${signed(sollDeltaSum)} balanceDeltaMinutes=${signed(balanceDeltaSum)}. ` +
        `This script writes nothing. A CLOSED month stays as stored; a correction is a ` +
        `Monatskorrektur (#599, four eyes) booked by hand in the running month. A stored leave price ` +
        `changes only through the correction of the request ` +
        `(PATCH /api/v1/leave/requests/:id/correct). OPEN months follow the rule at their next ` +
        `computation.`,
    );
    return closedListed + openListed + leaveListed > 0 ? EXIT_FINDINGS : EXIT_OK;
  } finally {
    if (!injectedPrisma) {
      await prisma.$disconnect();
      await pool?.end();
    }
  }
}

// Run-guard: only bootstrap the DB + execute when invoked as a script, so importing the module
// for unit tests is side-effect-free (no connection, no process.exit).
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void main(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err: unknown) => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exitCode = EXIT_ERROR;
    });
}
