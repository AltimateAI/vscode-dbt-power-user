import { afterEach, describe, expect, it, jest } from "@jest/globals";
import { getNonce } from "../../webview_provider/webviewNonce";

describe("getNonce", () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("returns 32 hex characters, valid in a CSP nonce source and a script nonce attribute", () => {
    expect(getNonce()).toMatch(/^[0-9a-f]{32}$/);
  });

  it("does not depend on Math.random", () => {
    jest.spyOn(Math, "random").mockReturnValue(0);

    const first = getNonce();
    const second = getNonce();

    expect(Math.random).not.toHaveBeenCalled();
    expect(first).not.toEqual(second);
  });

  it("returns a different value on each call", () => {
    const nonces = new Set(Array.from({ length: 1000 }, () => getNonce()));
    expect(nonces.size).toBe(1000);
  });
});
