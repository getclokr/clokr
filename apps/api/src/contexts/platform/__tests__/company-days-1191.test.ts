/**
 * Issue #1191 - the ONE decider of the tenant company rules for 24./31.12. and the ONE precedence
 * merge with the holiday set. DB-free.
 */
import { describe, it, expect } from "vitest";
import {
  COMPANY_DAY_RULES_DEFAULT_FROM_YEAR,
  companyDayRulesOf,
  companyDaysForSoll,
  companyDaysInRange,
  rangeTouchesCompanyDayDates,
  type CompanyDayRules,
} from "../company-days";

const rules = (
  christmasEveRule: string,
  newYearsEveRule: string,
  holidayRulesValidFromYear: number | null = 2026,
): CompanyDayRules => ({ christmasEveRule, newYearsEveRule, holidayRulesValidFromYear });

const entries = (m: Map<string, string>) => [...m].sort();

describe("Issue #1191 - companyDaysInRange", () => {
  it("names 24.12. and 31.12. with their stored kind", () => {
    expect(
      entries(companyDaysInRange(rules("FULL_DAY_OFF", "HALF_DAY"), "2026-12-01", "2026-12-31")),
    ).toEqual([
      ["2026-12-24", "FULL_DAY_OFF"],
      ["2026-12-31", "HALF_DAY"],
    ]);
  });

  it("is empty for a range without the two dates", () => {
    expect(
      companyDaysInRange(rules("FULL_DAY_OFF", "HALF_DAY"), "2026-12-25", "2026-12-30").size,
    ).toBe(0);
  });

  it("yields both years of a range over two Decembers", () => {
    expect(
      entries(companyDaysInRange(rules("FULL_DAY_OFF", "NORMAL"), "2026-12-01", "2027-12-31")),
    ).toEqual([
      ["2026-12-24", "FULL_DAY_OFF"],
      ["2027-12-24", "FULL_DAY_OFF"],
    ]);
  });

  it("has no effect before the valid-from year", () => {
    expect(
      companyDaysInRange(rules("FULL_DAY_OFF", "HALF_DAY", 2027), "2026-12-01", "2026-12-31").size,
    ).toBe(0);
  });

  it("reads a stored null as 2026 (owner decision 22.12.2026)", () => {
    expect(COMPANY_DAY_RULES_DEFAULT_FROM_YEAR).toBe(2026);
    expect(
      companyDaysInRange(rules("FULL_DAY_OFF", "NORMAL", null), "2026-12-01", "2026-12-31").size,
    ).toBe(1);
    expect(
      companyDaysInRange(rules("FULL_DAY_OFF", "NORMAL", null), "2025-12-01", "2025-12-31").size,
    ).toBe(0);
  });

  it("ignores NORMAL, unknown stored strings and missing rules", () => {
    expect(companyDaysInRange(rules("NORMAL", "NORMAL"), "2026-12-01", "2026-12-31").size).toBe(0);
    expect(companyDaysInRange(rules("HALF", "full"), "2026-12-01", "2026-12-31").size).toBe(0);
    expect(companyDaysInRange(null, "2026-12-01", "2026-12-31").size).toBe(0);
  });
});

describe("Issue #1191 - companyDaysForSoll", () => {
  it("adds FULL dates to a copy of the holidays and lists HALF dates apart", () => {
    const holidays = new Set(["2026-12-25"]);
    const result = companyDaysForSoll(
      holidays,
      rules("FULL_DAY_OFF", "HALF_DAY"),
      "2026-12-01",
      "2026-12-31",
    );
    expect([...result.holidays].sort()).toEqual(["2026-12-24", "2026-12-25"]);
    expect([...result.halfDates]).toEqual(["2026-12-31"]);
    expect([...holidays]).toEqual(["2026-12-25"]); // never mutated
  });

  it("keeps a real holiday on 24.12. a full holiday, never a half date", () => {
    const result = companyDaysForSoll(
      new Set(["2026-12-24"]),
      rules("HALF_DAY", "NORMAL"),
      "2026-12-01",
      "2026-12-31",
    );
    expect([...result.holidays]).toEqual(["2026-12-24"]);
    expect(result.halfDates.size).toBe(0);
  });

  it("is the plain holiday set without rules", () => {
    const result = companyDaysForSoll(new Set(["2026-12-25"]), null, "2026-12-01", "2026-12-31");
    expect([...result.holidays]).toEqual(["2026-12-25"]);
    expect(result.halfDates.size).toBe(0);
  });
});

describe("Issue #1191 - companyDayRulesOf and rangeTouchesCompanyDayDates", () => {
  it("picks the three fields of a TenantConfig row", () => {
    expect(companyDayRulesOf(null)).toBeNull();
    expect(companyDayRulesOf(undefined)).toBeNull();
    const row = {
      id: "x",
      tenantId: "y",
      defaultBreakOver6h: 30,
      christmasEveRule: "HALF_DAY",
      newYearsEveRule: "NORMAL",
      holidayRulesValidFromYear: null,
    };
    expect(companyDayRulesOf(row)).toEqual({
      christmasEveRule: "HALF_DAY",
      newYearsEveRule: "NORMAL",
      holidayRulesValidFromYear: null,
    });
  });

  it("is true for any range containing a 24.12. or 31.12.", () => {
    expect(rangeTouchesCompanyDayDates("2026-12-24", "2026-12-24")).toBe(true);
    expect(rangeTouchesCompanyDayDates("2026-12-31", "2027-01-02")).toBe(true);
    expect(rangeTouchesCompanyDayDates("2026-01-01", "2026-12-31")).toBe(true);
    expect(rangeTouchesCompanyDayDates("2026-12-25", "2026-12-30")).toBe(false);
    expect(rangeTouchesCompanyDayDates("2027-01-01", "2027-12-23")).toBe(false);
  });
});
