import type { Currency } from "@/lib/money";

/** A transaction reduced to what the selector needs: never send a Decimal to the browser. */
export type TransactionOption = {
  id: string;
  label: string;
  date: string;
  /** Already formatted, currency symbol included: display only. */
  amountText: string;
};

/** String-only initial values for the edit form: a client never receives a Decimal. */
export type PropertyFormValues = {
  id: string;
  name: string;
  address: string;
  occupancy: string;
  currency: string;
  purchaseDate: string;
  purchasePrice: string;
  estimatedValue: string;
  estimatedValueAsOf: string;
  targetGainRate: string;
  notes: string;
};

export type SaleFormValues = {
  saleDate: string;
  salePrice: string;
  saleCosts: string;
};

export type RemovableProperty = {
  id: string;
  name: string;
  currency: Currency;
  saleDate: string | null;
  sale: SaleFormValues | null;
  netInvested: string | null;
  outstandingDebt: string | null;
  unknownLoanBalances: number;
  foreignCurrencyLoans: number;
};

export type PropertyEventPropertyOption = {
  id: string;
  name: string;
  /** Reference currency of the property, used as the amount's default. */
  currency: string;
};

export type PropertyEventFilterValues = {
  propertyId: string;
  status: string;
};

/** String-only initial values for the edit form: a client never receives a Decimal. */
export type LoanFormValues = {
  id: string;
  propertyId: string;
  label: string;
  currency: string;
  initialPrincipal: string;
  outstandingBalance: string;
  balanceAsOf: string;
  interestRate: string;
  termMonths: string;
  paymentAmount: string;
  insuranceAmount: string;
  startDate: string;
  endDate: string;
  notes: string;
};
