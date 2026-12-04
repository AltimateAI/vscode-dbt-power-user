import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  jest,
} from "@jest/globals";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import http from "http";
import type { AddressInfo } from "net";
import { env, Uri, window, workspace } from "vscode";
import {
  DIPPR_API_KEY_HINT,
  DIPPR_CONNECTORS_OFF,
  DIPPR_NOT_CONFIGURED,
  DipprAppsClient,
  DipprAppsCommands,
} from "../../services/dipprAppsService";

const KEY = "fixture-dippr-key-xxxx";
const seen: { auth?: string; calls: { name: string; args: unknown }[] } = {
  calls: [],
};
let server: http.Server;
let mcpUrl = "";
let refuseConnect = false;
// Dippr's app_connectors flag off: its connector tools are hidden from tools/list.
let connectorsOff = false;

const answer = (v: unknown, isError = false) => ({
  isError,
  content: [{ type: "text" as const, text: JSON.stringify(v) }],
});

// A fake Dippr MCP server with the connector tools' answer shapes.
function fakeDippr(): Server {
  const s = new Server(
    { name: "fake-dippr", version: "0" },
    { capabilities: { tools: {} } },
  );
  s.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: (connectorsOff
      ? ["run_sql"]
      : ["list_connectors", "connect_connector", "disconnect_connector"]
    ).map((name) => ({ name, inputSchema: { type: "object" as const } })),
  }));
  s.setRequestHandler(CallToolRequestSchema, async (req) => {
    const args = (req.params.arguments ?? {}) as {
      connector?: string;
      method?: string;
    };
    seen.calls.push({ name: req.params.name, args });
    if (req.params.name === "list_connectors") {
      return answer({
        connectors: [
          {
            id: "linear",
            name: "Linear",
            state: "available",
            summary: "Find and update issues.",
            category: "Issue tracking",
            sign_in_methods: ["oauth", "api_key"],
          },
          {
            id: "github",
            name: "GitHub",
            state: "connected",
            connection_status: "connected",
          },
        ],
      });
    }
    if (req.params.name === "connect_connector") {
      if (refuseConnect) {
        return answer(
          {
            error: {
              code: "permission_denied",
              message:
                "connecting an app needs you signed in as yourself, not an API key",
              next_action: "unset DIPPR_API_KEY",
            },
          },
          true,
        );
      }
      return answer({
        connector: args.connector,
        sign_in_url: "https://acme.app.dippr.ai/connect/start?s=abc",
        message_for_user: "Open this link to connect Linear.",
      });
    }
    return answer({ connector: args.connector, state: "not_connected" });
  });
  return s;
}

beforeAll(async () => {
  server = http.createServer(async (req, res) => {
    seen.auth = req.headers.authorization;
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
    });
    await fakeDippr().connect(transport);
    await transport.handleRequest(req, res);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  mcpUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
});
afterAll(() => {
  server.close();
});

const settings = (values: Record<string, string>) =>
  (workspace.getConfiguration as jest.Mock).mockReturnValue({
    get: (k: string) => values[k],
    has: jest.fn(),
    update: jest.fn(),
  });

describe("DipprAppsCommands", () => {
  let pickIndex = 0;
  beforeEach(() => {
    seen.calls = [];
    refuseConnect = false;
    connectorsOff = false;
    pickIndex = 0;
    delete process.env.DIPPR_MCP_URL;
    delete process.env.DIPPR_API_KEY;
    settings({ dipprMcpUrl: mcpUrl, dipprApiKey: KEY });
    (window as Record<string, unknown>).showQuickPick = jest.fn(
      async (items: unknown) => (items as unknown[])[pickIndex],
    );
    (Uri.parse as jest.Mock).mockImplementation((value: unknown) => value);
    (env.openExternal as jest.Mock).mockClear();
    (window.showErrorMessage as jest.Mock).mockClear();
    (window.showWarningMessage as jest.Mock).mockClear();
    (window.showInformationMessage as jest.Mock).mockClear();
  });

  it("connects a picked app with the picked method and opens Dippr's sign-in link", async () => {
    await new DipprAppsCommands().connectApp();
    expect(seen.auth).toBe(`Bearer ${KEY}`);
    const picks = (window.showQuickPick as jest.Mock).mock.calls;
    const items = picks[0][0] as {
      label: string;
      description?: string;
      detail?: string;
    }[];
    expect(items.map((i) => i.label)).toEqual(["Linear"]);
    expect(items[0].description).toBe("Issue tracking · available");
    expect(items[0].detail).toBe("Find and update issues.");
    const methods = picks[1][0] as { label: string; method: string }[];
    expect(methods.map((m) => m.method)).toEqual(["oauth", "api_key"]);
    expect(seen.calls[seen.calls.length - 1]).toEqual({
      name: "connect_connector",
      args: { connector: "linear", method: "oauth" },
    });
    expect(String((env.openExternal as jest.Mock).mock.calls[0][0])).toContain(
      "https://acme.app.dippr.ai/connect/start?s=abc",
    );
    expect(window.showInformationMessage).toHaveBeenCalledWith(
      "Open this link to connect Linear.",
    );
  });

  it("says connectors are off when Dippr hides its connector tools, calling nothing", async () => {
    connectorsOff = true;
    await new DipprAppsCommands().connectApp();
    expect(window.showErrorMessage).toHaveBeenCalledWith(DIPPR_CONNECTORS_OFF);
    expect(seen.calls).toEqual([]);
    expect(env.openExternal).not.toHaveBeenCalled();
  });

  it("a cancelled method pick connects nothing", async () => {
    let n = 0;
    (window as Record<string, unknown>).showQuickPick = jest.fn(
      async (items: unknown) =>
        n++ === 0 ? (items as unknown[])[0] : undefined,
    );
    await new DipprAppsCommands().connectApp();
    expect(seen.calls.map((c) => c.name)).toEqual(["list_connectors"]);
    expect(env.openExternal).not.toHaveBeenCalled();
  });

  it("disconnects a connected app", async () => {
    await new DipprAppsCommands().disconnectApp();
    const items = (window.showQuickPick as jest.Mock).mock.calls[0][0] as {
      label: string;
    }[];
    expect(items.map((i) => i.label)).toEqual(["GitHub"]);
    expect(seen.calls[seen.calls.length - 1]).toEqual({
      name: "disconnect_connector",
      args: { connector: "github" },
    });
  });

  it("an API-key refusal says to sign in as yourself and opens nothing", async () => {
    refuseConnect = true;
    await new DipprAppsCommands().connectApp();
    expect(env.openExternal).not.toHaveBeenCalled();
    expect(window.showErrorMessage).toHaveBeenCalledWith(
      `connecting an app needs you signed in as yourself, not an API key Next: ${DIPPR_API_KEY_HINT}`,
    );
  });

  it("without Dippr configured it says so and calls nothing", async () => {
    settings({});
    await new DipprAppsCommands().connectApp();
    expect(window.showWarningMessage).toHaveBeenCalledWith(
      DIPPR_NOT_CONFIGURED,
    );
    expect(seen.calls).toEqual([]);
  });

  it("a cancelled pick connects nothing", async () => {
    pickIndex = 99;
    await new DipprAppsCommands().connectApp();
    expect(seen.calls.map((c) => c.name)).toEqual(["list_connectors"]);
    expect(env.openExternal).not.toHaveBeenCalled();
  });

  it("refuses a plain-http Dippr URL that is not local", async () => {
    await expect(
      DipprAppsClient.open({
        mcpUrl: "http://dippr.example.com/mcp",
        apiKey: KEY,
      }),
    ).rejects.toThrow("https");
  });
});
