import { describe, expect, it } from "@jest/globals";
import { diagnosticsValue, REDACTED } from "../../commands/settingsRedaction";

describe("diagnostics settings redaction", () => {
  it("hides the Dippr and Altimate keys", () => {
    expect(diagnosticsValue("dipprApiKey", "alt_secret")).toBe(REDACTED);
    expect(diagnosticsValue("altimateAiKey", "abc123")).toBe(REDACTED);
  });

  it("hides anything named like a secret, token or password", () => {
    for (const key of ["clientSecret", "authToken", "dbPassword", "api_key"]) {
      expect(diagnosticsValue(key, "x")).toBe(REDACTED);
    }
    expect(diagnosticsValue("someKey", { a: 1 })).toBe(REDACTED);
  });

  it("still says when a secret setting is empty", () => {
    expect(diagnosticsValue("dipprApiKey", "")).toBe("");
    expect(diagnosticsValue("dipprApiKey", undefined)).toBeUndefined();
  });

  it("prints other settings as they are", () => {
    expect(diagnosticsValue("dipprMcpUrl", "https://a.mcp.x/")).toBe(
      "https://a.mcp.x/",
    );
    expect(diagnosticsValue("mcpSslCertKeyPath", "/p/key.pem")).toBe(
      "/p/key.pem",
    );
    expect(diagnosticsValue("queryLimit", 500)).toBe(500);
  });
});
