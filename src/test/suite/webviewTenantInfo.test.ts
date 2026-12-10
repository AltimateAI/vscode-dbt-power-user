import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import { readdirSync, readFileSync, statSync } from "fs";
import { join, relative } from "path";
import { window } from "vscode";
import { AltimateWebviewProvider } from "../../webview_provider/altimateWebviewProvider";

type AnyMock = jest.Mock<any>;

const TENANT_INFO = "auth/tenant-info";

/**
 * Builds a webview provider without its constructor, with fakes for the
 * collaborators the `fetch` request uses, and records what it sends back.
 */
const harness = (signedIn: boolean, fetchImpl?: () => Promise<unknown>) => {
  const postMessage: AnyMock = jest.fn();
  const fetch: AnyMock = jest.fn(
    fetchImpl ?? (async () => ({ teammatesEnabled: true })),
  );
  const error: AnyMock = jest.fn();
  const provider = Object.create(AltimateWebviewProvider.prototype);
  Object.assign(provider, {
    _panel: { webview: { postMessage } },
    altimateAuthService: { isAuthenticated: () => signedIn },
    altimateRequest: { fetch },
    dbtTerminal: { debug: jest.fn(), error },
  });
  const request = async (endpoint: string) => {
    await provider.handleCommand({
      command: "fetch",
      syncRequestId: "req",
      endpoint,
      fetchArgs: { method: "GET" },
    });
    // handleCommand doesn't await the request; wait for its response.
    for (let i = 0; i < 20 && postMessage.mock.calls.length === 0; i++) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    return (postMessage.mock.calls[0][0] as { args: Record<string, unknown> })
      .args;
  };
  return { request, fetch, error };
};

describe("tenant info requests from a webview", () => {
  beforeEach(() => {
    (window as any).showErrorMessage = jest.fn();
  });

  it("answers with nothing, without an API call or an error, when no API key is set", async () => {
    const h = harness(false);
    const response = await h.request(TENANT_INFO);
    expect(h.fetch).not.toHaveBeenCalled();
    expect(response).toMatchObject({ status: true, body: null });
    expect(h.error).not.toHaveBeenCalled();
    expect(window.showErrorMessage).not.toHaveBeenCalled();
  });

  it("fetches it as before when signed in", async () => {
    const h = harness(true);
    const response = await h.request(TENANT_INFO);
    expect(h.fetch).toHaveBeenCalledWith(TENANT_INFO, { method: "GET" });
    expect(response).toMatchObject({
      status: true,
      body: { teammatesEnabled: true },
    });
  });

  it("still logs a failed fetch when signed in, without a notification", async () => {
    const h = harness(true, async () => {
      throw new Error("Request timed out");
    });
    const response = await h.request(TENANT_INFO);
    expect(response).toMatchObject({ status: false });
    expect(h.error).toHaveBeenCalled();
    expect(window.showErrorMessage).not.toHaveBeenCalled();
  });

  it("leaves other endpoints alone when no API key is set", async () => {
    const h = harness(false, async () => {
      throw new Error("Missing API credentials");
    });
    const response = await h.request("dbtconfig/datapilot");
    expect(h.fetch).toHaveBeenCalled();
    expect(response).toMatchObject({
      status: false,
      error: "Missing API credentials",
    });
  });
});

const WEBVIEW_SRC = join(__dirname, "../../../webview_panels/src");

const sourceFiles = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) {
      return sourceFiles(path);
    }
    return /\.tsx?$/.test(name) ? [path] : [];
  });

const filesMatching = (pattern: RegExp) =>
  sourceFiles(WEBVIEW_SRC)
    .filter((path) => pattern.test(readFileSync(path, "utf8")))
    .map((path) => relative(WEBVIEW_SRC, path).split("\\").join("/"))
    .sort();

// The webview has no React test runner, so these check its source: which
// panels ask for tenant info, and that the panels reading it are among them.
describe("which webview panels request tenant info", () => {
  it("asks for it only from the tenant info hook, not from the shared listeners", () => {
    expect(filesMatching(/auth\/tenant-info/)).toEqual([
      "modules/app/useTenantInfo.ts",
    ]);
  });

  it("loads it in the documentation editor and Insights panels only", () => {
    expect(filesMatching(/useTenantInfo\(\)/)).toEqual([
      "modules/documentationEditor/DocumentationProvider.tsx",
      "modules/insights/Insights.tsx",
    ]);
  });

  it("reads it only inside those two panels", () => {
    const readers = filesMatching(/\btenantInfo\b/).filter(
      (path) => !path.startsWith("modules/app/"),
    );
    expect(readers.length).toBeGreaterThan(0);
    for (const path of readers) {
      // healthCheck renders only inside Insights.
      expect(path).toMatch(
        /^modules\/(documentationEditor|healthCheck|insights)\//,
      );
    }
  });
});
