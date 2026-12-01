import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { pluginApi, PluginApiError } from "./plugin";
import { PLUGIN_API_BASE, REWARD_API } from "../config/contracts";
import { setAuthHeaderProvider, clearAuthCache } from "./pluginAuth";

beforeEach(() => {
  vi.restoreAllMocks();
  clearAuthCache();
  setAuthHeaderProvider(null);
});

afterEach(() => {
  setAuthHeaderProvider(null);
});

describe("plugin API", () => {
  it("targets the vault worker, not the reward API", () => {
    // The plugin routes live on the trestle-vault worker. Reward-hub calls
    // (tasks/verify/bounty) must keep going to the reward API.
    expect(PLUGIN_API_BASE).not.toBe(REWARD_API);
  });

  it("calls the vault worker with the given path", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ ok: true }),
    } as Response);

    const result = await pluginApi("/api/plugins/set-forget/subaccounts");
    expect(result).toEqual({ ok: true });
    expect(fetch).toHaveBeenCalledWith(
      `${PLUGIN_API_BASE}/api/plugins/set-forget/subaccounts`,
      expect.objectContaining({ headers: { "Content-Type": "application/json" } }),
    );
  });

  it("forwards method and body", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ subscriptionId: 1 }),
    } as Response);

    await pluginApi("/api/plugins/set-forget/reactive/subscription", {
      method: "POST",
      body: JSON.stringify({ subAccountAddress: "0xabc" }),
    });

    expect(fetch).toHaveBeenCalledWith(
      `${PLUGIN_API_BASE}/api/plugins/set-forget/reactive/subscription`,
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ subAccountAddress: "0xabc" }),
      }),
    );
  });

  it("attaches the wallet assertion headers", async () => {
    setAuthHeaderProvider(async (uri) => ({
      "X-Trestle-Address": "0x19e7e376e7c213b7e7e7e46cc70a5dd086daff2a",
      "X-Trestle-Signature": "0x" + "ab".repeat(65),
      "X-Trestle-Timestamp": "2026-11-29T12:00:00.000Z",
      "X-Trestle-Uri": uri,
    }));

    vi.spyOn(globalThis, "fetch").mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ ok: true }),
    } as Response);

    await pluginApi("/api/plugins/set-forget/subaccounts");

    const [, init] = (fetch as any).mock.calls[0];
    expect(init.headers["X-Trestle-Address"]).toBe(
      "0x19e7e376e7c213b7e7e7e46cc70a5dd086daff2a",
    );
    expect(init.headers["X-Trestle-Signature"]).toBe("0x" + "ab".repeat(65));
    expect(init.headers["X-Trestle-Timestamp"]).toBe("2026-11-29T12:00:00.000Z");
    expect(init.headers["X-Trestle-Uri"]).toBe(PLUGIN_API_BASE);
    expect(init.headers["Content-Type"]).toBe("application/json");
  });

  it("throws the server error message", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue({
      ok: false,
      status: 400,
      statusText: "Bad Request",
      json: () => Promise.resolve({ error: "address and mainVault are required" }),
    } as Response);

    await expect(pluginApi("/api/plugins/set-forget/subaccounts")).rejects.toThrow(
      "address and mainVault are required",
    );
  });

  it("explains that the wallet has to be connected when it is not", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue({
      ok: false,
      status: 401,
      statusText: "Unauthorized",
      json: () => Promise.resolve({ error: "Unauthorized" }),
    } as Response);

    await expect(pluginApi("/api/plugins/set-forget/subaccounts")).rejects.toThrow(
      "Connect your wallet to use the Set & Forget plugin.",
    );
  });

  it("keeps the server message when the wallet is connected", async () => {
    setAuthHeaderProvider(async (uri) => ({
      "X-Trestle-Address": "0x19e7e376e7c213b7e7e7e46cc70a5dd086daff2a",
      "X-Trestle-Signature": "0x" + "ab".repeat(65),
      "X-Trestle-Timestamp": "2026-11-29T12:00:00.000Z",
      "X-Trestle-Uri": uri,
    }));

    vi.spyOn(globalThis, "fetch").mockResolvedValue({
      ok: false,
      status: 401,
      statusText: "Unauthorized",
      json: () => Promise.resolve({ error: "Unauthorized" }),
    } as Response);

    await expect(pluginApi("/api/plugins/set-forget/subaccounts")).rejects.toThrow(
      "Unauthorized",
    );
  });

  it("exposes the status code on the error", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue({
      ok: false,
      status: 409,
      statusText: "Conflict",
      json: () => Promise.resolve({ error: "Sub-account already exists" }),
    } as Response);

    await expect(pluginApi("/api/plugins/set-forget/subaccounts")).rejects.toBeInstanceOf(
      PluginApiError,
    );
    await expect(pluginApi("/api/plugins/set-forget/subaccounts")).rejects.toMatchObject({
      status: 409,
    });
  });
});
