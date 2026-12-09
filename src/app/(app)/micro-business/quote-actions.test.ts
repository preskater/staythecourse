import { beforeEach, describe, expect, it, vi } from "vitest";

const requireBusinessManagerMock = vi.fn();
const revalidatePathMock = vi.fn();
const auditMock = vi.fn();
const getSellerSettingMock = vi.fn();
const createQuoteMock = vi.fn();
const updateQuoteMock = vi.fn();
const deleteQuoteMock = vi.fn();
const duplicateQuoteMock = vi.fn();
const updateSellerSettingMock = vi.fn();
const findPaymentAccountMock = vi.fn();
const createPaymentAccountMock = vi.fn();
const updatePaymentAccountMock = vi.fn();
const deletePaymentAccountMock = vi.fn();

vi.mock("./manager-guard", () => ({
  requireBusinessManager: () => requireBusinessManagerMock(),
}));
vi.mock("next/cache", () => ({
  revalidatePath: (...args: unknown[]) => revalidatePathMock(...args),
}));
vi.mock("@/modules/audit/repository", () => ({
  recordAuditEventSafely: (...args: unknown[]) => auditMock(...args),
}));
vi.mock("@/modules/micro-business/repository", () => ({
  getSellerSetting: (...args: unknown[]) => getSellerSettingMock(...args),
  createQuote: (...args: unknown[]) => createQuoteMock(...args),
  updateQuote: (...args: unknown[]) => updateQuoteMock(...args),
  deleteQuote: (...args: unknown[]) => deleteQuoteMock(...args),
  duplicateQuote: (...args: unknown[]) => duplicateQuoteMock(...args),
  updateSellerSetting: (...args: unknown[]) => updateSellerSettingMock(...args),
  findPaymentAccount: (...args: unknown[]) => findPaymentAccountMock(...args),
  createPaymentAccount: (...args: unknown[]) => createPaymentAccountMock(...args),
  updatePaymentAccount: (...args: unknown[]) => updatePaymentAccountMock(...args),
  deletePaymentAccount: (...args: unknown[]) => deletePaymentAccountMock(...args),
}));

const {
  autosaveQuoteAction,
  deletePaymentAccountAction,
  deleteQuoteAction,
  duplicateQuoteAction,
  savePaymentAccountAction,
  saveQuoteAction,
  saveSellerSettingsAction,
} = await import("./quote-actions");

const user = {
  id: "user-1",
  email: "owner@example.test",
  name: null,
  sessionId: "session-1",
  workspace: {
    id: "ws-1",
    name: "Personnel",
    kind: "PERSONAL",
    role: "OWNER",
    modules: ["micro-business"],
  },
};

const numbering = {
  numberPrefix: "D",
  numberPattern: "{PREFIX}-{YYYY}-{SEQ:4}",
  counter: 920,
  counterYear: 2026,
  resetYearly: true,
};

const quoteValues = {
  number: "",
  clientId: "client-1",
  issueDate: "2026-09-15",
  expiryDate: "2026-10-15",
  saleType: "SERVICE_PROVISION",
  status: "BROUILLON",
  specialMention: "",
  latePenalties: "",
  recoveryFee: "40,00",
  discountText: "",
  paymentMethod: "BANK_TRANSFER",
  paymentAccountId: "",
  lines: [
    {
      name: "Prestation",
      description: "Un\nDeux",
      quantity: "1",
      unit: "UNIT",
      customUnit: "",
      unitPriceHT: "1 500,00",
      vatRate: "0",
      discountKind: "NONE",
      discountValue: "0",
    },
  ],
};

const settingsValues = {
  name: "Société Fictive",
  legalForm: "",
  shareCapital: "",
  siren: "",
  vatNumber: "",
  email: "",
  phone: "",
  addressLine1: "",
  addressLine2: "",
  postalCode: "",
  city: "",
  country: "France",
  logoDataUrl: "",
  bankName: "",
  iban: "",
  bic: "",
  defaultSpecialMention: "",
  defaultLatePenalties: "",
  defaultPaymentMethod: "BANK_TRANSFER",
  defaultPaymentAccountId: "",
  defaultRecoveryFee: "40,00",
  defaultDiscountText: "",
  numberPrefix: "D",
  numberPattern: "{PREFIX}-{YYYY}-{SEQ:4}",
  counter: "920",
  resetYearly: true,
};

beforeEach(() => {
  vi.clearAllMocks();
  requireBusinessManagerMock.mockResolvedValue({ user });
  getSellerSettingMock.mockResolvedValue(numbering);
  createQuoteMock.mockResolvedValue({ status: "ok", id: "quote-1", number: "D-2026-0921" });
  updateQuoteMock.mockResolvedValue({ status: "ok", number: "D-2026-0921" });
  deleteQuoteMock.mockResolvedValue(true);
  duplicateQuoteMock.mockResolvedValue({ status: "ok", id: "quote-2", number: "D-2026-0922" });
  updateSellerSettingMock.mockResolvedValue({});
  findPaymentAccountMock.mockResolvedValue({ id: "account-1", label: "Compte principal" });
  createPaymentAccountMock.mockResolvedValue({ id: "account-1" });
  updatePaymentAccountMock.mockResolvedValue(true);
  deletePaymentAccountMock.mockResolvedValue(true);
});

describe("creating a quote", () => {
  it("allocates the number server-side, in the session's workspace", async () => {
    const result = await saveQuoteAction(quoteValues);

    expect(result.status).toBe("ok");
    expect(createQuoteMock).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceId: "ws-1",
        clientId: "client-1",
        number: null,
        counterAdvance: null,
      }),
    );
    expect(auditMock).toHaveBeenCalledWith(
      expect.objectContaining({ action: "quote.create", entityId: "quote-1" }),
    );
    expect(result.status === "ok" && result.data?.id).toBe("quote-1");
  });

  it("offers the counter move for a custom number, and accepts the refusal", async () => {
    const custom = { ...quoteValues, number: "D-2026-0999", bumpCounter: true };
    await saveQuoteAction(custom);
    expect(createQuoteMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ number: "D-2026-0999", counterAdvance: 999 }),
    );

    const refused = { ...quoteValues, number: "D-2026-0999", bumpCounter: false };
    await saveQuoteAction(refused);
    expect(createQuoteMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ number: "D-2026-0999", counterAdvance: null }),
    );
  });

  it("reports a duplicate number on the field", async () => {
    createQuoteMock.mockRejectedValueOnce(Object.assign(new Error("unique"), { code: "P2002" }));

    const result = await saveQuoteAction(quoteValues);

    expect(result.status).toBe("invalid");
    expect(result.status === "invalid" && result.fieldErrors.number).toEqual([
      "Ce numéro de devis existe déjà dans l'espace.",
    ]);
  });

  it("refuses a writer without the business-manager role", async () => {
    requireBusinessManagerMock.mockResolvedValueOnce({
      refusal: { status: "error", message: "Seuls le propriétaire..." },
    });

    const result = await saveQuoteAction(quoteValues);

    expect(result.status).toBe("error");
    expect(createQuoteMock).not.toHaveBeenCalled();
  });
});

describe("updating and autosaving", () => {
  it("updates the quote and audits a manual save", async () => {
    const result = await saveQuoteAction({ id: "quote-1", ...quoteValues, number: "D-2026-0921" });

    expect(result.status).toBe("ok");
    expect(updateQuoteMock).toHaveBeenCalledWith(
      expect.objectContaining({ id: "quote-1", workspaceId: "ws-1" }),
    );
    expect(auditMock).toHaveBeenCalledWith(expect.objectContaining({ action: "quote.update" }));
  });

  it("autosaves without an audit entry and refuses a missing identifier", async () => {
    const missing = await autosaveQuoteAction(quoteValues);
    expect(missing.status).toBe("error");
    expect(updateQuoteMock).not.toHaveBeenCalled();

    const result = await autosaveQuoteAction({
      id: "quote-1",
      ...quoteValues,
      number: "D-2026-0921",
    });
    expect(result.status).toBe("ok");
    expect(updateQuoteMock).toHaveBeenCalledWith(expect.objectContaining({ id: "quote-1" }));
    expect(auditMock).not.toHaveBeenCalled();
  });
});

describe("deleting and duplicating", () => {
  it("deletes one quote and reports an unknown one", async () => {
    expect((await deleteQuoteAction({ id: "quote-1" })).status).toBe("ok");
    expect(auditMock).toHaveBeenCalledWith(expect.objectContaining({ action: "quote.delete" }));

    deleteQuoteMock.mockResolvedValueOnce(false);
    const missing = await deleteQuoteAction({ id: "quote-1" });
    expect(missing.status).toBe("invalid");
  });

  it("duplicates into a new draft and returns its identifier", async () => {
    const result = await duplicateQuoteAction({ id: "quote-1" });

    expect(result.status).toBe("ok");
    expect(result.status === "ok" && result.data?.id).toBe("quote-2");
    expect(duplicateQuoteMock).toHaveBeenCalledWith(
      expect.objectContaining({ workspaceId: "ws-1", id: "quote-1" }),
    );
    expect(auditMock).toHaveBeenCalledWith(expect.objectContaining({ action: "quote.duplicate" }));
  });
});

describe("the seller settings", () => {
  it("writes them with the current counter year", async () => {
    const result = await saveSellerSettingsAction(settingsValues);

    expect(result.status).toBe("ok");
    expect(updateSellerSettingMock).toHaveBeenCalledWith(
      "ws-1",
      expect.objectContaining({
        name: "Société Fictive",
        counter: 920,
        counterYear: 2026,
        resetYearly: true,
      }),
    );
    expect(auditMock).toHaveBeenCalledWith(
      expect.objectContaining({ action: "quote.settings_write" }),
    );
  });

  it("refuses an invalid numbering pattern before writing", async () => {
    const result = await saveSellerSettingsAction({
      ...settingsValues,
      numberPattern: "{PREFIX}-{YYYY}",
    });

    expect(result.status).toBe("invalid");
    expect(updateSellerSettingMock).not.toHaveBeenCalled();
  });

  it("refuses a default account outside the workspace", async () => {
    findPaymentAccountMock.mockResolvedValueOnce(null);

    const result = await saveSellerSettingsAction({
      ...settingsValues,
      defaultPaymentAccountId: "account-x",
    });

    expect(result.status).toBe("invalid");
    expect(updateSellerSettingMock).not.toHaveBeenCalled();
  });
});

describe("payment accounts", () => {
  const account = {
    label: "Compte secondaire",
    bankName: "Banque fictive",
    iban: "FR0000000000000000000000000",
    bic: "DEMOFR22",
  };

  it("creates one in the session's workspace and audits it", async () => {
    const result = await savePaymentAccountAction(account);

    expect(result.status).toBe("ok");
    expect(createPaymentAccountMock).toHaveBeenCalledWith({
      workspaceId: "ws-1",
      ...account,
    });
    expect(auditMock).toHaveBeenCalledWith(
      expect.objectContaining({ action: "quote.settings_write" }),
    );
  });

  it("updates through the identifier and refuses a duplicate label", async () => {
    await savePaymentAccountAction({ id: "account-1", ...account });
    expect(updatePaymentAccountMock).toHaveBeenCalledWith(
      "ws-1",
      "account-1",
      expect.objectContaining({ label: account.label }),
    );

    createPaymentAccountMock.mockRejectedValueOnce(
      Object.assign(new Error("unique"), { code: "P2002" }),
    );
    const duplicate = await savePaymentAccountAction(account);
    expect(duplicate.status).toBe("invalid");
    expect(duplicate.status === "invalid" && duplicate.fieldErrors.label).toEqual([
      "Un autre compte porte déjà ce nom.",
    ]);
  });

  it("deletes one and reports an unknown account", async () => {
    expect((await deletePaymentAccountAction({ id: "account-1" })).status).toBe("ok");

    deletePaymentAccountMock.mockResolvedValueOnce(false);
    expect((await deletePaymentAccountAction({ id: "account-1" })).status).toBe(
      "invalid",
    );
  });
});
