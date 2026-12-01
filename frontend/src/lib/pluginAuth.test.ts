import { describe, it, expect, vi, beforeEach } from "vitest";
import { renderHook, act } from "@testing-library/react";
import {
  buildAuthMessage,
  assertionUri,
  usePluginAuth,
  clearAuthCache,
  setAuthHeaderProvider,
} from "./pluginAuth";

const mockAddress: { current?: string } = { current: undefined };
const mockSignMessageAsync = vi.fn();

vi.mock("wagmi", () => ({
  useAccount: () => ({ address: mockAddress.current }),
  useSignMessage: () => ({ mutateAsync: mockSignMessageAsync }),
}));

const USER = "0x19e7e376e7c213b7e7e7e46cc70a5dd086daff2a";
const URI = "https://vault.trestle.website";

beforeEach(() => {
  mockAddress.current = USER;
  mockSignMessageAsync.mockReset();
  mockSignMessageAsync.mockResolvedValue("0x" + "ab".repeat(65));
  clearAuthCache();
  setAuthHeaderProvider(null);
});

describe("buildAuthMessage", () => {
  it("binds the assertion to the API origin, the address and the timestamp", () => {
    const message = buildAuthMessage({
      uri: URI,
      address: USER,
      timestamp: "2026-11-29T12:00:00.000Z",
    });

    expect(message).toContain(`URI: ${URI}`);
    expect(message).toContain(`Address: ${USER}`);
    expect(message).toContain("Timestamp: 2026-11-29T12:00:00.000Z");
    // The version tag keeps old assertions from replaying.
    expect(message).toContain("Nonce: trestle-setforget-v1");
  });
});

describe("assertionUri", () => {
  it("reduces a base URL to its origin", () => {
    expect(assertionUri("https://vault.trestle.website/api/")).toBe(URI);
    expect(assertionUri("http://127.0.0.1:8787")).toBe("http://127.0.0.1:8787");
  });
});

describe("usePluginAuth", () => {
  it("signs the assertion and returns the four auth headers", async () => {
    const { result } = renderHook(() => usePluginAuth());

    let headers: any;
    await act(async () => {
      headers = await result.current.getAuthHeaders(URI);
    });

    expect(headers["X-Trestle-Address"]).toBe(USER);
    expect(headers["X-Trestle-Signature"]).toBe("0x" + "ab".repeat(65));
    expect(headers["X-Trestle-Uri"]).toBe(URI);
    expect(Date.parse(headers["X-Trestle-Timestamp"])).not.toBeNaN();

    // The signed message uses the lower-cased address and the same URI.
    const signedMessage = mockSignMessageAsync.mock.calls[0][0].message;
    expect(signedMessage).toContain(`Address: ${USER}`);
    expect(signedMessage).toContain(`URI: ${URI}`);
    expect(signedMessage).toContain(
      `Timestamp: ${headers["X-Trestle-Timestamp"]}`,
    );
  });

  it("reuses the cached assertion instead of prompting again", async () => {
    const { result } = renderHook(() => usePluginAuth());

    await act(async () => {
      await result.current.getAuthHeaders(URI);
      await result.current.getAuthHeaders(URI);
    });

    expect(mockSignMessageAsync).toHaveBeenCalledTimes(1);
  });

  it("signs separately for a different API origin", async () => {
    const { result } = renderHook(() => usePluginAuth());

    await act(async () => {
      await result.current.getAuthHeaders(URI);
      await result.current.getAuthHeaders("https://tma.trestle.website");
    });

    expect(mockSignMessageAsync).toHaveBeenCalledTimes(2);
  });

  it("returns no headers when the wallet is not connected", async () => {
    mockAddress.current = undefined;
    const { result } = renderHook(() => usePluginAuth());

    let headers: any = "unset";
    await act(async () => {
      headers = await result.current.getAuthHeaders(URI);
    });

    expect(headers).toBeNull();
    expect(mockSignMessageAsync).not.toHaveBeenCalled();
  });

  it("does not prompt again right after the user rejects the signature", async () => {
    mockSignMessageAsync.mockRejectedValue(new Error("User rejected the request"));
    const { result } = renderHook(() => usePluginAuth());

    await act(async () => {
      await expect(result.current.getAuthHeaders(URI)).rejects.toThrow(
        "User rejected the request",
      );
    });

    mockSignMessageAsync.mockClear();

    let headers: any = "unset";
    await act(async () => {
      headers = await result.current.getAuthHeaders(URI);
    });

    expect(headers).toBeNull();
    expect(mockSignMessageAsync).not.toHaveBeenCalled();
  });

  it("registers a provider that the API clients can use", async () => {
    renderHook(() => usePluginAuth());

    let headers: any;
    await act(async () => {
      headers = await (await import("./pluginAuth")).resolveAuthHeaders(URI);
    });

    expect(headers["X-Trestle-Address"]).toBe(USER);
  });
});
