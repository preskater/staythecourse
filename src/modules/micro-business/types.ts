/** The micro-business page's sub-sections, each a link so the URL stays shareable. */
export const MICRO_BUSINESS_TABS = [
  { href: "/micro-business", label: "Clients et projets" },
  { href: "/micro-business/revenue", label: "Revenus" },
  { href: "/micro-business/matching", label: "Rapprochement" },
  { href: "/micro-business/treasury", label: "Trésorerie" },
  { href: "/micro-business/rates", label: "Tarifs" },
  { href: "/micro-business/expenses", label: "Charges" },
  { href: "/micro-business/mapping", label: "Dépôts" },
  { href: "/micro-business/estimates", label: "Devis" },
  { href: "/micro-business/settings", label: "Paramètres" },
] as const;

export type MicroBusinessTab = (typeof MICRO_BUSINESS_TABS)[number]["href"];

/** String-only initial values: a client component never receives a `Date`. */
export type ProjectFormValues = {
  id: string;
  name: string;
  billingReference: string;
  clientId: string;
  billingModel: string;
  status: string;
  currency: string;
  startDate: string;
  endDate: string;
  notes: string;
};

export type ClientOption = {
  id: string;
  name: string;
  archived: boolean;
};

/** String-only initial values: the id is not part of the validated creation payload. */
export type ClientFormValues = {
  id: string;
  name: string;
  contactName: string;
  email: string;
  notes: string;
  legalId: string;
  addressLine1: string;
  addressLine2: string;
  postalCode: string;
  city: string;
  country: string;
  vatNumber: string;
};

export type RateClientOption = {
  id: string;
  name: string;
};

/** A billable project offered to the invoice form; strings only, no `Date`/`Decimal`. */
export type RevenueProjectOption = {
  id: string;
  name: string;
  clientName: string;
  currency: string;
};

/** An invoice offered to the credit-note form, with its current balance. */
export type RevenueInvoiceOption = {
  id: string;
  label: string;
};
