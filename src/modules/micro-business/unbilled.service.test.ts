import Decimal from "decimal.js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { parseDateOnly } from "@/lib/dates";

const readUnbilledInputsMock = vi.fn();
const readLinkInvoicesMock = vi.fn();

vi.mock("./unbilled.repository", () => ({
  readUnbilledInputs: (...args: unknown[]) => readUnbilledInputsMock(...args),
  readLinkInvoices: (...args: unknown[]) => readLinkInvoicesMock(...args),
}));

const { getUnbilledWork } = await import("./unbilled.service");

const AS_OF = parseDateOnly("2026-06-30");
const as = { workspace: { id: "ws-1", role: "OWNER", modules: ["micro-business"] } } as never;

const linkInvoices = [
  {
    id: "inv-old",
    projectId: "P1",
    kind: "INVOICE",
    issuedOn: parseDateOnly("2026-04-05"),
    amount: new Decimal("100.00"),
    currency: "EUR",
  },
  {
    id: "inv-new",
    projectId: "P1",
    kind: "INVOICE",
    issuedOn: parseDateOnly("2026-05-10"),
    amount: new Decimal("200.00"),
    currency: "EUR",
  },
];

beforeEach(() => {
  vi.clearAllMocks();
  readLinkInvoicesMock.mockReset().mockResolvedValue(linkInvoices);
  readUnbilledInputsMock.mockResolvedValue({
    truncated: false,
    inputs: {
      projects: [{ id: "P1", name: "Refonte", billingModel: "FIXED_PRICE", archived: false }],
      mappings: [
        {
          id: "m1",
          projectId: "P1",
          repository: "acme/app",
          selector: "REPOSITORY",
          value: "",
        },
      ],
      pullRequests: [
        {
          id: "pr-1",
          repository: "acme/app",
          number: 12,
          title: "Fix",
          url: "https://example.test/acme/app/pull/12",
          mergedOn: parseDateOnly("2026-06-10"),
          branch: "main",
          paths: [],
        },
      ],
      invoices: [
        {
          id: "inv-old",
          projectId: "P1",
          kind: "INVOICE",
          issuedOn: parseDateOnly("2026-04-05"),
          amount: new Decimal("100.00"),
          currency: "EUR",
        },
        {
          id: "inv-new",
          projectId: "P1",
          kind: "INVOICE",
          issuedOn: parseDateOnly("2026-05-10"),
          amount: new Decimal("200.00"),
          currency: "EUR",
        },
        {
          id: "cn-1",
          projectId: "P1",
          kind: "CREDIT_NOTE",
          issuedOn: parseDateOnly("2026-06-01"),
          amount: new Decimal("50.00"),
          currency: "EUR",
        },
      ],
      decisions: [
        {
          id: "d-old",
          projectId: "P1",
          periodMonth: "2026-06",
          action: "DISMISS",
          invoiceId: null,
          reason: "Premier",
          createdBy: "user-1",
          createdAt: new Date("2026-06-20T10:00:00.000Z"),
        },
        {
          id: "d-new",
          projectId: "P1",
          periodMonth: "2026-06",
          action: "LINK_INVOICE",
          invoiceId: "inv-new",
          reason: null,
          createdBy: "user-1",
          createdAt: new Date("2026-06-21T10:00:00.000Z"),
        },
      ],
    },
  });
});

describe("getUnbilledWork", () => {
  it("composes findings, decision history and manual invoice options, workspace-scoped", async () => {
    const view = await getUnbilledWork(as, { asOf: AS_OF });

    expect(readUnbilledInputsMock).toHaveBeenCalledWith("ws-1", {
      asOf: AS_OF,
      timeZone: expect.any(String),
    });
    expect(view.window).toEqual({ fromMonth: "2025-07", toMonth: "2026-06" });
    // June has no invoice issued in June: the merged PR is an open finding.
    expect(view.findings).toHaveLength(1);
    expect(view.findings[0]).toMatchObject({
      projectId: "P1",
      projectName: "Refonte",
      monthKey: "2026-06",
      decision: { id: "d-new" },
    });
  });

  it("orders the history newest first with project name and linked invoice", async () => {
    const view = await getUnbilledWork(as, { asOf: AS_OF });

    expect(view.decisions.map((row) => row.id)).toEqual(["d-new", "d-old"]);
    expect(view.decisions[0].projectName).toBe("Refonte");
    expect(view.decisions[0].invoice?.id).toBe("inv-new");
    expect(view.decisions[0].invoice?.amount.toFixed(2)).toBe("200.00");
    expect(view.decisions[1].invoice).toBeNull();
  });

  it("offers only manual invoices per project, newest issue first", async () => {
    const view = await getUnbilledWork(as, { asOf: AS_OF });

    expect(readLinkInvoicesMock).toHaveBeenCalledWith("ws-1", {
      projectIds: ["P1"],
      invoiceIds: ["inv-new"],
    });
    expect(view.projectInvoices).toEqual([
      {
        projectId: "P1",
        invoices: [
          expect.objectContaining({ id: "inv-new" }),
          expect.objectContaining({ id: "inv-old" }),
        ],
      },
    ]);
  });

  it("propagates the truncated read flag", async () => {
    readUnbilledInputsMock.mockResolvedValue({
      ...(await readUnbilledInputsMock()),
      truncated: true,
    });
    const view = await getUnbilledWork(as, { asOf: AS_OF });
    expect(view.truncated).toBe(true);
  });
});
