import { beforeEach, describe, expect, it, vi } from "vitest";

const requireApiUserMock = vi.fn();
const handleBankReturnMock = vi.fn();

vi.mock("@/lib/auth/guard", () => ({
  requireApiUser: () => requireApiUserMock(),
}));

vi.mock("@/modules/bank/connection-service", () => ({
  handleBankReturn: (...args: unknown[]) => handleBankReturnMock(...args),
}));

const { GET } = await import("./route");

const STATE = "A".repeat(43);

const user = {
  id: "user-1",
  email: "owner@example.test",
  name: null,
  sessionId: "session-1",
  workspace: {
    id: "ws-1",
    name: "Espace",
    kind: "PERSONAL",
    role: "OWNER",
    modules: ["budget"],
  },
};

function request(state?: string): Request {
  const url = new URL("https://app.test/api/bank/return");
  if (state !== undefined) {
    url.searchParams.set("state", state);
  }
  return new Request(url);
}

beforeEach(() => {
  requireApiUserMock.mockReset().mockResolvedValue(user);
  handleBankReturnMock.mockReset().mockResolvedValue({
    status: "CONNECTED",
    connectionId: "conn-1",
  });
});

describe("GET /api/bank/return", () => {
  it("sends an anonymous visitor to the sign-in page", async () => {
    requireApiUserMock.mockResolvedValue(null);

    const response = await GET(request(STATE));

    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("https://app.test/login");
    expect(handleBankReturnMock).not.toHaveBeenCalled();
  });

  it("consumes the state for the session and redirects to a fixed path", async () => {
    const response = await GET(request(STATE));

    expect(handleBankReturnMock).toHaveBeenCalledWith({
      stateId: STATE,
      workspaceId: "ws-1",
      userId: "user-1",
      sessionId: "session-1",
    });
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe(
      "https://app.test/budget/bank?bank=connected",
    );
  });

  it("refuses a missing, forged or replayed state", async () => {
    const invalid = await GET(request("bad"));
    expect(invalid.headers.get("location")).toBe(
      "https://app.test/budget/bank?bank=invalid",
    );

    handleBankReturnMock.mockResolvedValue(null);
    const replayed = await GET(request(STATE));
    expect(replayed.headers.get("location")).toBe(
      "https://app.test/budget/bank?bank=invalid",
    );
  });

  it("ignores a returnTo parameter", async () => {
    const url = new URL("https://app.test/api/bank/return");
    url.searchParams.set("state", STATE);
    url.searchParams.set("returnTo", "https://evil.example");

    const response = await GET(new Request(url));

    expect(response.headers.get("location")).toBe(
      "https://app.test/budget/bank?bank=connected",
    );
  });

  it("does not expose a resolver failure", async () => {
    handleBankReturnMock.mockRejectedValue(new Error("finAPI down"));

    const response = await GET(request(STATE));

    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe(
      "https://app.test/budget/bank?bank=invalid",
    );
  });
});
