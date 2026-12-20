import Decimal from "decimal.js";
import { describe, expect, it } from "vitest";
import {
  aiCostAcceptanceFingerprint,
  ALERT_KIND_LABELS,
  ALERT_KINDS,
  ALERT_RULE_DESCRIPTIONS,
  alertRulesInputSchema,
  budgetOverrunFingerprint,
  clientConcentrationFingerprint,
  describeAlert,
  growingReworkFingerprint,
  isAlertVisible,
  lowBalanceFingerprint,
  overdueEventFingerprint,
  overdueInvoiceFingerprint,
  paymentDelayPatternFingerprint,
  projectBudgetOverrunFingerprint,
  projectMarginErosionFingerprint,
  resolveAlertRules,
  runwayDeteriorationFingerprint,
  staleIntegrationFingerprint,
  toAlertRulesFormValues,
  upcomingObligationFingerprint,
  unusualExpenseFingerprint,
} from "./domain";

describe("fingerprints", () => {
  it("identifies rule + entity + period, with the period bounding monthly rules", () => {
    expect(lowBalanceFingerprint("account-1")).toBe("low-balance:account-1");
    expect(budgetOverrunFingerprint("category-1", "EUR", "2026-10")).toBe(
      "budget-overrun:category-1:EUR:2026-10",
    );
    expect(unusualExpenseFingerprint("tx-1")).toBe("unusual-expense:tx-1");
    expect(staleIntegrationFingerprint("connection-1")).toBe("stale-integration:connection-1");
    expect(overdueEventFingerprint("cashflow-1")).toBe("overdue-event:cashflow-1");
    expect(overdueInvoiceFingerprint("MANUAL", "inv-1")).toBe("overdue-invoice:manual:inv-1");
    expect(overdueInvoiceFingerprint("IMPORTED", "inv-2")).toBe("overdue-invoice:imported:inv-2");
    expect(paymentDelayPatternFingerprint()).toBe("payment-delay-pattern");
    expect(clientConcentrationFingerprint("EUR", "client:a")).toBe(
      "client-concentration:EUR:client:a",
    );
    expect(runwayDeteriorationFingerprint("USD")).toBe("runway-deterioration:USD");
    expect(upcomingObligationFingerprint("expense-1", "2026-10-15")).toBe(
      "upcoming-obligation:expense-1:2026-10-15",
    );
  });

  it("gives the same overrun a new identity every month", () => {
    expect(budgetOverrunFingerprint("c1", "EUR", "2026-10")).not.toBe(
      budgetOverrunFingerprint("c1", "EUR", "2026-11"),
    );
  });
});

describe("describeAlert", () => {
  it("reads a low balance from its stored inputs", () => {
    const described = describeAlert({
      kind: "LOW_BALANCE",
      inputs: {
        accountName: "Compte courant",
        currency: "EUR",
        balance: "42.50",
        threshold: "100.00",
      },
    });

    expect(described.title).toBe("Solde bas");
    expect(described.reason).toMatch(/Compte courant/);
    expect(described.reason).toMatch(/42,50/);
    expect(described.reason).toMatch(/100,00/);
    expect(described.tone).toBe("warning");
  });

  it("marks a negative balance with the negative tone", () => {
    const described = describeAlert({
      kind: "LOW_BALANCE",
      inputs: { accountName: "Compte courant", currency: "EUR", balance: "-10.00", threshold: "0.00" },
    });

    expect(described.reason).toMatch(/négatif/);
    expect(described.tone).toBe("negative");
  });

  it("reads an overrun with the month label and the percentage", () => {
    const described = describeAlert({
      kind: "BUDGET_OVERRUN",
      inputs: {
        categoryName: "Courses",
        currency: "EUR",
        month: "2026-10",
        planned: "300.00",
        actual: "320.00",
        overrun: "20.00",
        overrunPercent: "6.7",
      },
    });

    expect(described.reason).toMatch(/Courses/);
    expect(described.reason).toMatch(/320,00/);
    expect(described.reason).toMatch(/300,00/);
    expect(described.reason).toMatch(/octobre 2026/);
    expect(described.reason).toMatch(/6,7 %/);
    expect(described.tone).toBe("negative");
  });

  it("reads an unusual expense with its date and threshold", () => {
    const described = describeAlert({
      kind: "UNUSUAL_EXPENSE",
      inputs: {
        label: "Achat ordinateur",
        amount: "1250.00",
        currency: "EUR",
        date: "2026-10-03",
        threshold: "500.00",
      },
    });

    expect(described.reason).toMatch(/Achat ordinateur/);
    // French formatting: thousands separated by a narrow no-break space.
    expect(described.reason).toMatch(/1\s250,00/);
    expect(described.reason).toMatch(/03\/10\/2026/);
    expect(described.reason).toMatch(/500,00/);
  });

  it("reads a stale integration with its provider label and pluralised days", () => {
    const described = describeAlert({
      kind: "STALE_INTEGRATION",
      inputs: {
        provider: "GITHUB",
        instance: "github.com",
        lastSyncedAt: "2026-10-04T12:00:00.000Z",
        daysSince: "2",
        thresholdDays: "1",
      },
    });

    expect(described.reason).toMatch(/GitHub \(github\.com\)/);
    expect(described.reason).toMatch(/2 jours/);
    expect(described.reason).toMatch(/1 jour/);
  });

  it("reads an overdue event, including the unknown amount case", () => {
    const described = describeAlert({
      kind: "OVERDUE_EVENT",
      inputs: {
        propertyName: "Rez-de-chaussée",
        label: "Loyer",
        currency: "EUR",
        amount: "950.00",
        dueDate: "2026-09-15",
        daysLate: "21",
        thresholdDays: "0",
      },
    });

    expect(described.reason).toMatch(/Loyer/);
    expect(described.reason).toMatch(/15\/09\/2026/);
    expect(described.reason).toMatch(/21 jours/);
    expect(described.reason).toMatch(/950,00/);

    const unknown = describeAlert({
      kind: "OVERDUE_EVENT",
      inputs: {
        propertyName: "Rez-de-chaussée",
        label: "Loyer",
        currency: "EUR",
        amount: null,
        dueDate: "2026-09-15",
        daysLate: "21",
        thresholdDays: "0",
      },
    });

    expect(unknown.reason).toMatch(/montant inconnu/);
  });

  it("explains unreadable inputs instead of rendering a blank reason", () => {
    const described = describeAlert({ kind: "BUDGET_OVERRUN", inputs: { nonsense: true } });

    expect(described.reason).toMatch(/relancez une vérification/);
    expect(described.title).toBe("Dépassement de budget");
  });
});

describe("describeAlert — cash planning kinds", () => {
  it("describes an overdue invoice with grace and amount", () => {
    const described = describeAlert({
      kind: "OVERDUE_INVOICE",
      inputs: {
        invoiceId: "inv-1",
        source: "MANUAL",
        reference: "Facture Refonte du 2026-08-15",
        clientName: "Studio Lumen",
        currency: "EUR",
        outstanding: "120.50",
        dueDate: "2026-09-20",
        daysLate: "11",
        thresholdDays: "2",
      },
    });
    expect(described.title).toBe("Facture en retard");
    expect(described.reason).toContain("Facture Refonte du 2026-08-15 (Studio Lumen)");
    expect(described.reason).toContain("11 jours");
    expect(described.reason).toContain("grâce de 2 jours");
    expect(described.reason).toContain("120,50");
    expect(described.tone).toBe("negative");
  });

  it("describes a payment delay pattern and a client concentration", () => {
    const delay = describeAlert({
      kind: "PAYMENT_DELAY_PATTERN",
      inputs: { sampleCount: "4", meanDelayDays: "18", thresholdDays: "15" },
    });
    expect(delay.reason).toContain("4 facture(s)");
    expect(delay.reason).toContain("18 jours");
    expect(delay.reason).toContain("15 jours");

    const concentration = describeAlert({
      kind: "CLIENT_CONCENTRATION",
      inputs: {
        currency: "EUR",
        clientName: "Alpha",
        sharePercent: "62.50",
        largestAmount: "500.00",
        totalOutstanding: "800.00",
        clientCount: "3",
        thresholdPercent: "50",
      },
    });
    expect(concentration.reason).toContain("« Alpha »");
    expect(concentration.reason).toContain("62,5 %");
    expect(concentration.reason).toContain("800,00");
    expect(concentration.reason).toContain("3 clients");
    expect(concentration.tone).toBe("warning");
  });

  it("describes runway deterioration and formats imported currencies safely", () => {
    const runway = describeAlert({
      kind: "RUNWAY_DETERIORATION",
      inputs: {
        currency: "JPY",
        horizonDays: "90",
        inflows: "3000",
        outflows: "9000",
        runwayDays: "30.0",
        thresholdDays: "45",
      },
    });
    expect(runway.reason).toContain("90 jours");
    expect(runway.reason).toContain("30 jours couverts");
    expect(runway.reason).toContain("45 jours");
    expect(runway.reason).toMatch(/3\s000/);
  });

  it("describes an upcoming obligation with its kind, date and due-today wording", () => {
    const described = describeAlert({
      kind: "UPCOMING_OBLIGATION",
      inputs: {
        expenseId: "exp-1",
        label: "TVA",
        kind: "OBLIGATION",
        currency: "EUR",
        amount: "1200.00",
        dueDate: "2026-10-15",
        daysUntil: "0",
        thresholdDays: "14",
      },
    });
    expect(described.title).toBe("Obligation à venir");
    expect(described.reason).toContain("Obligation « TVA »");
    expect(described.reason).toContain("aujourd'hui");
    expect(described.reason).toMatch(/1\s200,00/);
  });
});

describe("resolveAlertRules", () => {
  it("returns the defaults, in canonical order, before any configuration is saved", () => {
    const rules = resolveAlertRules([]);

    expect(rules.map((rule) => rule.kind)).toEqual([...ALERT_KINDS]);
    expect(rules.every((rule) => rule.enabled)).toBe(true);

    const lowBalance = rules[0];
    expect(lowBalance.thresholdAmount?.toFixed(2)).toBe("0.00");

    const threshold = rules[2];
    expect(threshold.thresholdPercent?.toFixed(2)).toBe("80.00");

    const unusual = rules[3];
    expect(unusual.thresholdAmount?.toFixed(2)).toBe("500.00");
    expect(unusual.thresholdCurrency).toBe("EUR");

    expect(rules[4].thresholdDays).toBe(1);
    expect(rules[5].thresholdDays).toBe(0);
    expect(rules.find((rule) => rule.kind === "OVERDUE_INVOICE")?.thresholdDays).toBe(0);
    expect(rules.find((rule) => rule.kind === "PAYMENT_DELAY_PATTERN")?.thresholdDays).toBe(15);
    expect(rules.find((rule) => rule.kind === "CLIENT_CONCENTRATION")?.thresholdPercent?.toString()).toBe("50");
    expect(rules.find((rule) => rule.kind === "RUNWAY_DETERIORATION")?.thresholdDays).toBe(30);
    expect(rules.find((rule) => rule.kind === "UPCOMING_OBLIGATION")?.thresholdDays).toBe(14);
    expect(rules.find((rule) => rule.kind === "PROJECT_BUDGET_OVERRUN")?.thresholdPercent?.toString()).toBe("0");
    expect(rules.find((rule) => rule.kind === "PROJECT_MARGIN_EROSION")?.thresholdPercent?.toString()).toBe("20");
    expect(rules.find((rule) => rule.kind === "GROWING_REWORK")?.thresholdPercent?.toString()).toBe("50");
    expect(rules.find((rule) => rule.kind === "AI_COST_ACCEPTANCE_DROP")?.thresholdPercent?.toString()).toBe("20");
  });

  it("lets a stored row override the defaults, field by field", () => {
    const rules = resolveAlertRules([
      {
        kind: "LOW_BALANCE",
        enabled: false,
        thresholdAmount: new Decimal("250"),
        thresholdCurrency: "USD",
        thresholdPercent: null,
        thresholdDays: null,
      },
      {
        kind: "STALE_INTEGRATION",
        enabled: true,
        thresholdAmount: null,
        thresholdCurrency: null,
        thresholdPercent: null,
        thresholdDays: 7,
      },
    ]);

    const lowBalance = rules.find((rule) => rule.kind === "LOW_BALANCE");
    expect(lowBalance?.enabled).toBe(false);
    expect(lowBalance?.thresholdAmount?.toFixed(2)).toBe("250.00");
    expect(lowBalance?.thresholdCurrency).toBe("USD");

    expect(rules.find((rule) => rule.kind === "STALE_INTEGRATION")?.thresholdDays).toBe(7);
    // Untouched kinds keep their defaults.
    expect(rules.find((rule) => rule.kind === "OVERDUE_EVENT")?.thresholdDays).toBe(0);
  });
});

const VALID_FORM = {
  lowBalance: { enabled: true, thresholdAmount: "100,00", thresholdCurrency: "EUR" },
  budgetOverrun: { enabled: true, thresholdPercent: "10" },
  budgetThreshold: { enabled: true, thresholdPercent: "80" },
  unusualExpense: { enabled: true, thresholdAmount: "500", thresholdCurrency: "EUR" },
  staleIntegration: { enabled: true, thresholdDays: "2" },
  overdueEvent: { enabled: true, thresholdDays: "0" },
  aiBudgetOverrun: { enabled: true, thresholdPercent: "5" },
  aiBudgetThreshold: { enabled: true, thresholdPercent: "75" },
  overdueInvoice: { enabled: true, thresholdDays: "2" },
  paymentDelayPattern: { enabled: true, thresholdDays: "15" },
  clientConcentration: { enabled: true, thresholdPercent: "50" },
  runwayDeterioration: { enabled: true, thresholdDays: "30" },
  upcomingObligation: { enabled: true, thresholdDays: "14" },
  projectBudgetOverrun: { enabled: true, thresholdPercent: "5" },
  projectMarginErosion: { enabled: true, thresholdPercent: "20" },
  growingRework: { enabled: true, thresholdPercent: "50" },
  aiCostAcceptance: { enabled: true, thresholdPercent: "20" },
};

describe("alertRulesInputSchema", () => {
  it("accepts a complete configuration and normalises it", () => {
    const parsed = alertRulesInputSchema.safeParse(VALID_FORM);

    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.lowBalance.thresholdAmount?.toFixed(2)).toBe("100.00");
      expect(parsed.data.budgetOverrun.thresholdPercent?.toFixed(2)).toBe("10.00");
      expect(parsed.data.staleIntegration.thresholdDays).toBe(2);
      expect(parsed.data.overdueEvent.thresholdDays).toBe(0);
    }
  });

  it("accepts empty fields: an empty threshold falls back to the default", () => {
    const parsed = alertRulesInputSchema.safeParse({
      lowBalance: { enabled: true, thresholdAmount: "", thresholdCurrency: "" },
      budgetOverrun: { enabled: false, thresholdPercent: "" },
      budgetThreshold: { enabled: false, thresholdPercent: "" },
      unusualExpense: { enabled: false, thresholdAmount: "", thresholdCurrency: "" },
      staleIntegration: { enabled: true, thresholdDays: "" },
      overdueEvent: { enabled: false, thresholdDays: "" },
      aiBudgetOverrun: { enabled: false, thresholdPercent: "" },
      aiBudgetThreshold: { enabled: true, thresholdPercent: "" },
      overdueInvoice: { enabled: true, thresholdDays: "" },
      paymentDelayPattern: { enabled: false, thresholdDays: "" },
      clientConcentration: { enabled: false, thresholdPercent: "" },
      runwayDeterioration: { enabled: false, thresholdDays: "" },
      upcomingObligation: { enabled: true, thresholdDays: "" },
      projectBudgetOverrun: { enabled: false, thresholdPercent: "" },
      projectMarginErosion: { enabled: true, thresholdPercent: "" },
      growingRework: { enabled: false, thresholdPercent: "" },
      aiCostAcceptance: { enabled: true, thresholdPercent: "" },
    });

    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.lowBalance.thresholdAmount).toBeNull();
      expect(parsed.data.lowBalance.thresholdCurrency).toBeNull();
      expect(parsed.data.staleIntegration.thresholdDays).toBeNull();
    }
  });

  it("refuses a positive low-balance threshold without a currency", () => {
    const parsed = alertRulesInputSchema.safeParse({
      ...VALID_FORM,
      lowBalance: { enabled: true, thresholdAmount: "100", thresholdCurrency: "" },
    });

    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(parsed.error.issues.some((issue) => issue.path.join(".") === "lowBalance.thresholdCurrency")).toBe(true);
    }
  });

  it("accepts a zero low-balance threshold without a currency: zero reads the same everywhere", () => {
    const parsed = alertRulesInputSchema.safeParse({
      ...VALID_FORM,
      lowBalance: { enabled: true, thresholdAmount: "0", thresholdCurrency: "" },
    });

    expect(parsed.success).toBe(true);
  });

  it("refuses a negative low-balance threshold", () => {
    const parsed = alertRulesInputSchema.safeParse({
      ...VALID_FORM,
      lowBalance: { enabled: true, thresholdAmount: "-1", thresholdCurrency: "EUR" },
    });

    expect(parsed.success).toBe(false);
  });

  it("requires a positive amount and a currency for an enabled unusual-expense rule", () => {
    const noAmount = alertRulesInputSchema.safeParse({
      ...VALID_FORM,
      unusualExpense: { enabled: true, thresholdAmount: "", thresholdCurrency: "EUR" },
    });
    expect(noAmount.success).toBe(false);

    const noCurrency = alertRulesInputSchema.safeParse({
      ...VALID_FORM,
      unusualExpense: { enabled: true, thresholdAmount: "500", thresholdCurrency: "" },
    });
    expect(noCurrency.success).toBe(false);

    // Disabled with empty fields is a valid "off" state.
    const off = alertRulesInputSchema.safeParse({
      ...VALID_FORM,
      unusualExpense: { enabled: false, thresholdAmount: "", thresholdCurrency: "" },
    });
    expect(off.success).toBe(true);
  });

  it("bounds the percentage and the day counts", () => {
    const hugePercent = alertRulesInputSchema.safeParse({
      ...VALID_FORM,
      budgetOverrun: { enabled: true, thresholdPercent: "5000" },
    });
    expect(hugePercent.success).toBe(false);

    const negativeDays = alertRulesInputSchema.safeParse({
      ...VALID_FORM,
      overdueEvent: { enabled: true, thresholdDays: "-1" },
    });
    expect(negativeDays.success).toBe(false);

    const fractionalDays = alertRulesInputSchema.safeParse({
      ...VALID_FORM,
      overdueEvent: { enabled: true, thresholdDays: "2.5" },
    });
    expect(fractionalDays.success).toBe(false);
  });

  it("refuses a stale threshold under one day", () => {
    const parsed = alertRulesInputSchema.safeParse({
      ...VALID_FORM,
      staleIntegration: { enabled: true, thresholdDays: "0" },
    });

    expect(parsed.success).toBe(false);
  });

  it("validates the cash alert thresholds", () => {
    expect(alertRulesInputSchema.safeParse({ ...VALID_FORM, overdueInvoice: { enabled: true, thresholdDays: "0" } }).success).toBe(true);
    expect(alertRulesInputSchema.safeParse({ ...VALID_FORM, paymentDelayPattern: { enabled: true, thresholdDays: "0" } }).success).toBe(false);
    expect(alertRulesInputSchema.safeParse({ ...VALID_FORM, runwayDeterioration: { enabled: true, thresholdDays: "0" } }).success).toBe(false);
    expect(alertRulesInputSchema.safeParse({ ...VALID_FORM, clientConcentration: { enabled: true, thresholdPercent: "0" } }).success).toBe(false);
    expect(alertRulesInputSchema.safeParse({ ...VALID_FORM, clientConcentration: { enabled: true, thresholdPercent: "101" } }).success).toBe(false);
    expect(alertRulesInputSchema.safeParse({ ...VALID_FORM, clientConcentration: { enabled: true, thresholdPercent: "100" } }).success).toBe(true);
    expect(alertRulesInputSchema.safeParse({ ...VALID_FORM, upcomingObligation: { enabled: true, thresholdDays: "0" } }).success).toBe(true);
  });

  it("bounds the target-margin percentage and accepts zero for the other margin-risk rules", () => {
    expect(
      alertRulesInputSchema.safeParse({ ...VALID_FORM, projectMarginErosion: { enabled: true, thresholdPercent: "101" } }).success,
    ).toBe(false);
    expect(
      alertRulesInputSchema.safeParse({ ...VALID_FORM, projectMarginErosion: { enabled: true, thresholdPercent: "-1" } }).success,
    ).toBe(false);
    expect(
      alertRulesInputSchema.safeParse({ ...VALID_FORM, projectMarginErosion: { enabled: true, thresholdPercent: "100" } }).success,
    ).toBe(true);
    expect(
      alertRulesInputSchema.safeParse({ ...VALID_FORM, projectBudgetOverrun: { enabled: true, thresholdPercent: "0" } }).success,
    ).toBe(true);
    expect(
      alertRulesInputSchema.safeParse({ ...VALID_FORM, growingRework: { enabled: true, thresholdPercent: "0" } }).success,
    ).toBe(true);
    expect(
      alertRulesInputSchema.safeParse({ ...VALID_FORM, aiCostAcceptance: { enabled: true, thresholdPercent: "0" } }).success,
    ).toBe(true);
  });
});

describe("toAlertRulesFormValues", () => {
  it("round-trips the effective configuration into strings the form can edit", () => {
    const values = toAlertRulesFormValues(resolveAlertRules([]));

    expect(values.lowBalance).toEqual({ enabled: true, thresholdAmount: "0.00", thresholdCurrency: "" });
    expect(values.unusualExpense.thresholdAmount).toBe("500.00");
    expect(values.unusualExpense.thresholdCurrency).toBe("EUR");
    expect(values.staleIntegration.thresholdDays).toBe("1");
    expect(values.overdueEvent.thresholdDays).toBe("0");
    expect(values.overdueInvoice).toEqual({ enabled: true, thresholdDays: "0" });
    expect(values.paymentDelayPattern).toEqual({ enabled: true, thresholdDays: "15" });
    expect(values.clientConcentration).toEqual({ enabled: true, thresholdPercent: "50" });
    expect(values.runwayDeterioration).toEqual({ enabled: true, thresholdDays: "30" });
    expect(values.upcomingObligation).toEqual({ enabled: true, thresholdDays: "14" });

    // The strings feed the same schema the action validates with.
    expect(alertRulesInputSchema.safeParse(values).success).toBe(true);
  });
});

describe("describeAlert — margin-risk kinds", () => {
  it("describes a project budget overrun against the implied estimate", () => {
    const described = describeAlert({
      kind: "PROJECT_BUDGET_OVERRUN",
      inputs: {
        projectName: "Refonte",
        currency: "EUR",
        month: "2026-06",
        impliedTotal: "100.00",
        retainedTotal: "600.00",
        overrun: "500.00",
        overrunPercent: "500.0",
        estimateDate: "2026-06-15",
        thresholdPercent: "10.0",
      },
    });

    expect(described.title).toBe("Dépassement de l'estimé");
    expect(described.reason).toContain("« Refonte »");
    expect(described.reason).toContain("15/06/2026");
    expect(described.reason).toMatch(/500,00/);
    expect(described.reason).toContain("500 %");
    expect(described.reason).toContain("10 %");
    expect(described.tone).toBe("negative");
  });

  it("describes a project margin below target", () => {
    const described = describeAlert({
      kind: "PROJECT_MARGIN_EROSION",
      inputs: {
        projectName: "Refonte",
        currency: "EUR",
        month: "2026-06",
        revenue: "800.00",
        margin: "120.00",
        marginPercent: "15.0",
        thresholdPercent: "20.0",
      },
    });

    expect(described.title).toBe("Marge sous la cible");
    expect(described.reason).toContain("juin 2026");
    expect(described.reason).toMatch(/800,00/);
    expect(described.reason).toContain("15 %");
    expect(described.reason).toContain("20 %");
    expect(described.tone).toBe("warning");
  });

  it("describes growing rework month over month", () => {
    const described = describeAlert({
      kind: "GROWING_REWORK",
      inputs: {
        month: "2026-06",
        previousMonth: "2026-05",
        currentSignals: "6",
        previousSignals: "4",
        growthPercent: "50.0",
        thresholdPercent: "50.0",
      },
    });

    expect(described.title).toBe("Reprise en hausse");
    expect(described.reason).toContain("6 contre 4");
    expect(described.reason).toContain("+50 %");
    expect(described.reason).toContain("juin 2026");
    expect(described.reason).toContain("mai 2026");
  });

  it("describes AI cost up while acceptance falls", () => {
    const described = describeAlert({
      kind: "AI_COST_ACCEPTANCE_DROP",
      inputs: {
        currency: "EUR",
        month: "2026-06",
        previousMonth: "2026-05",
        currentCost: "120.00",
        previousCost: "100.00",
        costGrowthPercent: "20.0",
        currentAcceptancePercent: "45.0",
        previousAcceptancePercent: "75.0",
        currentAccepted: "9",
        currentKnown: "20",
        previousAccepted: "12",
        previousKnown: "16",
        thresholdPercent: "20.0",
      },
    });

    expect(described.title).toBe("Coût IA en hausse, acceptation en baisse");
    expect(described.reason).toMatch(/120,00/);
    expect(described.reason).toMatch(/100,00/);
    expect(described.reason).toContain("+20 %");
    expect(described.reason).toContain("75 % (12/16)");
    expect(described.reason).toContain("45 % (9/20)");
  });

  it("explains unreadable inputs instead of rendering blank", () => {
    const described = describeAlert({ kind: "PROJECT_MARGIN_EROSION", inputs: {} });
    expect(described.reason).toContain("Données de l'alerte incomplètes");
  });

  it("fingerprints are stable and scoped by entity and month", () => {
    expect(projectBudgetOverrunFingerprint("P1", "EUR", "2026-06")).toBe(
      "project-budget-overrun:P1:EUR:2026-06",
    );
    expect(projectMarginErosionFingerprint("P1", "EUR", "2026-06")).toBe(
      "project-margin-erosion:P1:EUR:2026-06",
    );
    expect(growingReworkFingerprint("2026-06")).toBe("growing-rework:2026-06");
    expect(aiCostAcceptanceFingerprint("EUR", "2026-06")).toBe("ai-cost-acceptance:EUR:2026-06");
  });

  it("never gives investment or tax advice in labels or rule descriptions", () => {
    const copy = [
      ...Object.values(ALERT_KIND_LABELS),
      ...Object.values(ALERT_RULE_DESCRIPTIONS),
    ].join(" ");
    for (const forbidden of [/conseil en investissement/i, /conseil fiscal/i, /avantage fiscal/i, /rendement attendu/i, /recommandation d'investissement/i]) {
      expect(copy).not.toMatch(forbidden);
    }
  });
});

describe("isAlertVisible — confidential margin-risk kinds", () => {
  it("hides cost and margin alert kinds without read-internal-rates, even when their module is active", () => {
    for (const kind of ["PROJECT_BUDGET_OVERRUN", "PROJECT_MARGIN_EROSION", "AI_COST_ACCEPTANCE_DROP"] as const) {
      const moduleKey = kind === "AI_COST_ACCEPTANCE_DROP" ? "agents" : "micro-business";
      expect(isAlertVisible(kind, [moduleKey])).toBe(false);
      expect(isAlertVisible(kind, [moduleKey], { canReadConfidential: false })).toBe(false);
      expect(isAlertVisible(kind, [moduleKey], { canReadConfidential: true })).toBe(true);
      expect(isAlertVisible(kind, [], { canReadConfidential: true })).toBe(false);
    }
  });

  it("keeps the count-only rework alert and the existing kinds on their module rule", () => {
    expect(isAlertVisible("GROWING_REWORK", ["agents"])).toBe(true);
    expect(isAlertVisible("GROWING_REWORK", [])).toBe(false);
    expect(isAlertVisible("LOW_BALANCE", ["budget"])).toBe(true);
    expect(isAlertVisible("LOW_BALANCE", [])).toBe(false);
  });
});
