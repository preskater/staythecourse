"use client";

import { zodResolver } from "@hookform/resolvers/zod";
import Decimal from "decimal.js";
import { Fragment, useRef, useState } from "react";
import { type Path, useForm, useWatch } from "react-hook-form";
import {
  Badge,
  Card,
  Field,
  Notice,
  StatCard,
  TableShell,
  inputClass,
  submitClass,
  tdClass,
  thClass,
} from "@/components/ui";
import { formatDateOnly } from "@/lib/dates";
import {
  formatMoney,
  SUPPORTED_CURRENCIES,
  type Currency,
} from "@/lib/money";
import {
  LOAN_INSURANCE_MODES,
  LOAN_INSURANCE_MODE_LABELS,
  LOAN_PURPOSES,
  LOAN_PURPOSE_LABELS,
} from "@/modules/loans/domain";
import type {
  SerializedAffordabilityAssessment,
  SerializedLoanSimulationResult,
} from "@/modules/loans/loan-simulation-contract";
import {
  loanSimulationInputSchema,
  type LoanSimulationInput,
} from "@/modules/loans/simulation";
import {
  simulateLoanAction,
  type LoanSimulationActionResult,
} from "../actions";
import { LoanForm } from "../loan-form";

const PERCENT_FORMAT = new Intl.NumberFormat("fr-FR", {
  minimumFractionDigits: 0,
  maximumFractionDigits: 4,
});

function money(value: string, currency: Currency): string {
  return formatMoney({ amount: new Decimal(value), currency });
}

function dateLabel(value: string): string {
  return formatDateOnly(new Date(`${value}T00:00:00.000Z`));
}

function rateLabel(value: string | null): string {
  return value === null ? "non calculable" : `${PERCENT_FORMAT.format(Number(value))} %`;
}

const AFFORDABILITY_VERDICT_LABELS: Record<
  SerializedAffordabilityAssessment["verdict"],
  string
> = {
  ACCEPTABLE: "Acceptable",
  TIGHT: "Juste",
  RISKY: "Risqué",
  INSUFFICIENT_DATA: "Évaluation impossible",
};

const AFFORDABILITY_VERDICT_TONES: Record<
  SerializedAffordabilityAssessment["verdict"],
  "positive" | "warning" | "negative" | "neutral"
> = {
  ACCEPTABLE: "positive",
  TIGHT: "warning",
  RISKY: "negative",
  INSUFFICIENT_DATA: "neutral",
};

const AFFORDABILITY_SOURCE_LABELS: Record<
  SerializedAffordabilityAssessment["inputs"]["income"]["source"],
  string
> = {
  RECORDED: "Enregistré",
  DERIVED: "Calculé",
  UNKNOWN: "Inconnu",
};

const PERCENT_TWO_FORMAT = new Intl.NumberFormat("fr-FR", {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

function percentTwo(value: string): string {
  return `${PERCENT_TWO_FORMAT.format(Number(value))} %`;
}

function affordabilityValue(
  input: SerializedAffordabilityAssessment["inputs"]["income"],
  currency: Currency,
): string {
  return input.value === null ? "non renseigné" : money(input.value, currency);
}

function monthlyHint(simulation: SerializedLoanSimulationResult): string {
  const parts = [`Hors assurance : ${money(simulation.monthlyPayment, simulation.currency)}`];
  if (simulation.monthlyInsurance !== "0.00") {
    parts.push(`assurance du 1er mois : ${money(simulation.monthlyInsurance, simulation.currency)}`);
  }
  if (simulation.insuranceVaries) {
    parts.push("assurance dégressive, montant du 1er mois");
  }
  if (simulation.deferredMonths > 0) {
    parts.push(`hors différé de ${simulation.deferredMonths} mois`);
  }
  return parts.join(" · ");
}

/**
 * "Simuler un prêt" — a read-only scenario (M21-04).
 *
 * Sections collect the contemplated loan's terms; the Server Action validates them
 * again and returns serialised engine figures. Nothing is stored: the schedule lives
 * in this component only, and the optional "Créer ce prêt" button reveals the
 * registry's own creation form, pre-filled — the loan is written only when that
 * separate form is submitted. Any input change clears the previous result so stale
 * figures never sit beside new values.
 */
export function LoanSimulation({
  properties,
  canLinkProperty,
  defaultCurrency,
  defaultFirstDueMonth,
}: {
  properties: { id: string; name: string }[];
  canLinkProperty: boolean;
  defaultCurrency: Currency;
  defaultFirstDueMonth: string;
}) {
  const form = useForm<LoanSimulationInput>({
    resolver: zodResolver(loanSimulationInputSchema, undefined, { raw: true }),
    // The insurance parameter of an unchosen mode is unmounted: dropping it on unmount
    // keeps a stale (possibly invalid) hidden value from blocking the submission.
    shouldUnregister: true,
    defaultValues: {
      initialPrincipal: "",
      currency: defaultCurrency,
      annualRate: "",
      termValue: "",
      termUnit: "MONTHS",
      firstDueMonth: defaultFirstDueMonth,
      paymentDay: "1",
      interestOnlyMonths: "0",
      insuranceMode: "NONE",
      insuranceMonthlyAmount: "",
      insuranceRate: "",
      fees: "0",
      lender: "",
      purpose: "OTHER",
      propertyId: "",
    },
  });

  const [pending, setPending] = useState(false);
  const [result, setResult] = useState<LoanSimulationActionResult | null>(null);
  const [simulation, setSimulation] = useState<SerializedLoanSimulationResult | null>(null);
  const [showCreate, setShowCreate] = useState(false);
  const [simulationKey, setSimulationKey] = useState(0);
  const [submittedPayload, setSubmittedPayload] = useState<LoanSimulationInput | null>(null);
  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState<string | null>(null);
  // Bumped on every edit and new request: an answer from an older request is ignored.
  const operationRef = useRef(0);

  const { errors } = form.formState;
  const insuranceMode = useWatch({ control: form.control, name: "insuranceMode" });

  // A stale result next to edited inputs would mislead: any change clears it.
  function clearStaleResult(): void {
    operationRef.current += 1;
    if (
      !simulation &&
      !showCreate &&
      !result &&
      !submittedPayload &&
      !exportError &&
      !pending &&
      !exporting
    ) {
      return;
    }
    setSimulation(null);
    setShowCreate(false);
    setResult(null);
    setSubmittedPayload(null);
    setExportError(null);
    setPending(false);
    setExporting(false);
  }

  async function exportSchedule(): Promise<void> {
    if (!submittedPayload) {
      return;
    }
    const requestId = ++operationRef.current;
    setExporting(true);
    setExportError(null);
    try {
      const response = await fetch("/api/export/loans/simulate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(submittedPayload),
      });
      if (operationRef.current !== requestId) {
        return;
      }
      if (!response.ok) {
        setExportError("L'export de l'échéancier a échoué. Réessayez dans un instant.");
        return;
      }
      const blob = await response.blob();
      if (operationRef.current !== requestId) {
        return;
      }
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = "simulation-pret.csv";
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      URL.revokeObjectURL(url);
    } catch {
      if (operationRef.current === requestId) {
        setExportError("L'export de l'échéancier a échoué. Réessayez dans un instant.");
      }
    } finally {
      if (operationRef.current === requestId) {
        setExporting(false);
      }
    }
  }

  async function submitValues(values: LoanSimulationInput): Promise<void> {
    const requestId = ++operationRef.current;
    setPending(true);
    setResult(null);
    setSimulation(null);
    setShowCreate(false);
    setSubmittedPayload(null);
    setExportError(null);

    // The parameter of the mode not chosen is never sent, even if a stale value survived.
    const usesFixed = values.insuranceMode === "FIXED_MONTHLY";
    const usesRate =
      values.insuranceMode === "RATE_OF_PRINCIPAL" ||
      values.insuranceMode === "RATE_OF_BALANCE";
    const payload = {
      ...values,
      insuranceMonthlyAmount: usesFixed ? (values.insuranceMonthlyAmount ?? "") : "",
      insuranceRate: usesRate ? (values.insuranceRate ?? "") : "",
    };

    try {
      const outcome = await simulateLoanAction(payload);
      if (operationRef.current !== requestId) {
        return;
      }
      setResult(outcome);

      if (outcome.status === "ok") {
        setSimulation(outcome.simulation);
        setSubmittedPayload(payload);
        setSimulationKey((key) => key + 1);
      } else if (outcome.status === "invalid") {
        for (const [field, messages] of Object.entries(outcome.fieldErrors)) {
          form.setError(field as Path<LoanSimulationInput>, {
            type: "server",
            message: messages.join(" "),
          });
        }
      }
    } catch {
      if (operationRef.current === requestId) {
        setResult({
          status: "error",
          message: "La simulation n'a pas pu être calculée. Réessayez dans un instant.",
        });
      }
    } finally {
      if (operationRef.current === requestId) {
        setPending(false);
      }
    }
  }

  return (
    <>
      <form
        onSubmit={(event) => {
          void form.handleSubmit(submitValues)(event);
        }}
        onChange={clearStaleResult}
        noValidate
        className="flex flex-col gap-4"
      >
        {result && result.status !== "ok" ? (
          <Notice tone="error">{result.message}</Notice>
        ) : null}

        <Card
          title="Termes du prêt"
          description="Montants et taux acceptent la virgule française. Tous les champs sont validés à nouveau sur le serveur."
        >
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            <Field
              label="Montant emprunté"
              htmlFor="sim-principal"
              error={errors.initialPrincipal?.message}
            >
              <input
                id="sim-principal"
                className={inputClass}
                inputMode="decimal"
                placeholder="200 000,00"
                autoComplete="off"
                {...form.register("initialPrincipal")}
              />
            </Field>

            <Field label="Devise" htmlFor="sim-currency" error={errors.currency?.message}>
              <select id="sim-currency" className={inputClass} {...form.register("currency")}>
                {SUPPORTED_CURRENCIES.map((currency) => (
                  <option key={currency} value={currency}>
                    {currency}
                  </option>
                ))}
              </select>
            </Field>

            <Field
              label="Taux annuel (%)"
              htmlFor="sim-rate"
              error={errors.annualRate?.message}
              hint="Taux nominal annuel, par exemple 3,45 %."
            >
              <input
                id="sim-rate"
                className={inputClass}
                inputMode="decimal"
                placeholder="3,45 %"
                autoComplete="off"
                {...form.register("annualRate")}
              />
            </Field>

            <Field label="Durée" htmlFor="sim-term" error={errors.termValue?.message}>
              <div className="flex gap-2">
                <input
                  id="sim-term"
                  className={inputClass}
                  inputMode="numeric"
                  placeholder="240"
                  autoComplete="off"
                  {...form.register("termValue")}
                />
                <select
                  aria-label="Unité de durée"
                  className={`${inputClass} w-32`}
                  {...form.register("termUnit")}
                >
                  <option value="MONTHS">Mois</option>
                  <option value="YEARS">Années</option>
                </select>
              </div>
            </Field>

            <Field
              label="Première échéance (mois)"
              htmlFor="sim-month"
              error={errors.firstDueMonth?.message}
            >
              <input
                id="sim-month"
                type="month"
                className={inputClass}
                {...form.register("firstDueMonth")}
              />
            </Field>

            <Field
              label="Jour de paiement"
              htmlFor="sim-day"
              error={errors.paymentDay?.message}
              hint="1 à 31, ramené au dernier jour des mois courts."
            >
              <input
                id="sim-day"
                className={inputClass}
                inputMode="numeric"
                autoComplete="off"
                {...form.register("paymentDay")}
              />
            </Field>

            <Field
              label="Différé (mois d'intérêts seuls)"
              htmlFor="sim-deferral"
              error={errors.interestOnlyMonths?.message}
              hint="0 par défaut."
            >
              <input
                id="sim-deferral"
                className={inputClass}
                inputMode="numeric"
                autoComplete="off"
                {...form.register("interestOnlyMonths")}
              />
            </Field>
          </div>
        </Card>

        <Card
          title="Assurance et frais"
          description="L'assurance est un coût à part : elle n'amortit jamais le capital."
        >
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            <Field
              label="Mode d'assurance"
              htmlFor="sim-insurance-mode"
              error={errors.insuranceMode?.message}
            >
              <select
                id="sim-insurance-mode"
                className={inputClass}
                {...form.register("insuranceMode")}
              >
                {LOAN_INSURANCE_MODES.map((mode) => (
                  <option key={mode} value={mode}>
                    {LOAN_INSURANCE_MODE_LABELS[mode]}
                  </option>
                ))}
              </select>
            </Field>

            {insuranceMode === "FIXED_MONTHLY" ? (
              <Field
                label="Assurance mensuelle"
                htmlFor="sim-insurance-amount"
                error={errors.insuranceMonthlyAmount?.message}
              >
                <input
                  id="sim-insurance-amount"
                  className={inputClass}
                  inputMode="decimal"
                  placeholder="25,00"
                  autoComplete="off"
                  {...form.register("insuranceMonthlyAmount")}
                />
              </Field>
            ) : null}

            {insuranceMode === "RATE_OF_PRINCIPAL" || insuranceMode === "RATE_OF_BALANCE" ? (
              <Field
                label="Taux annuel d'assurance (%)"
                htmlFor="sim-insurance-rate"
                error={errors.insuranceRate?.message}
                hint={
                  insuranceMode === "RATE_OF_PRINCIPAL"
                    ? "Appliqué au capital initial."
                    : "Appliqué au capital restant dû : il diminue chaque mois."
                }
              >
                <input
                  id="sim-insurance-rate"
                  className={inputClass}
                  inputMode="decimal"
                  placeholder="0,36 %"
                  autoComplete="off"
                  {...form.register("insuranceRate")}
                />
              </Field>
            ) : null}

            <Field
              label="Frais de dossier"
              htmlFor="sim-fees"
              error={errors.fees?.message}
              hint="Indiquez 0 s'il n'y en a pas."
            >
              <input
                id="sim-fees"
                className={inputClass}
                inputMode="decimal"
                placeholder="0,00"
                autoComplete="off"
                {...form.register("fees")}
              />
            </Field>

            <Field
              label="Prêteur (facultatif)"
              htmlFor="sim-lender"
              error={errors.lender?.message}
            >
              <input
                id="sim-lender"
                className={inputClass}
                autoComplete="off"
                {...form.register("lender")}
              />
            </Field>
          </div>
        </Card>

        <Card title="Objet et bien">
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            <Field label="Objet du prêt" htmlFor="sim-purpose" error={errors.purpose?.message}>
              <select id="sim-purpose" className={inputClass} {...form.register("purpose")}>
                {LOAN_PURPOSES.map((purpose) => (
                  <option key={purpose} value={purpose}>
                    {LOAN_PURPOSE_LABELS[purpose]}
                  </option>
                ))}
              </select>
            </Field>

            {canLinkProperty ? (
              <Field
                label="Bien lié (facultatif)"
                htmlFor="sim-property"
                error={errors.propertyId?.message}
                hint={
                  properties.length === 0
                    ? "Aucun bien enregistré dans cet espace."
                    : "Le lien n'est enregistré que si vous créez le prêt."
                }
              >
                <select id="sim-property" className={inputClass} {...form.register("propertyId")}>
                  <option value="">Aucun bien</option>
                  {properties.map((property) => (
                    <option key={property.id} value={property.id}>
                      {property.name}
                    </option>
                  ))}
                </select>
              </Field>
            ) : (
              <p className="text-sm text-zinc-600 dark:text-zinc-400 sm:col-span-2">
                Le module Immobilier n&apos;est pas actif dans cet espace : le prêt simulé ne
                peut pas être lié à un bien.
              </p>
            )}
          </div>
        </Card>

        <div>
          <button type="submit" className={submitClass} disabled={pending}>
            {pending ? "Simulation..." : "Simuler le prêt"}
          </button>
        </div>
      </form>

      {simulation ? (
        <>
          <Card
            title="Résumé de la simulation"
            description={`Simulation non enregistrée · ${simulation.termMonths} mois${
              simulation.deferredMonths > 0
                ? ` dont ${simulation.deferredMonths} mois de différé`
                : ""
            } · dernière échéance le ${dateLabel(simulation.endDate)} · devise ${simulation.currency}`}
          >
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
              <StatCard
                label="Mensualité (assurance comprise)"
                value={money(simulation.monthlyPaymentWithInsurance, simulation.currency)}
                hint={monthlyHint(simulation)}
              />
              <StatCard
                label="Intérêts totaux"
                value={money(simulation.totalInterest, simulation.currency)}
              />
              <StatCard
                label="Assurance totale"
                value={money(simulation.totalInsurance, simulation.currency)}
              />
              <StatCard
                label="Frais de dossier"
                value={money(simulation.totalFees, simulation.currency)}
              />
              <StatCard
                label="Coût total du crédit"
                value={money(simulation.totalCost, simulation.currency)}
                hint="Intérêts + assurance + frais, hors capital remboursé."
              />
              <StatCard
                label="TAEG"
                value={rateLabel(simulation.effectiveAnnualRate)}
                hint={
                  simulation.effectiveAnnualRate === null
                    ? "Non calculable : les frais absorbent le capital emprunté."
                    : "Taux annuel effectif global, frais et assurance compris."
                }
              />
              <StatCard
                label="Durée"
                value={`${simulation.termMonths} mois`}
                hint={`Fin de l'échéancier : ${dateLabel(simulation.endDate)}`}
              />
            </div>

            <div className="mt-3">
              <Notice tone="info">
                Aide à la décision : cette simulation ne constitue ni un conseil financier ni
                un conseil fiscal. Vérifiez les conditions exactes (taux, assurance, frais)
                auprès du prêteur.
              </Notice>
            </div>
          </Card>

          <Card
            title="Accessibilité du prêt"
            description="Évaluation indicative calculée sur le serveur à partir de vos revenus et dépenses enregistrés et de vos prêts existants. Chaque valeur indique sa source ; une donnée manquante n'est jamais remplacée par zéro."
          >
            <div className="flex flex-wrap items-center gap-2">
              <Badge tone={AFFORDABILITY_VERDICT_TONES[simulation.affordability.verdict]}>
                {AFFORDABILITY_VERDICT_LABELS[simulation.affordability.verdict]}
              </Badge>
              {simulation.affordability.verdict === "INSUFFICIENT_DATA" ? (
                <span className="text-sm text-zinc-600 dark:text-zinc-400">
                  Les données nécessaires ne sont pas toutes disponibles : aucun verdict
                  n&apos;est rendu.
                </span>
              ) : null}
            </div>

            {simulation.affordability.verdict === "INSUFFICIENT_DATA" ? (
              <div className="mt-3 flex flex-col gap-2">
                <Notice tone="warning">
                  Évaluation impossible : les données manquantes sont listées ci-dessous.
                  Aucun verdict n&apos;est rendu à leur place.
                </Notice>
                <ul className="list-disc pl-5 text-sm text-zinc-700 dark:text-zinc-300">
                  {simulation.affordability.missing.map((item) => (
                    <li key={item}>{item}</li>
                  ))}
                </ul>
              </div>
            ) : null}

            {simulation.affordability.debtRatioPercent !== null ||
            simulation.affordability.remainingToLive !== null ? (
              <div className="mt-3 grid gap-3 sm:grid-cols-2">
                {simulation.affordability.debtRatioPercent !== null ? (
                  <StatCard
                    label="Taux d'endettement"
                    value={percentTwo(simulation.affordability.debtRatioPercent)}
                    hint={`Plafond documenté : ${percentTwo(simulation.affordability.thresholds.maxDebtRatioPercent)} (inclus).`}
                  />
                ) : null}
                {simulation.affordability.remainingToLive !== null ? (
                  <StatCard
                    label="Reste à vivre mensuel"
                    value={money(
                      simulation.affordability.remainingToLive,
                      simulation.currency,
                    )}
                    tone={
                      simulation.affordability.remainingToLive.startsWith("-")
                        ? "negative"
                        : "neutral"
                    }
                    hint={
                      simulation.affordability.thresholds.remainingFloorApplicable
                        ? `Seuil minimal : ${money(
                            simulation.affordability.thresholds.minRemainingToLive,
                            simulation.affordability.thresholds.minRemainingToLiveCurrency,
                          )} par mois (inclus).`
                        : `Comparaison au seuil indisponible en ${simulation.currency} : seul ${simulation.affordability.thresholds.minRemainingToLiveCurrency} dispose d'un seuil documenté.`
                    }
                  />
                ) : null}
              </div>
            ) : null}

            <p className="mt-3 text-xs text-zinc-500 dark:text-zinc-400">
              Seuils documentés : taux d&apos;endettement maximal{" "}
              {percentTwo(simulation.affordability.thresholds.maxDebtRatioPercent)} (inclus) ;
              reste à vivre minimal{" "}
              {money(
                simulation.affordability.thresholds.minRemainingToLive,
                simulation.affordability.thresholds.minRemainingToLiveCurrency,
              )}{" "}
              par mois (inclus, appliqué uniquement en{" "}
              {simulation.affordability.thresholds.minRemainingToLiveCurrency}).
              {simulation.affordability.thresholds.remainingFloorApplicable
                ? null
                : ` Aucun seuil de reste à vivre n'est documenté pour ${simulation.currency}.`}
            </p>

            <div className="mt-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
              <StatCard
                label="Revenus mensuels (moyenne 3 mois)"
                value={affordabilityValue(
                  simulation.affordability.inputs.income,
                  simulation.currency,
                )}
                hint={`Source : ${AFFORDABILITY_SOURCE_LABELS[simulation.affordability.inputs.income.source]} · mois ${simulation.affordability.window.startKey} → ${simulation.affordability.window.endKey}`}
              />
              <StatCard
                label="Dépenses réelles (moyenne 3 mois)"
                value={affordabilityValue(
                  simulation.affordability.inputs.realExpenses,
                  simulation.currency,
                )}
                hint={`Source : ${AFFORDABILITY_SOURCE_LABELS[simulation.affordability.inputs.realExpenses.source]} · mois ${simulation.affordability.window.startKey} → ${simulation.affordability.window.endKey}`}
              />
              <StatCard
                label="Dette existante (mensualité)"
                value={affordabilityValue(
                  simulation.affordability.inputs.existingDebtService,
                  simulation.currency,
                )}
                hint={`Source : ${AFFORDABILITY_SOURCE_LABELS[simulation.affordability.inputs.existingDebtService.source]}`}
              />
              <StatCard
                label="Nouvelle mensualité (assurance comprise)"
                value={affordabilityValue(
                  simulation.affordability.inputs.newInstalment,
                  simulation.currency,
                )}
                hint={`Source : ${AFFORDABILITY_SOURCE_LABELS[simulation.affordability.inputs.newInstalment.source]}`}
              />
            </div>

            <ul className="mt-4 flex flex-col gap-1 text-xs text-zinc-500 dark:text-zinc-400">
              {simulation.affordability.assumptions.map((item) => (
                <li key={item}>{item}</li>
              ))}
            </ul>

            <div className="mt-3">
              <Notice tone="info">
                Aide à la décision fondée sur vos propres données budgétaires : elle ne
                constitue ni un conseil financier, ni un conseil fiscal, ni un conseil
                juridique.
              </Notice>
            </div>
          </Card>

          <Card
            title="Échéancier"
            description={`${simulation.termMonths} échéances regroupées par année, avec sous-totaux. Le solde final de la dernière ligne est 0,00 ${simulation.currency}.`}
            actions={
              <button
                type="button"
                onClick={exportSchedule}
                disabled={exporting || submittedPayload === null}
                className="rounded-md border border-zinc-300 px-3 py-1.5 text-sm hover:bg-zinc-100 disabled:opacity-60 dark:border-zinc-700 dark:hover:bg-zinc-800"
              >
                {exporting ? "Export..." : "Exporter en CSV"}
              </button>
            }
          >
            {exportError ? (
              <p className="mb-3 text-sm text-rose-700 dark:text-rose-400" role="alert">
                {exportError}
              </p>
            ) : null}
            <TableShell caption={`Échéancier simulé du prêt en ${simulation.currency}`}>
              <thead>
                <tr>
                  <th scope="col" className={thClass}>
                    Période
                  </th>
                  <th scope="col" className={thClass}>
                    Date
                  </th>
                  <th scope="col" className={thClass}>
                    Solde initial
                  </th>
                  <th scope="col" className={thClass}>
                    Intérêts
                  </th>
                  <th scope="col" className={thClass}>
                    Capital
                  </th>
                  <th scope="col" className={thClass}>
                    Assurance
                  </th>
                  <th scope="col" className={thClass}>
                    Échéance
                  </th>
                  <th scope="col" className={thClass}>
                    Solde final
                  </th>
                </tr>
              </thead>
              <tbody>
                {simulation.years.map((group) => (
                  <Fragment key={group.year}>
                    <tr>
                      <th
                        scope="colgroup"
                        colSpan={8}
                        className={`${thClass} bg-zinc-50 dark:bg-zinc-800/60`}
                      >
                        Année {group.year}
                      </th>
                    </tr>
                    {group.periods.map((period) => (
                      <tr key={period.index}>
                        <th
                          scope="row"
                          className={`${tdClass} sticky left-0 bg-white text-left font-medium dark:bg-zinc-900`}
                        >
                          n°{period.index + 1}
                          {period.interestOnly ? (
                            <span className="block text-xs font-normal text-zinc-500 dark:text-zinc-400">
                              Différé
                            </span>
                          ) : null}
                        </th>
                        <td className={tdClass}>{dateLabel(period.dueDate)}</td>
                        <td className={`${tdClass} tabular-nums`}>
                          {money(period.openingBalance, simulation.currency)}
                        </td>
                        <td className={`${tdClass} tabular-nums`}>
                          {money(period.interest, simulation.currency)}
                        </td>
                        <td className={`${tdClass} tabular-nums`}>
                          {money(period.principal, simulation.currency)}
                        </td>
                        <td className={`${tdClass} tabular-nums`}>
                          {money(period.insurance, simulation.currency)}
                        </td>
                        <td className={`${tdClass} tabular-nums`}>
                          {money(period.totalPayment, simulation.currency)}
                        </td>
                        <td className={`${tdClass} tabular-nums`}>
                          {money(period.closingBalance, simulation.currency)}
                        </td>
                      </tr>
                    ))}
                    <tr className="font-medium">
                      <th
                        scope="row"
                        className={`${tdClass} sticky left-0 bg-white text-left dark:bg-zinc-900`}
                      >
                        Sous-total {group.year}
                      </th>
                      <td className={tdClass} />
                      <td className={tdClass} />
                      <td className={`${tdClass} tabular-nums`}>
                        {money(group.subtotals.interest, simulation.currency)}
                      </td>
                      <td className={`${tdClass} tabular-nums`}>
                        {money(group.subtotals.principal, simulation.currency)}
                      </td>
                      <td className={`${tdClass} tabular-nums`}>
                        {money(group.subtotals.insurance, simulation.currency)}
                      </td>
                      <td className={`${tdClass} tabular-nums`}>
                        {money(group.subtotals.totalPayment, simulation.currency)}
                      </td>
                      <td className={tdClass} />
                    </tr>
                  </Fragment>
                ))}
              </tbody>
            </TableShell>
          </Card>

          <Card
            title="Créer ce prêt"
            description="La simulation n'enregistre rien. Le formulaire de création reprend les valeurs simulées ; le prêt n'est créé qu'après l'envoi explicite de ce formulaire."
          >
            {showCreate ? (
              <LoanForm
                key={simulationKey}
                properties={properties}
                loan={simulation.loanForm}
                defaultCurrency={defaultCurrency}
              />
            ) : (
              <button
                type="button"
                onClick={() => setShowCreate(true)}
                className={submitClass}
              >
                Créer ce prêt
              </button>
            )}
          </Card>
        </>
      ) : null}
    </>
  );
}
