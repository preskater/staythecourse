import { beforeEach, describe, expect, it, vi } from "vitest";

const handleBankCallbackMock = vi.fn();

vi.mock("@/modules/bank/connection-service", () => ({
  handleBankCallback: (...args: unknown[]) => handleBankCallbackMock(...args),
}));

const { POST } = await import("./route");

const STATE = "A".repeat(43);

function request(
  body: unknown,
  options: { state?: string; rawBody?: string } = {},
): Request {
  const url = new URL("https://app.test/api/bank/callback");
  if (options.state !== undefined) {
    url.searchParams.set("state", options.state);
  }

  return new Request(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: options.rawBody ?? JSON.stringify(body),
  });
}

const payload = {
  webFormId: "web-form-1",
  status: "COMPLETED",
  bankConnectionId: 1234,
};

beforeEach(() => {
  handleBankCallbackMock.mockReset().mockResolvedValue(null);
});

describe("POST /api/bank/callback", () => {
  it("accepts a valid notification and answers an empty 204", async () => {
    const response = await POST(request(payload, { state: STATE }));

    expect(response.status).toBe(204);
    expect(await response.text()).toBe("");
    expect(handleBankCallbackMock).toHaveBeenCalledWith({
      stateId: STATE,
      payload,
    });
  });

  it("ignores a missing or malformed state", async () => {
    expect((await POST(request(payload))).status).toBe(204);
    expect(
      (await POST(request(payload, { state: "not a state" }))).status,
    ).toBe(204);
    expect(handleBankCallbackMock).not.toHaveBeenCalled();
  });

  it("ignores malformed JSON and an unknown status", async () => {
    expect(
      (await POST(request(null, { state: STATE, rawBody: "not json" }))).status,
    ).toBe(204);
    expect(
      (
        await POST(
          request({ webFormId: "wf", status: "DONE" }, { state: STATE }),
        )
      ).status,
    ).toBe(204);
    expect(handleBankCallbackMock).not.toHaveBeenCalled();
  });

  it("refuses an oversized body without calling the service", async () => {
    const response = await POST(
      request(null, { state: STATE, rawBody: "x".repeat(20_000) }),
    );

    expect(response.status).toBe(204);
    expect(handleBankCallbackMock).not.toHaveBeenCalled();
  });

  it("never exposes a failure: the answer stays an empty 204", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    handleBankCallbackMock.mockRejectedValue(new Error("database down"));

    const response = await POST(request(payload, { state: STATE }));

    expect(response.status).toBe(204);
    expect(await response.text()).toBe("");
    errorSpy.mockRestore();
  });
});
