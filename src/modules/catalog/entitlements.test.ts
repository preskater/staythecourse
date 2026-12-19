import { describe, expect, it } from "vitest";
import { MODULE_KEYS, type ModuleKey } from "./catalog";
import {
  canAcceptSeat,
  canReserveSeat,
  DEFAULT_PLAN_KEY,
  effectiveModules,
  effectiveModulesForPlan,
  isPlanKey,
  moduleAvailability,
  PLAN_CATALOG,
  PLAN_KEYS,
  planAllowedModules,
  planAllowsModule,
  planFor,
  planLabel,
  seatUsage,
} from "./entitlements";

const rows = (...entries: [string, boolean][]) =>
  entries.map(([moduleKey, enabled]) => ({ moduleKey, enabled }));

describe("plan catalog", () => {
  it("defines a deterministic, non-priced plan catalog for every known key", () => {
    expect(Object.keys(PLAN_CATALOG).sort()).toEqual([...PLAN_KEYS].sort());
    for (const key of PLAN_KEYS) {
      const plan = PLAN_CATALOG[key];
      expect(Object.keys(plan).sort()).toEqual(["label", "modules", "seatLimit"]);
      expect(isPlanKey(key)).toBe(true);
      if (Array.isArray(plan.modules)) {
        for (const moduleKey of plan.modules) {
          expect(MODULE_KEYS).toContain(moduleKey);
        }
      }
    }
  });

  it("keeps the default plan permissive and the restricted placeholder bounded", () => {
    expect(PLAN_CATALOG.default).toEqual({
      label: "Complet",
      modules: "all",
      seatLimit: null,
    });
    expect(PLAN_CATALOG.restricted).toEqual({
      label: "Restreint (exemple)",
      modules: ["budget", "real-estate", "development", "micro-business"],
      seatLimit: 2,
    });
    expect(DEFAULT_PLAN_KEY).toBe("default");
  });

  it("fails closed for unknown plan keys", () => {
    expect(isPlanKey("platinum")).toBe(false);
    expect(isPlanKey("__proto__")).toBe(false);
    expect(planFor("platinum")).toBeNull();
    expect(planLabel("platinum")).toBe("Offre inconnue");
    expect(planAllowedModules("platinum")).toEqual([]);
    expect(planAllowsModule("platinum", "budget")).toBe(false);
  });

  it("lists modules in catalog order and follows the catalog for `all`", () => {
    expect(planAllowedModules("default")).toEqual([...MODULE_KEYS]);
    expect(planAllowedModules("restricted")).toEqual([
      "budget",
      "real-estate",
      "development",
      "micro-business",
    ]);
  });
});

describe("effective modules: technical activation AND entitlement", () => {
  it("keeps every technically active module under the default plan", () => {
    expect(
      effectiveModules(
        rows(
          ["budget", true],
          ["real-estate", true],
          ["development", true],
          ["ai-costs", true],
          ["profitability", true],
        ),
        "default",
      ),
    ).toEqual(["budget", "real-estate", "development", "ai-costs", "profitability"]);
  });

  it("drops plan-excluded modules without touching the technical rows", () => {
    const technical = rows(
      ["budget", true],
      ["real-estate", true],
      ["development", true],
      ["ai-costs", true],
      ["agents", true],
      ["micro-business", true],
      ["profitability", true],
    );
    const snapshot = JSON.stringify(technical);

    expect(effectiveModules(technical, "restricted")).toEqual([
      "budget",
      "real-estate",
      "development",
      "micro-business",
    ]);
    // Pure resolution never rewrites technical activation: restoring the plan restores them.
    expect(JSON.stringify(technical)).toBe(snapshot);
    expect(effectiveModules(technical, "default")).toContain("profitability");
    expect(effectiveModules(technical, "default")).toContain("ai-costs");
  });

  it("requires prerequisites to be both technically active and entitled", () => {
    const technical = rows(
      ["budget", true],
      ["real-estate", false],
      ["profitability", true],
    );

    expect(effectiveModules(technical, "default")).toEqual(["budget"]);

    const planWithDependentOnly = {
      label: "Dépendant seul",
      modules: ["profitability"] as readonly ModuleKey[],
      seatLimit: null,
    };
    expect(effectiveModulesForPlan(technical, planWithDependentOnly)).toEqual([]);
  });

  it("drops disabled modules and their dependants", () => {
    expect(
      effectiveModules(
        rows(["budget", false], ["real-estate", true], ["profitability", true]),
        "default",
      ),
    ).toEqual(["real-estate"]);
  });

  it("returns nothing for an unknown plan or an absent plan object", () => {
    expect(effectiveModules(rows(["budget", true]), "platinum")).toEqual([]);
    expect(effectiveModules(rows(["budget", true]), null)).toEqual([]);
    expect(effectiveModulesForPlan(rows(["budget", true]), null)).toEqual([]);
  });

  it("ignores unknown technical keys and outputs catalog order", () => {
    expect(
      effectiveModules(
        rows(["legacy", true], ["development", true], ["budget", true]),
        "default",
      ),
    ).toEqual(["budget", "development"]);
  });
});

describe("moduleAvailability", () => {
  it("reports AVAILABLE when technically active and entitled", () => {
    expect(
      moduleAvailability(rows(["budget", true], ["real-estate", true], ["profitability", true]), "default", "profitability"),
    ).toBe("AVAILABLE");
    expect(moduleAvailability(rows(["budget", true], ["development", true]), "restricted", "budget")).toBe(
      "AVAILABLE",
    );
  });

  it("reports NOT_ENTITLED when the plan or its prerequisites exclude the module", () => {
    const technical = rows(["budget", true], ["real-estate", true], ["profitability", true]);
    expect(moduleAvailability(technical, "restricted", "agents")).toBe("NOT_ENTITLED");
    expect(moduleAvailability(technical, "restricted", "profitability")).toBe("NOT_ENTITLED");
    expect(
      moduleAvailability(technical, "default", "profitability"),
    ).toBe("AVAILABLE");
  });

  it("reports MODULE_DISABLED when the plan allows it but technical activation does not", () => {
    expect(
      moduleAvailability(rows(["budget", true], ["real-estate", false], ["profitability", true]), "default", "profitability"),
    ).toBe("MODULE_DISABLED");
    expect(moduleAvailability(rows(["budget", false]), "restricted", "budget")).toBe(
      "MODULE_DISABLED",
    );
  });

  it("does not consider a dependent effective when its prerequisites are not entitled", () => {
    const planWithDependentOnly = {
      label: "Dépendant seul",
      modules: ["profitability"] as readonly ModuleKey[],
      seatLimit: null,
    };
    const technical = rows(["budget", true], ["real-estate", true], ["profitability", true]);

    expect(effectiveModulesForPlan(technical, planWithDependentOnly)).toEqual([]);
  });

  it("fails closed for an unknown plan key, reporting NOT_ENTITLED", () => {
    expect(moduleAvailability(rows(["budget", true]), "platinum", "budget")).toBe("NOT_ENTITLED");
    expect(moduleAvailability(rows(["budget", true]), null, "budget")).toBe("NOT_ENTITLED");
  });
});

describe("seat limits", () => {
  it("treats the default plan as unlimited", () => {
    expect(
      seatUsage("default", { activeMembers: 500, pendingInvitations: 50 }),
    ).toEqual({
      limit: null,
      activeMembers: 500,
      pendingInvitations: 50,
      reserved: 550,
      remaining: null,
    });
    expect(canReserveSeat("default", { activeMembers: 500, pendingInvitations: 50 })).toBe(true);
    expect(canAcceptSeat("default", { activeMembers: 500, alreadyMember: false })).toBe(true);
  });

  it("counts active members and live pending invitations for a new invitation", () => {
    expect(seatUsage("restricted", { activeMembers: 1, pendingInvitations: 1 })).toEqual({
      limit: 2,
      activeMembers: 1,
      pendingInvitations: 1,
      reserved: 2,
      remaining: 0,
    });
    expect(canReserveSeat("restricted", { activeMembers: 1, pendingInvitations: 0 })).toBe(true);
    expect(canReserveSeat("restricted", { activeMembers: 1, pendingInvitations: 1 })).toBe(false);
    expect(canReserveSeat("restricted", { activeMembers: 2, pendingInvitations: 0 })).toBe(false);
  });

  it("counts active members only when accepting, unless already a member", () => {
    expect(canAcceptSeat("restricted", { activeMembers: 1, alreadyMember: false })).toBe(true);
    expect(canAcceptSeat("restricted", { activeMembers: 2, alreadyMember: false })).toBe(false);
    // Grandfathering: an existing member consumes no new seat, even over the cap.
    expect(canAcceptSeat("restricted", { activeMembers: 5, alreadyMember: true })).toBe(true);
  });

  it("never returns a negative remaining count when members exceed a lowered cap", () => {
    expect(seatUsage("restricted", { activeMembers: 4, pendingInvitations: 0 }).remaining).toBe(0);
  });

  it("fails closed for an unknown plan", () => {
    expect(seatUsage("platinum", { activeMembers: 0, pendingInvitations: 0 })).toMatchObject({
      limit: 0,
      remaining: 0,
    });
    expect(canReserveSeat("platinum", { activeMembers: 0, pendingInvitations: 0 })).toBe(false);
    expect(canAcceptSeat("platinum", { activeMembers: 0, alreadyMember: false })).toBe(false);
    expect(canAcceptSeat("platinum", { activeMembers: 0, alreadyMember: true })).toBe(true);
  });
});
