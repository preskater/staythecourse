import Decimal from "decimal.js";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { parseDateOnly } from "@/lib/dates";
import { QuoteDocument } from "./quote-document";
import { buildQuoteDocumentData, VAT_ZERO_MENTION } from "./quotes";

function plain(value: string): string {
  return value.replace(/[  ]/g, " ");
}

const data = buildQuoteDocumentData({
  number: "D-2026-0001",
  issueDate: parseDateOnly("2026-09-15"),
  expiryDate: parseDateOnly("2026-10-15"),
  saleType: "SERVICE_PROVISION",
  status: "BROUILLON",
  seller: {
    name: "Société Démo",
    legalForm: "SAS",
    shareCapital: "120.00",
    siren: "000 000 000",
    vatNumber: "FR00000000000",
    email: "contact@example.test",
    phone: null,
    addressLine1: "1 rue de l'Exemple",
    addressLine2: null,
    postalCode: "75000",
    city: "Paris",
    country: "France",
    logoDataUrl: null,
    bankName: "Banque de démonstration",
    iban: "FR0000000000000000000000000",
    bic: "DEMOFR22",
  },
  client: {
    name: "Client de démonstration",
    contactName: null,
    legalId: "000000000",
    addressLine1: "9 avenue des Tests",
    addressLine2: null,
    postalCode: "75000",
    city: "Paris",
    country: "France",
    email: "client@example.test",
    vatNumber: null,
  },
  specialMention: VAT_ZERO_MENTION,
  latePenalties: "trois fois le taux légal.",
  recoveryFee: new Decimal(40),
  discountText: "Pas d'escompte",
  paymentMethod: "BANK_TRANSFER",
  paymentAccount: {
    label: "Compte principal",
    bankName: "Banque de démonstration",
    iban: "FR0000000000000000000000000",
    bic: "DEMOFR22",
  },
  lines: [
    {
      name: "Développement de site vitrine",
      description: Array.from({ length: 24 }, (_, index) => `Prestation ${index + 1}`),
      quantity: new Decimal(1),
      unit: "UNIT",
      customUnit: null,
      unitPriceHT: new Decimal(1500),
      vatRate: new Decimal(0),
      discountKind: "NONE",
      discountValue: new Decimal(0),
    },
  ],
  currency: "EUR",
});

describe("the quote document", () => {
  const html = plain(renderToStaticMarkup(createElement(QuoteDocument, { data })));

  it("prints both pages with the reference blocks", () => {
    expect(html).toContain("Émetteur ou Émettrice");
    expect(html).toContain("Client ou Cliente");
    expect(html).toContain("Détails TVA");
    expect(html).toContain("Récapitulatif");
    expect(html).toContain("Paiement");
    expect(html).toContain("Mention spéciale");
    expect(html).toContain("Logo par défaut");
    expect(html).toContain("Date et signature précédées de la mention « Bon pour accord »");
    expect(html).toContain("1 / 2");
    expect(html).toContain("2 / 2");
  });

  it("keeps the 24 bullets and the reference totals", () => {
    expect(html.match(/Prestation \d+/g)).toHaveLength(24);
    expect(html).toContain("1 500,00 €");
    expect(html).toContain("0,00 €");
    expect(html).toContain("Aucune");
    expect(html).not.toContain("NaN");
    expect(html).not.toContain("undefined");
  });

  it("builds the seller legal line and the payment block", () => {
    expect(html).toContain("Société Démo | SAS au capital social de 120,00 €");
    expect(html).toContain("N° SIREN 000 000 000");
    expect(html).toContain("FR0000000000000000000000000");
    expect(html).toContain("DEMOFR22");
    expect(html).toContain("Virement bancaire");
  });
});
