/**
 * Issue #1191 - the ONE decider of the tenant company rules for 24./31.12.
 * (`TenantConfig.christmasEveRule` / `newYearsEveRule`) and the ONE precedence merge of those days
 * with the holiday set.
 *
 * 24./31.12. are no statutory holidays (EFZG does not apply). A company that closes then carries the
 * risk of the lost working time (§ 615 Satz 1 und 3 BGB): the day must not become a minus. So
 * `FULL_DAY_OFF` takes a usual workday off the Soll like a holiday and `HALF_DAY` half of it. The
 * rules are tenant-wide, so no work location is resolved. `holidaysAtWorkLocation()` and
 * `holidaysForSalon()` never yield these days; every reader that wants them merges through
 * {@link companyDaysForSoll}.
 *
 * Deliberately not under `facade/`: the helpers are pure and `lint:facade-signatures` demands a
 * database client as first parameter of every export there.
 */
import type { Prisma } from "@clokr/db";

export type CompanyDayKind = "FULL_DAY_OFF" | "HALF_DAY";

/** The three `TenantConfig` columns the company rules live in, as stored. */
export type CompanyDayRules = {
  christmasEveRule: string;
  newYearsEveRule: string;
  holidayRulesValidFromYear: number | null;
};

/**
 * Owner decision 22.12.2026 on #1191: an empty `holidayRulesValidFromYear` means 2026. It is also
 * the year the settings page shows for a stored null. A Soll must not depend on the day it is
 * computed, so "the calendar year at read time" is no fallback.
 */
export const COMPANY_DAY_RULES_DEFAULT_FROM_YEAR = 2026;

/** The rules of a tenant config row; `null` without a row. */
export function companyDayRulesOf(
  config: CompanyDayRules | null | undefined,
): CompanyDayRules | null {
  if (!config) return null;
  return {
    christmasEveRule: config.christmasEveRule,
    newYearsEveRule: config.newYearsEveRule,
    holidayRulesValidFromYear: config.holidayRulesValidFromYear,
  };
}

/** The two calendar days the rules can name in the years `fromDay`..`toDay` touches. */
function candidateDays(fromDay: string, toDay: string) {
  const days: Array<{ year: number; day: string; rule: "christmasEveRule" | "newYearsEveRule" }> =
    [];
  for (let year = Number(fromDay.slice(0, 4)); year <= Number(toDay.slice(0, 4)); year++) {
    days.push({ year, day: `${year}-12-24`, rule: "christmasEveRule" });
    days.push({ year, day: `${year}-12-31`, rule: "newYearsEveRule" });
  }
  return days.filter(({ day }) => day >= fromDay && day <= toDay);
}

/** True when `[fromDay, toDay]` contains a 24.12. or a 31.12. - only then is a rules read needed. */
export function rangeTouchesCompanyDayDates(fromDay: string, toDay: string): boolean {
  return candidateDays(fromDay, toDay).length > 0;
}

/** The company days of `[fromDay, toDay]` ("YYYY-MM-DD"), each with its kind. */
export function companyDaysInRange(
  rules: CompanyDayRules | null,
  fromDay: string,
  toDay: string,
): Map<string, CompanyDayKind> {
  const result = new Map<string, CompanyDayKind>();
  if (!rules) return result;
  const fromYear = rules.holidayRulesValidFromYear ?? COMPANY_DAY_RULES_DEFAULT_FROM_YEAR;
  for (const { year, day, rule } of candidateDays(fromDay, toDay)) {
    const kind = rules[rule];
    if (year >= fromYear && (kind === "FULL_DAY_OFF" || kind === "HALF_DAY")) result.set(day, kind);
  }
  return result;
}

/**
 * THE precedence merge: a date that already is a holiday (statutory or manual, at the work location)
 * stays a full holiday and the company rule is ignored there; `FULL_DAY_OFF` days join a COPY of
 * the holiday set; `HALF_DAY` days are listed apart. The input set is never mutated.
 */
export function companyDaysForSoll(
  holidays: ReadonlySet<string>,
  rules: CompanyDayRules | null,
  fromDay: string,
  toDay: string,
): { holidays: Set<string>; halfDates: Set<string> } {
  const merged = new Set(holidays);
  const halfDates = new Set<string>();
  for (const [day, kind] of companyDaysInRange(rules, fromDay, toDay)) {
    if (holidays.has(day)) continue;
    if (kind === "FULL_DAY_OFF") merged.add(day);
    else halfDates.add(day);
  }
  return { holidays: merged, halfDates };
}

/** The stored rules of one tenant. */
export async function loadCompanyDayRules(
  db: Prisma.TransactionClient,
  tenantId: string,
): Promise<CompanyDayRules | null> {
  const config = await db.tenantConfig.findUnique({
    where: { tenantId },
    select: { christmasEveRule: true, newYearsEveRule: true, holidayRulesValidFromYear: true },
  });
  return companyDayRulesOf(config);
}
