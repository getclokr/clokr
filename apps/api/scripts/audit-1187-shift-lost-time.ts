/**
 * Audit tool - Issues #1187 / #1189.
 *
 * Before v2.2.0 a holiday did not reduce the contract Soll of a SHIFT_BASED person, and an approved
 * sick day without a planned shift (the #1136 fallback) relieved the contract average day. Since
 * #1187 / #1189 both relieve the LOST working time (§ 2 Abs. 1 and § 4 Abs. 1 EFZG): the planned
 * shift netto, else the usual netto of that weekday in the 13 weeks before, else the contract
 * average day. A closed month keeps the figures it was closed with, an open month follows the new
 * rule at its next computation once the release is deployed.
 *
 * This script lists, per tenant, person and COMPLETE month with a relieving holiday or a changed
 * Soll relief, the holidays (date and relieved minutes) and what the new rule changes against the
 * v2.1.1 rule:
 *   - CLOSED: a stored MONTHLY snapshot exists. The snapshot id, the lock flag and the stored
 *     balance are printed so the owner sees what was stored; the stored row is NEVER recomputed or
 *     rewritten by this script or by the code.
 *   - OPEN: the month is over but not closed yet; it follows the new rule when it is closed.
 * The running month is not listed - the live saldo follows the new rule on its own.
 *
 * Both rules are computed by the REAL core, never re-derived here: one `closeEmployeeMonth` run per
 * person and month over the close-path inputs (reference weeks included) reports `shiftLostTime`.
 * `sollReliefDeltaMinutes` = C_net of v2.1.1 minus C_net now (positive = less Soll now),
 * `balanceDeltaMinutes` = balance now minus balance of v2.1.1. Both rules run over TODAY'S shifts,
 * leave and holidays, so for a closed month this is the effect of the rule, not the difference to
 * the stored snapshot (data may have changed since the close).
 *
 * READ-ONLY. ZERO mutations. There is no write flag and none may ever be added: `--confirm` /
 * `--apply` are rejected. Closed months are never recalculated; a correction runs only by hand,
 * through a Monatskorrektur (#599, four eyes) booked in the running month, never automatically.
 * Output contains ids, months, dates, flags and minutes only - no name, no employee number, no
 * mail, no birth date (DSGVO).
 *
 * Usage:
 *   DATABASE_URL=<dsn> pnpm --filter @clokr/api exec tsx \
 *     scripts/audit-1187-shift-lost-time.ts ( --tenant-id <uuid> | --all-tenants ) [--help]
 *
 * Exit codes: 0 nothing listed; 1 error or bad CLI; 2 one or more months listed.
 */
import { PrismaClient } from "@clokr/db";
import { PrismaPg } from "@prisma/adapter-pg";
import pg from "pg";
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";
import {
  closeEmployeeMonth,
  leaveCreditBasisForCode,
  resolveMonthContract,
  toCloseMonthApprovedLeave,
  type CloseMonthResult,
  type ShiftLostTime,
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
import { holidaysAtWorkLocation } from "../src/contexts/platform";
import {
  getValidWorkedEntriesInRange,
  getWorkedEntriesInRange,
} from "../src/contexts/time-tracking";
import { getShiftsInRange } from "../src/contexts/scheduling";
import {
  getActiveLeaveOverlapping,
  getAbsencesOverlapping,
  loadBsSlotOverrides,
} from "../src/contexts/absence";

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
    scripts/audit-1187-shift-lost-time.ts ( --tenant-id <uuid> | --all-tenants ) [--help]

READ-ONLY - lists, per tenant, person and complete month, the holidays that relieve the Soll of a
SHIFT_BASED person and the Soll and saldo delta of the Issue #1187 / #1189 rule (lost working time
for holidays and for sick days without a planned shift) against the v2.1.1 rule: CLOSED months with
snapshot id, lock flag and stored balance, OPEN months. Ids, months, dates and minutes only. Closed
months are never recalculated; a correction is a Monatskorrektur (#599) by hand.

Exit codes:
  0 - nothing listed
  1 - DATABASE_URL missing, bad CLI, or a DB connection/query failure
  2 - one or more months listed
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

export type MonthFinding = MonthMeta & ShiftLostTime;

/**
 * The finding of one core run: `null` when the month has no relieving holiday and neither Soll nor
 * saldo differ from the v2.1.1 rule, else the figures the core reports in `shiftLostTime`.
 */
export function monthFindingFromCore(
  result: Pick<CloseMonthResult, "shiftLostTime">,
  meta: MonthMeta,
): MonthFinding | null {
  const lost = result.shiftLostTime;
  if (
    lost.holidays.length === 0 &&
    lost.sollReliefDeltaMinutes === 0 &&
    lost.balanceDeltaMinutes === 0
  ) {
    return null;
  }
  return { ...meta, ...lost };
}

export function formatMonthLine(f: MonthFinding): string {
  const head = `month tenantId=${f.tenantId} employeeId=${f.employeeId} month=${f.monthLabel} state=${f.state}`;
  const holidays = f.holidays.map((h) => `${h.date}:${h.minutes}`).join(",") || "-";
  const tail =
    `holidays=${holidays} sollReliefDeltaMinutes=${signed(f.sollReliefDeltaMinutes)} ` +
    `balanceDeltaMinutes=${signed(f.balanceDeltaMinutes)}`;
  if (f.state === "OPEN") return `${head} ${tail}`;
  return `${head} snapshotId=${f.snapshotId} locked=${f.locked} storedBalanceMinutes=${f.storedBalanceMinutes} ${tail}`;
}

/** Month keys (YYYY-MM) from the month of `fromStr` to the month of `toStr`, both inclusive. */
function monthKeysBetween(fromStr: string, toStr: string): string[] {
  const keys: string[] = [];
  let y = Number(fromStr.slice(0, 4));
  let m = Number(fromStr.slice(5, 7));
  const lastKey = toStr.slice(0, 7);
  for (;;) {
    const key = `${y}-${String(m).padStart(2, "0")}`;
    if (key > lastKey) return keys;
    keys.push(key);
    m++;
    if (m > 12) {
      m = 1;
      y++;
    }
  }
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

  // The computations only read `app.prisma` / `app.log` (same shim as audit-1056 / audit-780).
  const log = {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    warn: (...a: any[]) => console.warn(...a),
    info: () => undefined,
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const app: any = { prisma, log };

  try {
    const tenantIds = args.allTenants
      ? (await prisma.tenant.findMany({ select: { id: true }, orderBy: { id: "asc" } })).map(
          (t) => t.id,
        )
      : [args.tenantId!];

    // Every person who has, or ever had, a SHIFT_BASED contract row in the tenant.
    const employees = await prisma.employee.findMany({
      where: {
        tenantId: { in: tenantIds },
        isTimeTrackingExempt: false,
        workSchedules: { some: { type: "SHIFT_BASED" } },
      },
      select: {
        id: true,
        tenantId: true,
        hireDate: true,
        exitDate: true,
        birthDate: true,
        breakOver6hOverride: true,
        breakOver9hOverride: true,
        workSchedules: {
          where: { type: "SHIFT_BASED" },
          orderBy: { validFrom: "asc" },
          take: 1,
          select: { validFrom: true },
        },
      },
      orderBy: [{ tenantId: "asc" }, { id: "asc" }],
    });

    const tzByTenant = new Map<string, string>();
    const configByTenant = new Map<
      string,
      Awaited<ReturnType<typeof prisma.tenantConfig.findUnique>>
    >();

    let checked = 0;
    let personsListed = 0;
    let closedListed = 0;
    let openListed = 0;
    let sollReliefSum = 0;
    let holidaySum = 0;
    let balanceDeltaSum = 0;

    for (const emp of employees) {
      if (!tzByTenant.has(emp.tenantId)) {
        tzByTenant.set(emp.tenantId, await getTenantTimezone(prisma, emp.tenantId));
        configByTenant.set(
          emp.tenantId,
          await prisma.tenantConfig.findUnique({ where: { tenantId: emp.tenantId } }),
        );
      }
      const tz = tzByTenant.get(emp.tenantId)!;
      const tenantConfigRow = configByTenant.get(emp.tenantId) ?? null;

      const hireDay = new Date(dateStrInTz(emp.hireDate, tz) + "T00:00:00Z");
      const todayStr = dateStrInTz(new Date(), tz);
      const lastDayStr =
        emp.exitDate && dateStrInTz(emp.exitDate, tz) < todayStr
          ? dateStrInTz(emp.exitDate, tz)
          : todayStr;
      const scope = { kind: "employee" as const, employeeId: emp.id, tenantId: emp.tenantId };

      // From the first SHIFT_BASED contract (or the hire date, whichever is later) to today; a month
      // under another contract is skipped below.
      const contractStr = dateStrInTz(emp.workSchedules[0]!.validFrom, tz);
      const hireStr = dateStrInTz(hireDay, tz);
      const spanFromStr = contractStr > hireStr ? contractStr : hireStr;
      if (spanFromStr > lastDayStr) continue;
      checked++;

      const months: MonthFinding[] = [];
      for (const key of monthKeysBetween(spanFromStr, lastDayStr)) {
        const year = Number(key.slice(0, 4));
        const month = Number(key.slice(5, 7));
        const { start: monthStart, end: monthEnd } = monthRangeUtc(year, month, tz);
        const { firstDay: monthFirstDay, lastDay: monthLastDay } = monthDayBounds(
          monthStart,
          monthEnd,
          tz,
        );
        // The running month (and a month not over yet) follows the new rule live; it is not listed.
        if (monthLastDay.toISOString().slice(0, 10) >= todayStr) continue;

        // The close convention: the contract in force at the month's midpoint.
        const midMonth = new Date((monthStart.getTime() + monthEnd.getTime()) / 2);
        const schedule = await resolveMonthContract(app, emp.id, monthEnd, midMonth);
        if (String((schedule as { type?: unknown }).type) !== "SHIFT_BASED") continue;

        const effectiveStart = hireDay > monthFirstDay ? hireDay : monthFirstDay;
        const workLocationEntries = await getWorkedEntriesInRange(
          prisma,
          scope,
          effectiveStart,
          monthLastDay,
        );
        const holidaysByEmployee = await holidaysAtWorkLocation(
          prisma,
          emp.tenantId,
          [emp.id],
          dateStrInTz(effectiveStart, tz),
          dateStrInTz(monthEnd, tz),
          workLocationEntries,
        );
        const holidayDateStrings = new Set<string>(holidaysByEmployee.get(emp.id)?.keys() ?? []);
        const leaveRows = await getActiveLeaveOverlapping(prisma, scope, monthStart, monthEnd);

        // Without a holiday and without a sick-type row both rules compute the same month.
        if (
          holidayDateStrings.size === 0 &&
          !leaveRows.some((row) => leaveCreditBasisForCode(row.leaveType?.code) === "ROSTER")
        ) {
          continue;
        }

        const reference = usualNettoReferenceRange(dateStrInTz(monthFirstDay, tz));
        const [entries, monthShifts, referenceShifts, absenceRows, bsSlots] = await Promise.all([
          getValidWorkedEntriesInRange(prisma, scope, effectiveStart, monthLastDay),
          getShiftsInRange(prisma, scope, effectiveStart, monthLastDay),
          getShiftsInRange(prisma, scope, reference.from, reference.to),
          getAbsencesOverlapping(prisma, scope, effectiveStart, monthEnd),
          loadBsSlotOverrides(prisma, emp.id, monthFirstDay),
        ]);
        const result = closeEmployeeMonth({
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
          isTimeTrackingExempt: false as const,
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
        });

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
          ? await isSnapshotLocked(prisma, emp.id, emp.tenantId, monthStart, snapshot.periodEnd)
          : null;
        const finding = monthFindingFromCore(result, {
          tenantId: emp.tenantId,
          employeeId: emp.id,
          monthLabel: key,
          state: snapshot ? "CLOSED" : "OPEN",
          snapshotId: snapshot?.id ?? null,
          locked,
          storedBalanceMinutes: snapshot?.balanceMinutes ?? null,
        });
        if (finding) months.push(finding);
      }

      if (months.length === 0) continue;
      personsListed++;
      for (const m of months) {
        console.info(formatMonthLine(m));
        if (m.state === "CLOSED") closedListed++;
        else openListed++;
        holidaySum += m.holidays.length;
        sollReliefSum += m.sollReliefDeltaMinutes;
        balanceDeltaSum += m.balanceDeltaMinutes;
      }
    }

    console.info(
      `\nSummary: ${checked} person(s) with a SHIFT_BASED contract checked in ${tenantIds.length} tenant(s); ` +
        `${personsListed} person(s) listed, ${closedListed} CLOSED and ${openListed} OPEN month(s), ` +
        `${holidaySum} relieving holiday(s); sollReliefDeltaMinutes=${signed(sollReliefSum)} ` +
        `balanceDeltaMinutes=${signed(balanceDeltaSum)}. This script writes nothing. A CLOSED month ` +
        `stays as stored; a correction is a Monatskorrektur (#599, four eyes) booked by hand in the ` +
        `running month. OPEN months follow the new rule at their next computation.`,
    );
    return personsListed > 0 ? EXIT_FINDINGS : EXIT_OK;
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
