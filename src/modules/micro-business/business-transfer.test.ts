import Decimal from "decimal.js";
import { describe, expect, it } from "vitest";
import { parseDateOnly } from "@/lib/dates";
import type { ClientSummary } from "./domain";
import {
  buildBusinessTransfer,
  parseBusinessTransfer,
} from "./business-transfer";
import { demoBusinessTransfer } from "./demo";
import type { QuoteRecord } from "./quotes";
import type { SellerSettingRecord } from "./seller-settings";

function sellerRecord(): SellerSettingRecord {
  return {
    workspaceId: "ws-1",
    name: "Société Fictive",
    legalForm: null,
    shareCapital: null,
    siren: null,
    vatNumber: null,
    email: null,
    phone: null,
    addressLine1: null,
    addressLine2: null,
    postalCode: null,
    city: null,
    country: "France",
    logoDataUrl: null,
    bankName: null,
    iban: null,
    bic: null,
    defaultPaymentMethod: "BANK_TRANSFER",
    defaultPaymentAccountId: null,
    defaultSpecialMention: null,
    defaultLatePenalties: null,
    defaultRecoveryFee: new Decimal("40.00"),
    defaultDiscountText: null,
    numberPrefix: "D",
    numberPattern: "{PREFIX}-{YYYY}-{SEQ:4}",
    counter: 0,
    counterYear: 2026,
    resetYearly: true,
    createdAt: new Date("2026-01-01T00:00:00.000Z"),
    updatedAt: new Date("2026-01-01T00:00:00.000Z"),
  };
}

describe("quote JSON transfer", () => {
  it("accepts the fictitious demo and keeps its 24 bullets", () => {
    const parsed = parseBusinessTransfer(demoBusinessTransfer());

    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.data.version).toBe(1);
    expect(parsed.data.quotes).toHaveLength(1);
    expect(parsed.data.quotes[0].lines[0].description).toHaveLength(24);
    expect(parsed.data.quotes[0].currency).toBe("EUR");
    expect(parsed.data.paymentAccounts).toHaveLength(1);
    expect(parsed.data.paymentAccounts[0].label).toBe("Compte principal");
    expect(parsed.data.seller.defaults.defaultPaymentMethod).toBe("BANK_TRANSFER");
    expect(parsed.data.seller.defaults.defaultPaymentAccountLabel).toBe(
      "Compte principal",
    );
    expect(parsed.data.quotes[0].paymentMethod).toBe("BANK_TRANSFER");
    expect(parsed.data.quotes[0].paymentAccount?.label).toBe("Compte principal");
  });

  it("refuses an unknown version and a malformed amount", () => {
    expect(
      parseBusinessTransfer({ ...demoBusinessTransfer(), version: 2 }).ok,
    ).toBe(false);

    const malformed = demoBusinessTransfer();
    malformed.quotes[0].lines[0].unitPriceHT = "12,50";
    expect(parseBusinessTransfer(malformed).ok).toBe(false);
  });

  it("refuses duplicate names, duplicate numbers and a reversed period", () => {
    const duplicateName = demoBusinessTransfer();
    duplicateName.clients.push({ ...duplicateName.clients[0] });
    expect(parseBusinessTransfer(duplicateName).ok).toBe(false);

    const duplicateNumber = demoBusinessTransfer();
    duplicateNumber.quotes.push({ ...duplicateNumber.quotes[0] });
    expect(parseBusinessTransfer(duplicateNumber).ok).toBe(false);

    const reversed = demoBusinessTransfer();
    reversed.quotes[0].expiryDate = "2026-09-14";
    expect(parseBusinessTransfer(reversed).ok).toBe(false);
  });

  it("exports the default payment account by label", () => {
    const transfer = buildBusinessTransfer({
      seller: { ...sellerRecord(), defaultPaymentAccountId: "account-1" },
      clients: [],
      quotes: [],
      paymentAccounts: [
        { id: "account-1", label: "Compte pro", bankName: "Banque", iban: "FR1", bic: "BIC1" },
      ],
    });

    expect(transfer.paymentAccounts[0].label).toBe("Compte pro");
    expect(transfer.seller.defaults.defaultPaymentAccountLabel).toBe("Compte pro");
  });

  it("round-trips a stored quote, its seller and its client", () => {
    const seller: SellerSettingRecord = {
      workspaceId: "ws-1",
      name: "Société Fictive",
      legalForm: "SAS",
      shareCapital: new Decimal("120.00"),
      siren: "000000000",
      vatNumber: "FR00000000000",
      email: "contact@example.test",
      phone: null,
      addressLine1: "1 rue Fictive",
      addressLine2: null,
      postalCode: "75000",
      city: "Paris",
      country: "France",
      logoDataUrl: null,
      bankName: "Banque fictive",
      iban: "FR0000000000000000000000000",
      bic: "DEMOFR22",
      defaultPaymentMethod: "BANK_TRANSFER",
      defaultPaymentAccountId: null,
      defaultSpecialMention: null,
      defaultLatePenalties: null,
      defaultRecoveryFee: new Decimal("40.00"),
      defaultDiscountText: "Pas d'escompte",
      numberPrefix: "D",
      numberPattern: "{PREFIX}-{YYYY}-{SEQ:4}",
      counter: 3,
      counterYear: 2026,
      resetYearly: true,
      createdAt: new Date("2026-01-01T00:00:00.000Z"),
      updatedAt: new Date("2026-01-01T00:00:00.000Z"),
    };
    const client: ClientSummary = {
      id: "client-1",
      name: "Client fictif",
      contactName: null,
      email: null,
      notes: null,
      legalId: "000000000",
      addressLine1: null,
      addressLine2: null,
      postalCode: null,
      city: null,
      country: "France",
      vatNumber: null,
      archived: false,
      projectCount: 0,
      activeProjectCount: 0,
    };
    const quote: QuoteRecord = {
      id: "quote-1",
      clientId: "client-1",
      number: "D-2026-0001",
      issueDate: parseDateOnly("2026-09-15"),
      expiryDate: parseDateOnly("2026-10-15"),
      saleType: "SERVICE_PROVISION",
      status: "BROUILLON",
      currency: "EUR",
      sellerSnapshot: {
        name: seller.name,
        legalForm: seller.legalForm,
        shareCapital: "120.00",
        siren: seller.siren,
        vatNumber: seller.vatNumber,
        email: seller.email,
        phone: null,
        addressLine1: seller.addressLine1,
        addressLine2: null,
        postalCode: seller.postalCode,
        city: seller.city,
        country: seller.country,
        logoDataUrl: null,
        bankName: seller.bankName,
        iban: seller.iban,
        bic: seller.bic,
      },
      clientSnapshot: {
        name: client.name,
        contactName: null,
        legalId: client.legalId,
        addressLine1: null,
        addressLine2: null,
        postalCode: null,
        city: null,
        country: client.country,
        email: null,
        vatNumber: null,
      },
      specialMention: "TVA non applicable, art. L. 223-3 du CIBS",
      latePenalties: null,
      recoveryFee: new Decimal("40.00"),
      discountText: "Pas d'escompte",
      paymentMethod: "BANK_TRANSFER",
      paymentAccountId: null,
      paymentAccount: null,
      lines: [
        {
          name: "Prestation",
          description: ["Un", "Deux"],
          quantity: new Decimal("1.5"),
          unit: "HOUR",
          customUnit: null,
          unitPriceHT: new Decimal("100.00"),
          vatRate: new Decimal("20"),
          discountKind: "PERCENT",
          discountValue: new Decimal("10"),
        },
      ],
    };

    const transfer = buildBusinessTransfer({
      seller,
      clients: [client],
      quotes: [quote],
    });
    const parsed = parseBusinessTransfer(transfer);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.data.quotes[0].number).toBe("D-2026-0001");
    expect(parsed.data.quotes[0].lines[0].quantity).toBe("1.5");
    expect(parsed.data.quotes[0].lines[0].vatRate).toBe("20");
    expect(parsed.data.seller.defaults.counter).toBe(3);
  });
});
