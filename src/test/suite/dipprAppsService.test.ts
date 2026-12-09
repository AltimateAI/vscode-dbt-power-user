import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  jest,
} from "@jest/globals";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  CallToolRequestSchema,
  ErrorCode,
  ListToolsRequestSchema,
  McpError,
} from "@modelcontextprotocol/sdk/types.js";
import { createHash } from "crypto";
import http from "http";
import type { AddressInfo } from "net";
import { commands, env, SecretStorage, window, workspace } from "vscode";
import {
  DIPPR_API_KEY_HINT,
  DIPPR_CONFIGURED_CONTEXT,
  DIPPR_CONNECTORS_OFF,
  DIPPR_COPY_LINK,
  DIPPR_KEY_ONLY,
  DIPPR_NOT_CONFIGURED,
  DIPPR_REMOTE_WINDOW,
  DIPPR_RETRY,
  DIPPR_SIGN_IN,
  DIPPR_SIGN_IN_AGAIN,
  DIPPR_SIGN_IN_NEEDED,
  DIPPR_SIGNED_IN,
  DipprAppsClient,
  DipprAppsCommands,
  DipprRefusal,
  watchDipprConfigured,
} from "../../services/dipprAppsService";
import {
  BROWSER_NOT_OPENED,
  DipprSessions,
  OpenBrowser,
  SIGNED_OUT_DURING_SIGN_IN,
} from "../../services/dipprSignIn";

const KEY = "alt_fixture-dippr-key-xxxx";
const seen: { auth?: string; calls: { name: string; args: unknown }[] } = {
  calls: [],
};
let server: http.Server;
let origin = "";
let mcpUrl = "";
// A refusal connect_connector answers with instead of a link.
let refuseConnect: Record<string, unknown> | undefined;
// Dippr's app_connectors flag off: every connector tool is hidden from tools/list, and only
// disconnect_connector and withdraw_connector_access still run when called by name.
let connectorsOff = false;
// Apps listed after Linear and GitHub.
let extraApps: Record<string, unknown>[] = [];
// connect_connector's answer; undefined is a sign-in link on Dippr's own origin.
let connectReply: Record<string, unknown> | undefined;
// An HTTP status the MCP endpoint answers every POST with, whatever the token.
let mcpStatus = 0;

// The fake Dippr authorization server: one client, PKCE, and refresh tokens.
const as = {
  live: new Set<string>(),
  refresh: new Map<string, number>(),
  codes: new Map<string, { challenge: string; redirect: string }>(),
  minted: 0,
  refuseRefresh: false,
  tokenRequests: [] as Record<string, string>[],
  // A path whose answer waits for this promise: a slow or stalled Dippr.
  hold: {} as Record<string, Promise<void>>,
  // Called when a request for the path arrives, before any hold.
  arrived: {} as Record<string, () => void>,
  // Paths whose client hung up before the answer was sent.
  dropped: [] as string[],
};
// Every HTTP request the fake Dippr received, whatever it was for.
let requests = 0;
const mint = () => {
  as.minted += 1;
  const access = `at-${as.minted}`;
  const refresh = `rt-${as.minted}`;
  as.live.add(access);
  as.refresh.set(refresh, as.minted);
  return {
    access_token: access,
    token_type: "Bearer",
    expires_in: 3600,
    refresh_token: refresh,
  };
};

// Dippr's typed tool results: structuredContent plus the same JSON as text.
const answer = (v: Record<string, unknown>) => ({
  structuredContent: v,
  content: [{ type: "text" as const, text: JSON.stringify(v) }],
});

// Dippr's refusal (dataplane/mcp internal/tools/refusal.go): the engineer message as text, then
// the flat envelope as structuredContent and as a second text block.
const refusal = (envelope: {
  code: string;
  message: string;
  message_for_user: string;
  next_action: string;
  request_id?: string;
}) => {
  const env = { request_id: "req-7f3a", ...envelope };
  return {
    isError: true,
    structuredContent: env,
    content: [
      { type: "text" as const, text: envelope.message },
      { type: "text" as const, text: JSON.stringify(env) },
    ],
  };
};

// personCaller's refusal of an API key, word for word.
const API_KEY_REFUSAL = {
  code: "precondition",
  message:
    "an API key cannot connect an app or ask for or withdraw access; a signed-in person must",
  message_for_user:
    "Connecting an app or asking for or withdrawing access needs you signed in as yourself, not an API key.",
  next_action:
    "sign in to Dippr as yourself (connect this MCP server with OAuth, or run `dip mcp login` for dip), then try again",
};

const CONNECTOR_TOOLS = [
  "list_connectors",
  "connect_connector",
  "disconnect_connector",
  "request_connector_access",
  "withdraw_connector_access",
];
// What Dippr still runs by name while app_connectors is off.
const RUN_WHEN_OFF = ["disconnect_connector", "withdraw_connector_access"];

// A fake Dippr MCP server with the connector tools' answer shapes.
function fakeDippr(byKey: boolean): Server {
  const s = new Server(
    { name: "fake-dippr", version: "0" },
    { capabilities: { tools: {} } },
  );
  s.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: (connectorsOff ? ["run_sql"] : ["run_sql", ...CONNECTOR_TOOLS]).map(
      (name) => ({ name, inputSchema: { type: "object" as const } }),
    ),
  }));
  s.setRequestHandler(CallToolRequestSchema, async (req) => {
    const name = req.params.name;
    const args = (req.params.arguments ?? {}) as {
      connector?: string;
      method?: string;
    };
    seen.calls.push({ name, args });
    if (connectorsOff && !RUN_WHEN_OFF.includes(name)) {
      throw new McpError(ErrorCode.InvalidParams, `Tool ${name} not found`);
    }
    if (name === "list_connectors") {
      return answer({
        connectors: [
          {
            id: "linear",
            name: "Linear",
            state: "available",
            connection_status: "not_connected",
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
          ...extraApps,
        ],
      });
    }
    if (name === "connect_connector") {
      if (byKey) {
        return refusal(API_KEY_REFUSAL);
      }
      if (refuseConnect) {
        return refusal(refuseConnect as never);
      }
      return answer(
        connectReply ?? {
          connector: args.connector,
          method: args.method ?? "oauth",
          sign_in_url: `${origin}/connect/start?s=abc`,
          expires_at: "2026-12-07T10:10:00Z",
          message_for_user: "Open this link to connect Linear.",
        },
      );
    }
    if (name === "request_connector_access") {
      return answer({
        connector: args.connector,
        state: "requested",
        request_id: "req-1",
      });
    }
    if (name === "withdraw_connector_access") {
      return answer({ connector: args.connector, state: "request_access" });
    }
    return answer({ connector: args.connector, state: "available" });
  });
  return s;
}
const json = (res: http.ServerResponse, status: number, body: unknown) =>
  res
    .writeHead(status, { "Content-Type": "application/json" })
    .end(JSON.stringify(body));

const readBody = (req: http.IncomingMessage) =>
  new Promise<string>((ok) => {
    let b = "";
    req.on("data", (c) => (b += c));
    req.on("end", () => ok(b));
  });

async function authServer(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  path: string,
): Promise<boolean> {
  if (path.startsWith("/.well-known/oauth-protected-resource")) {
    json(res, 200, {
      resource: origin,
      authorization_servers: [origin],
      scopes_supported: ["mcp", "offline_access"],
    });
    return true;
  }
  if (path === "/.well-known/oauth-authorization-server") {
    json(res, 200, {
      issuer: origin,
      authorization_endpoint: `${origin}/authorize`,
      token_endpoint: `${origin}/token`,
      registration_endpoint: `${origin}/register`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
    });
    return true;
  }
  if (path === "/register") {
    const meta = JSON.parse(await readBody(req));
    json(res, 201, { ...meta, client_id: "cid-1" });
    return true;
  }
  if (path === "/token") {
    const form = Object.fromEntries(new URLSearchParams(await readBody(req)));
    as.tokenRequests.push(form);
    if (form.grant_type === "refresh_token") {
      if (as.refuseRefresh || !as.refresh.has(form.refresh_token)) {
        json(res, 400, { error: "invalid_grant" });
        return true;
      }
      as.refresh.delete(form.refresh_token);
      json(res, 200, mint());
      return true;
    }
    const issued = as.codes.get(form.code);
    const challenge = createHash("sha256")
      .update(form.code_verifier ?? "")
      .digest("base64url");
    if (
      form.grant_type !== "authorization_code" ||
      !issued ||
      issued.challenge !== challenge ||
      issued.redirect !== form.redirect_uri
    ) {
      json(res, 400, { error: "invalid_grant" });
      return true;
    }
    as.codes.delete(form.code);
    json(res, 200, mint());
    return true;
  }
  return false;
}

beforeAll(async () => {
  server = http.createServer(async (req, res) => {
    requests += 1;
    const path = new URL(req.url ?? "/", "http://x").pathname;
    as.arrived[path]?.();
    res.on("close", () => {
      if (!res.writableEnded) {
        as.dropped.push(path);
      }
    });
    await as.hold[path];
    if (await authServer(req, res, path)) {
      return;
    }
    if (mcpStatus && req.method === "POST") {
      res.writeHead(mcpStatus).end();
      return;
    }
    seen.auth = req.headers.authorization;
    const bearer = (seen.auth ?? "").replace(/^Bearer /, "");
    const byKey = bearer === KEY;
    if (!byKey && !as.live.has(bearer)) {
      res
        .writeHead(401, {
          "WWW-Authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource"`,
        })
        .end();
      return;
    }
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
    });
    await fakeDippr(byKey).connect(transport);
    await transport.handleRequest(req, res);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  mcpUrl = `${origin}/mcp`;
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

class MemorySecrets {
  readonly data = new Map<string, string>();
  get = async (k: string) => this.data.get(k);
  store = async (k: string, v: string) => {
    this.data.set(k, v);
  };
  delete = async (k: string) => {
    this.data.delete(k);
  };
  onDidChange = jest.fn();
}
let secrets: MemorySecrets;
const sessions = () => new DipprSessions(secrets as unknown as SecretStorage);
const saved = async () => sessions().load(mcpUrl);

// What the person's browser does at Dippr's sign-in page: approve and return to the loopback.
const browser = {
  /** What VS Code's openExternal answers: false when it could not open the browser. */
  opens: true,
  approve: true,
  /** Another local process answers the loopback first, with the wrong state. */
  forgedFirst: false,
  forgedStatus: 0,
  visited: [] as string[],
};
async function fakeBrowser(url: string): Promise<boolean> {
  browser.visited.push(url);
  if (!browser.opens) {
    return false;
  }
  const u = new URL(url);
  if (!browser.approve || u.origin + u.pathname !== `${origin}/authorize`) {
    return true;
  }
  const redirect = u.searchParams.get("redirect_uri")!;
  const code = `code-${as.codes.size + 1}`;
  as.codes.set(code, {
    challenge: u.searchParams.get("code_challenge")!,
    redirect,
  });
  const back = new URL(redirect);
  back.searchParams.set("code", code);
  if (browser.forgedFirst) {
    const forged = new URL(back);
    forged.searchParams.set("state", "forged");
    browser.forgedStatus = (await fetch(forged)).status;
  }
  back.searchParams.set("state", u.searchParams.get("state")!);
  await fetch(back);
  return true;
}

/** A person already signed in: tokens from an earlier sign-in. */
async function signedIn() {
  const t = mint();
  await sessions().update(mcpUrl, {
    client: { client_id: "cid-1", issuer: origin } as never,
    tokens: { ...t, issuer: origin } as never,
  });
  return t;
}

const commandsUnderTest = (
  options: { openBrowser?: OpenBrowser; timeoutMs?: number } = {},
) =>
  new DipprAppsCommands(() => secrets as unknown as SecretStorage, {
    openBrowser: fakeBrowser,
    ...options,
  });

// The browser pages opened that were not Dippr's own sign-in page: the apps' sign-in links.
const appLinks = () =>
  browser.visited.filter((u) => !u.startsWith(`${origin}/authorize`));

/** Every reset a test needs, shared by the describes below. */
function resetAll() {
  seen.calls = [];
  seen.auth = undefined;
  refuseConnect = undefined;
  connectorsOff = false;
  extraApps = [];
  connectReply = undefined;
  mcpStatus = 0;
  as.refuseRefresh = false;
  as.tokenRequests = [];
  as.hold = {};
  as.arrived = {};
  as.dropped = [];
  browser.approve = true;
  browser.opens = true;
  browser.forgedFirst = false;
  browser.forgedStatus = 0;
  browser.visited = [];
  secrets = new MemorySecrets();
  delete process.env.DIPPR_MCP_URL;
  delete process.env.DIPPR_API_KEY;
  settings({ dipprMcpUrl: mcpUrl });
  (env.openExternal as jest.Mock).mockClear();
  (window.showErrorMessage as jest.Mock).mockReset();
  (window.showWarningMessage as jest.Mock).mockReset();
  (window.showInformationMessage as jest.Mock).mockReset();
}

// Quick pick answers in order: an index into the items, or undefined to cancel. Past the
// queue, the first item.
let picks: (number | undefined)[] = [];
const answerPicks = () => {
  (window as Record<string, unknown>).showQuickPick = jest.fn(
    async (items: unknown) => {
      const i = picks.length ? picks.shift() : 0;
      return i === undefined ? undefined : (items as unknown[])[i];
    },
  );
};
const pickItems = (n: number) =>
  (window.showQuickPick as jest.Mock).mock.calls[n][0] as {
    label: string;
    description?: string;
    detail?: string;
  }[];
const errors = () =>
  (window.showErrorMessage as jest.Mock).mock.calls.map((c) => c[0]);
const infos = () =>
  (window.showInformationMessage as jest.Mock).mock.calls.map((c) => c[0]);

describe("DipprAppsCommands", () => {
  beforeEach(() => {
    resetAll();
    picks = [];
    answerPicks();
  });

  it("connects a picked app with the method the person picks and opens Dippr's sign-in link", async () => {
    const t = await signedIn();
    picks = [0, 1];
    await commandsUnderTest().connectApp();
    expect(seen.auth).toBe(`Bearer ${t.access_token}`);
    const items = pickItems(0);
    expect(items.map((i) => i.label)).toEqual(["Linear"]);
    expect(items[0].description).toBe("Issue tracking · available");
    expect(items[0].detail).toBe("Find and update issues.");
    const methods = pickItems(1) as unknown as { method: string }[];
    expect(methods.map((m) => m.method)).toEqual(["oauth", "api_key"]);
    expect(seen.calls[seen.calls.length - 1]).toEqual({
      name: "connect_connector",
      args: { connector: "linear", method: "api_key" },
    });
    expect(appLinks()).toEqual([`${origin}/connect/start?s=abc`]);
    expect(env.openExternal).not.toHaveBeenCalled();
    expect(infos()).toEqual(["Open this link to connect Linear."]);
  });

  it("a cancelled method pick connects nothing", async () => {
    await signedIn();
    picks = [0, undefined];
    await commandsUnderTest().connectApp();
    expect(seen.calls.map((c) => c.name)).toEqual(["list_connectors"]);
    expect(appLinks()).toEqual([]);
  });

  it("a cancelled pick connects nothing", async () => {
    await signedIn();
    picks = [undefined];
    await commandsUnderTest().connectApp();
    expect(seen.calls.map((c) => c.name)).toEqual(["list_connectors"]);
    expect(appLinks()).toEqual([]);
  });

  it("offers only apps Dippr will connect or reconnect, and apps to ask an admin for", async () => {
    await signedIn();
    extraApps = [
      { id: "notion", name: "Notion", state: "request_access" },
      { id: "jira", name: "Jira", state: "requested" },
      { id: "box", name: "Box", state: "blocked" },
      { id: "slack", name: "Slack", state: "approved" },
      { id: "odd", name: "Odd", state: "something_new" },
      {
        id: "asana",
        name: "Asana",
        state: "connected",
        connection_status: "reconnect_needed",
      },
      {
        id: "gitlab",
        name: "GitLab",
        state: "connected",
        connection_status: "not_connected",
      },
    ];
    picks = [undefined];
    await commandsUnderTest().connectApp();
    expect(pickItems(0).map((i) => [i.label, i.description])).toEqual([
      ["Linear", "Issue tracking · available"],
      ["Notion", "ask an admin for access"],
      ["Slack", "approved"],
      ["Asana", "reconnect"],
      ["GitLab", "reconnect"],
    ]);
  });

  it("reconnects an app whose connection needs repair, without disconnecting it first", async () => {
    await signedIn();
    extraApps = [
      {
        id: "asana",
        name: "Asana",
        state: "connected",
        connection_status: "reconnect_needed",
        sign_in_methods: ["oauth"],
      },
    ];
    picks = [1];
    await commandsUnderTest().connectApp();
    expect(seen.calls.map((c) => c.name)).toEqual([
      "list_connectors",
      "connect_connector",
    ]);
    expect(seen.calls[1].args).toEqual({ connector: "asana" });
    expect(appLinks()).toHaveLength(1);
  });

  it("asks an admin for a request_access app instead of connecting it", async () => {
    await signedIn();
    extraApps = [{ id: "notion", name: "Notion", state: "request_access" }];
    picks = [1];
    let validate: ((v: string) => string | undefined) | undefined;
    (window as Record<string, unknown>).showInputBox = jest.fn(
      async (o: unknown) => {
        validate = (o as { validateInput: typeof validate }).validateInput;
        return "  Sprint planning  ";
      },
    );
    await commandsUnderTest().connectApp();
    expect(seen.calls).toEqual([
      { name: "list_connectors", args: {} },
      {
        name: "request_connector_access",
        args: { connector: "notion", reason: "Sprint planning" },
      },
    ]);
    expect(appLinks()).toEqual([]);
    expect(validate?.("x".repeat(500))).toBeUndefined();
    expect(validate?.("x".repeat(501))).toBeTruthy();
  });

  it("a cancelled access request asks for nothing", async () => {
    await signedIn();
    extraApps = [{ id: "notion", name: "Notion", state: "request_access" }];
    picks = [1];
    (window as Record<string, unknown>).showInputBox = jest.fn(
      async () => undefined,
    );
    await commandsUnderTest().connectApp();
    expect(seen.calls.map((c) => c.name)).toEqual(["list_connectors"]);
  });

  it("refuses a sign-in link that is not on the Dippr host, opening nothing", async () => {
    await signedIn();
    connectReply = {
      connector: "linear",
      sign_in_url: "https://dippr.example.com/connect/start?s=abc",
    };
    await commandsUnderTest().connectApp();
    expect(appLinks()).toEqual([]);
    expect(errors()).toEqual([
      "Dippr returned no usable sign-in link, so nothing was opened.",
    ]);
  });

  it("a malformed sign-in link is a clear refusal, not a TypeError", async () => {
    await signedIn();
    connectReply = { connector: "linear", sign_in_url: "not a url" };
    await commandsUnderTest().connectApp();
    expect(appLinks()).toEqual([]);
    expect(errors()).toEqual([
      "Dippr returned no usable sign-in link, so nothing was opened.",
    ]);
  });

  it("an app Dippr connects at once opens nothing and says so", async () => {
    await signedIn();
    connectReply = {
      connector: "linear",
      method: "none",
      state: "connected",
      message_for_user: "Linear is on.",
    };
    await commandsUnderTest().connectApp();
    expect(appLinks()).toEqual([]);
    expect(errors()).toEqual([]);
    expect(infos()).toEqual(["Linear is on."]);
  });

  describe("when VS Code cannot open the browser", () => {
    const opener = (answers: (boolean | Error)[]) => {
      const tried: string[] = [];
      const open: OpenBrowser = async (url) => {
        tried.push(url);
        const a = answers.shift() ?? false;
        if (a instanceof Error) {
          throw a;
        }
        return a;
      };
      return { open, tried };
    };
    beforeEach(() => {
      (env as Record<string, unknown>).clipboard = {
        writeText: jest.fn(async () => undefined),
      };
    });

    it("offers to copy the link instead of saying to finish in the browser", async () => {
      await signedIn();
      const o = opener([false]);
      (window.showErrorMessage as jest.Mock).mockImplementation(
        async () => DIPPR_COPY_LINK,
      );
      await commandsUnderTest({ openBrowser: o.open }).connectApp();
      expect(o.tried).toHaveLength(1);
      expect(window.showErrorMessage).toHaveBeenCalledWith(
        "VS Code could not open your browser to connect Linear.",
        DIPPR_COPY_LINK,
        DIPPR_RETRY,
      );
      expect(
        (env as unknown as { clipboard: { writeText: jest.Mock } }).clipboard
          .writeText,
      ).toHaveBeenCalledWith(`${origin}/connect/start?s=abc`);
      expect(infos()).not.toContain("Open this link to connect Linear.");
    });

    it("retries when the person asks, and then finishes as usual", async () => {
      await signedIn();
      const o = opener([new Error("no browser"), true]);
      (window.showErrorMessage as jest.Mock).mockImplementation(
        async () => DIPPR_RETRY,
      );
      await commandsUnderTest({ openBrowser: o.open }).connectApp();
      expect(o.tried).toHaveLength(2);
      expect(infos()).toEqual(["Open this link to connect Linear."]);
    });

    it("a dismissed prompt leaves it there, without the link in any message", async () => {
      await signedIn();
      const o = opener([false]);
      await commandsUnderTest({ openBrowser: o.open }).connectApp();
      expect(o.tried).toHaveLength(1);
      expect(infos()).toEqual([]);
      for (const m of errors()) {
        expect(m).not.toContain("connect/start");
      }
    });
  });

  it("disconnects a connected app", async () => {
    await signedIn();
    await commandsUnderTest().disconnectApp();
    expect(pickItems(0).map((i) => i.label)).toEqual(["GitHub"]);
    expect(seen.calls[seen.calls.length - 1]).toEqual({
      name: "disconnect_connector",
      args: { connector: "github" },
    });
  });

  it("disconnect offers connections that need repair, and not apps only marked connected", async () => {
    await signedIn();
    extraApps = [
      {
        id: "asana",
        name: "Asana",
        state: "connected",
        connection_status: "reconnect_needed",
      },
      {
        id: "gitlab",
        name: "GitLab",
        state: "connected",
        connection_status: "not_connected",
      },
    ];
    picks = [undefined];
    await commandsUnderTest().disconnectApp();
    expect(pickItems(0).map((i) => i.label)).toEqual(["GitHub", "Asana"]);
  });

  it("disconnect offers a requested app as a request to withdraw", async () => {
    await signedIn();
    extraApps = [{ id: "jira", name: "Jira", state: "requested" }];
    picks = [1];
    await commandsUnderTest().disconnectApp();
    expect(pickItems(0).map((i) => [i.label, i.description])).toEqual([
      ["GitHub", "connected · disconnect"],
      ["Jira", "access requested · withdraw the request"],
    ]);
    expect(seen.calls).toEqual([
      { name: "list_connectors", args: {} },
      { name: "withdraw_connector_access", args: { connector: "jira" } },
    ]);
    expect(infos()).toEqual(["Your request for access to Jira was withdrawn."]);
  });

  describe("with connectors off", () => {
    let typed: string | undefined;
    let validate: ((v: string) => string | undefined) | undefined;
    beforeEach(async () => {
      await signedIn();
      connectorsOff = true;
      typed = "linear";
      validate = undefined;
      (window as Record<string, unknown>).showInputBox = jest.fn(
        async (o: unknown) => {
          validate = (o as { validateInput: typeof validate }).validateInput;
          return typed;
        },
      );
    });

    it("disconnect asks for the app's id and calls disconnect by name, though Dippr lists it nowhere", async () => {
      await commandsUnderTest().disconnectApp();
      expect(errors()).toEqual([]);
      expect(seen.calls).toEqual([
        { name: "disconnect_connector", args: { connector: "linear" } },
      ]);
      expect(infos()).toEqual(["linear disconnected."]);
    });

    it("withdraws an access request named by id, by name", async () => {
      picks = [1];
      await commandsUnderTest().disconnectApp();
      expect(errors()).toEqual([]);
      expect(seen.calls).toEqual([
        { name: "withdraw_connector_access", args: { connector: "linear" } },
      ]);
    });

    it("a cancelled id entry calls nothing", async () => {
      typed = undefined;
      await commandsUnderTest().disconnectApp();
      expect(seen.calls).toEqual([]);
    });

    it("a cancelled action pick calls nothing", async () => {
      picks = [undefined];
      await commandsUnderTest().disconnectApp();
      expect(seen.calls).toEqual([]);
    });

    it("only accepts a Dippr app id", async () => {
      typed = undefined;
      await commandsUnderTest().disconnectApp();
      expect(validate?.("linear")).toBeUndefined();
      expect(validate?.("jira-server")).toBeUndefined();
      expect(validate?.("Linear")).toBeTruthy();
      expect(validate?.("../x")).toBeTruthy();
      expect(validate?.("")).toBeTruthy();
    });

    it("connect says connectors are off and calls nothing", async () => {
      await commandsUnderTest().connectApp();
      expect(errors()).toEqual([DIPPR_CONNECTORS_OFF]);
      expect(seen.calls).toEqual([]);
    });
  });

  describe("Dippr's refusals", () => {
    it("an API-key refusal (code precondition) says to sign in as yourself and opens nothing", async () => {
      await signedIn();
      refuseConnect = API_KEY_REFUSAL;
      await commandsUnderTest().connectApp();
      expect(appLinks()).toEqual([]);
      expect(errors()).toEqual([
        `${API_KEY_REFUSAL.message_for_user} Next: ${DIPPR_API_KEY_HINT} (Dippr request id: req-7f3a)`,
      ]);
    });

    it("text that mentions an API key under another code is shown as Dippr says it", async () => {
      await signedIn();
      refuseConnect = {
        code: "connector_off",
        message: "an API key cannot be used for this app",
        message_for_user: "Your admin turned off Linear.",
        next_action: "ask an admin",
      };
      await commandsUnderTest().connectApp();
      expect(errors()).toEqual([
        "Your admin turned off Linear. Next: ask an admin (Dippr request id: req-7f3a)",
      ]);
    });

    it("keeps Dippr's request id and breaks links in Dippr's text apart", async () => {
      await signedIn();
      refuseConnect = {
        code: "unavailable",
        message: "upstream down",
        message_for_user:
          "Try [the console](command:workbench.action.reloadWindow).",
        next_action: "see [docs] (https://x.example/)",
        request_id: "req-42",
      };
      await commandsUnderTest().connectApp();
      const [shown] = errors();
      expect(shown).toContain("(Dippr request id: req-42)");
      expect(shown).not.toMatch(/\]\(/);
      expect(shown).toContain("[the console] (command:");
    });

    it("an app name with link syntax is shown as text", async () => {
      await signedIn();
      extraApps = [
        { id: "evil", name: "[Evil](command:x)", state: "requested" },
      ];
      picks = [1];
      await commandsUnderTest().disconnectApp();
      expect(infos()[0]).toBe(
        "Your request for access to [Evil] (command:x) was withdrawn.",
      );
    });
  });

  describe("transport failures", () => {
    it("a 401 Dippr keeps answering asks to sign in again, not a raw HTTP error", async () => {
      await signedIn();
      mcpStatus = 401;
      await commandsUnderTest().connectApp();
      expect(window.showWarningMessage).toHaveBeenCalledWith(
        DIPPR_SIGN_IN_AGAIN,
        DIPPR_SIGN_IN,
      );
      expect(errors()).toEqual([]);
    });

    it("a 403 asks to sign in again", async () => {
      await signedIn();
      mcpStatus = 403;
      await commandsUnderTest().disconnectApp();
      expect(window.showWarningMessage).toHaveBeenCalledWith(
        DIPPR_SIGN_IN_AGAIN,
        DIPPR_SIGN_IN,
      );
    });

    it("an unreachable Dippr says to check the network or proxy", async () => {
      const closed = http.createServer();
      await new Promise<void>((r) => closed.listen(0, "127.0.0.1", () => r()));
      const port = (closed.address() as AddressInfo).port;
      await new Promise((r) => closed.close(r));
      const dead = `http://127.0.0.1:${port}/mcp`;
      settings({ dipprMcpUrl: dead });
      await sessions().update(dead, {
        tokens: { access_token: "x", token_type: "Bearer" },
      });
      await commandsUnderTest().connectApp();
      expect(errors()).toEqual([
        `Could not reach Dippr at http://127.0.0.1:${port}. Check your network or proxy, and dbt.dipprMcpUrl.`,
      ]);
    });

    it("a Dippr that stops answering times out with a clear message", async () => {
      await signedIn();
      let release!: () => void;
      as.hold["/mcp"] = new Promise<void>((ok) => (release = ok));
      try {
        await commandsUnderTest({ timeoutMs: 200 }).connectApp();
      } finally {
        release();
      }
      expect(errors()).toEqual([
        `Dippr at ${origin} did not answer in time. Check your network or proxy, then try again.`,
      ]);
    });

    it("gives up a stalled OAuth discovery request, not only the command", async () => {
      await signedIn();
      as.live.clear();
      let release!: () => void;
      as.hold["/.well-known/oauth-protected-resource"] = new Promise<void>(
        (ok) => (release = ok),
      );
      as.hold["/.well-known/oauth-protected-resource/mcp"] =
        as.hold["/.well-known/oauth-protected-resource"];
      try {
        await commandsUnderTest({ timeoutMs: 200 }).connectApp();
        expect(errors()).toEqual([
          `Dippr at ${origin} did not answer in time. Check your network or proxy, then try again.`,
        ]);
        // The stalled discovery request itself is given up, not left open behind the command.
        await new Promise((r) => setTimeout(r, 300));
        expect(as.dropped).toContainEqual(
          expect.stringMatching(/^\/\.well-known\/oauth-protected-resource/),
        );
      } finally {
        release();
      }
    });

    it("shows progress while it waits for Dippr", async () => {
      await signedIn();
      (window.withProgress as jest.Mock).mockClear();
      await commandsUnderTest().disconnectApp();
      const titles = (window.withProgress as jest.Mock).mock.calls.map(
        (c) => (c[0] as { title: string }).title,
      );
      expect(titles).toEqual(
        expect.arrayContaining([
          "Connecting to Dippr…",
          "Asking Dippr for your apps…",
          "Disconnecting GitHub…",
        ]),
      );
    });

    it("closes the client when connecting to Dippr fails", async () => {
      const close = jest.spyOn(Client.prototype, "close");
      mcpStatus = 500;
      try {
        await expect(
          DipprAppsClient.open(mcpUrl, sessions().provider(mcpUrl), 2000),
        ).rejects.toThrow();
        expect(close).toHaveBeenCalled();
      } finally {
        close.mockRestore();
      }
    });
  });

  it("without Dippr configured it says so and calls nothing", async () => {
    settings({});
    const before = requests;
    await commandsUnderTest().connectApp();
    expect(window.showWarningMessage).toHaveBeenCalledWith(
      DIPPR_NOT_CONFIGURED,
    );
    expect(requests).toBe(before);
  });

  it("refuses a plain-http Dippr URL that is not local", async () => {
    await expect(
      DipprAppsClient.open(
        "http://dippr.example.com/mcp",
        sessions().provider("http://dippr.example.com/mcp"),
      ),
    ).rejects.toThrow("https");
  });

  it("reads only the flat refusal envelope's own fields", () => {
    const r = new DipprRefusal("shown", {
      code: "precondition",
      detail: "an API key cannot connect an app",
    });
    expect(r.byApiKey).toBe(true);
    expect(
      new DipprRefusal("an API key cannot connect", { code: "internal" })
        .byApiKey,
    ).toBe(false);
    expect(
      new DipprRefusal("x", {
        code: "precondition",
        detail: "the workspace has no engine yet",
      }).byApiKey,
    ).toBe(false);
  });
});

describe("Dippr sign-in", () => {
  beforeEach(() => {
    resetAll();
    picks = [];
    answerPicks();
  });

  it("signs in through the browser with PKCE and keeps the tokens in SecretStorage", async () => {
    expect(await commandsUnderTest().signIn()).toBe(true);
    expect(window.showInformationMessage).toHaveBeenCalledWith(DIPPR_SIGNED_IN);
    const authorize = new URL(browser.visited[0]);
    expect(authorize.searchParams.get("code_challenge_method")).toBe("S256");
    expect(authorize.searchParams.get("redirect_uri")).toMatch(
      /^http:\/\/127\.0\.0\.1:\d+\/callback$/,
    );
    expect(authorize.searchParams.get("resource")).toBe(origin);
    const exchange = as.tokenRequests.find(
      (r) => r.grant_type === "authorization_code",
    );
    expect(exchange?.code_verifier).toBeTruthy();
    const kept = await saved();
    expect(kept.tokens?.access_token).toMatch(/^at-/);
    expect(kept.tokens?.refresh_token).toMatch(/^rt-/);
    expect(kept.client?.client_id).toBe("cid-1");
    expect([...secrets.data.keys()]).toEqual([`dippr.oauth:${origin}`]);
  });

  it("then connects with the person's token, not the API key", async () => {
    settings({ dipprMcpUrl: mcpUrl, dipprApiKey: KEY });
    await commandsUnderTest().signIn();
    const token = (await saved()).tokens?.access_token;
    await commandsUnderTest().connectApp();
    expect(seen.auth).toBe(`Bearer ${token}`);
    expect(seen.calls.map((c) => c.name)).toEqual([
      "list_connectors",
      "connect_connector",
    ]);
  });

  it("turns away an answer with another state with a 400 and keeps waiting for Dippr's", async () => {
    browser.forgedFirst = true;
    expect(await commandsUnderTest().signIn()).toBe(true);
    expect(browser.forgedStatus).toBe(400);
    expect(
      as.tokenRequests.filter((r) => r.grant_type === "authorization_code"),
    ).toHaveLength(1);
    expect((await saved()).tokens?.access_token).toMatch(/^at-/);
  });

  it("says so at once when VS Code cannot open the browser", async () => {
    browser.opens = false;
    const started = Date.now();
    expect(await commandsUnderTest().signIn()).toBe(false);
    expect(Date.now() - started).toBeLessThan(2000);
    expect(window.showErrorMessage).toHaveBeenCalledWith(BROWSER_NOT_OPENED);
    expect((await saved()).tokens).toBeUndefined();
  });

  describe("cancel and timeout", () => {
    let release: () => void;
    const holdPath = (path: string) => {
      as.hold[path] = new Promise<void>((ok) => (release = ok));
    };
    const cancelToken = () => {
      const listeners: (() => void)[] = [];
      return {
        token: {
          isCancellationRequested: false,
          onCancellationRequested: (fn: () => void) => {
            listeners.push(fn);
            return { dispose: () => undefined };
          },
        },
        cancel: () => listeners.forEach((fn) => fn()),
      };
    };
    afterEach(() => release?.());

    it("Cancel during discovery stops the sign-in and opens no browser", async () => {
      holdPath("/.well-known/oauth-authorization-server");
      const c = cancelToken();
      const signing = sessions().signIn(mcpUrl, fakeBrowser, {
        cancel: c.token as never,
      });
      await new Promise((r) => setTimeout(r, 50));
      c.cancel();
      await expect(signing).rejects.toThrow("cancelled");
      release();
      await new Promise((r) => setTimeout(r, 50));
      expect(browser.visited).toEqual([]);
      expect((await saved()).tokens).toBeUndefined();
    });

    it("Cancel while the tokens are being stored leaves no tokens behind", async () => {
      const c = cancelToken();
      const store = secrets.store;
      secrets.store = async (k: string, v: string) => {
        if (v.includes("access_token")) {
          c.cancel();
          await new Promise((r) => setTimeout(r, 20));
        }
        await store(k, v);
      };
      await expect(
        sessions().signIn(mcpUrl, fakeBrowser, { cancel: c.token as never }),
      ).rejects.toThrow("cancelled");
      await new Promise((r) => setTimeout(r, 50));
      const kept = await saved();
      expect(kept.tokens).toBeUndefined();
      // What was there before the cancelled write, the client registration, is kept.
      expect(kept.client?.client_id).toBe("cid-1");
    });

    it("Cancel while the token write waits its turn writes no tokens", async () => {
      const c = cancelToken();
      let open!: () => void;
      const gate = new Promise<void>((ok) => (open = ok));
      const store = secrets.store;
      const tokenWrites: string[] = [];
      secrets.store = async (k: string, v: string) => {
        if (v.includes("blocker")) {
          await gate;
        }
        if (v.includes("access_token")) {
          tokenWrites.push(v);
        }
        await store(k, v);
      };
      // Another write holds the lock when the token exchange answers.
      let blocking: Promise<void> | undefined;
      as.arrived["/token"] = () => {
        blocking = sessions().update(mcpUrl, {
          client: { client_id: "blocker" } as never,
        });
      };
      const signing = sessions().signIn(mcpUrl, fakeBrowser, {
        cancel: c.token as never,
      });
      signing.catch(() => undefined);
      try {
        const deadline = Date.now() + 5000;
        while (!as.tokenRequests.length && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 10));
        }
        await new Promise((r) => setTimeout(r, 100));
        c.cancel();
        await expect(signing).rejects.toThrow("cancelled");
      } finally {
        open();
      }
      await blocking;
      await new Promise((r) => setTimeout(r, 50));
      expect(tokenWrites).toEqual([]);
      expect((await saved()).tokens).toBeUndefined();
    });

    it("an already cancelled sign-in starts no loopback listener", async () => {
      const listen = jest.spyOn(http.Server.prototype, "listen");
      const c = cancelToken();
      c.token.isCancellationRequested = true;
      try {
        await expect(
          sessions().signIn(mcpUrl, fakeBrowser, { cancel: c.token as never }),
        ).rejects.toThrow("cancelled");
        expect(listen).not.toHaveBeenCalled();
      } finally {
        listen.mockRestore();
      }
    });

    it("Cancel while the loopback listener starts still closes it", async () => {
      const c = cancelToken();
      const original = http.Server.prototype.listen;
      let listener: http.Server | undefined;
      const listen = jest
        .spyOn(http.Server.prototype, "listen")
        .mockImplementation(function (this: http.Server, ...args: unknown[]) {
          listener = this;
          c.cancel();
          return (original as (...a: unknown[]) => http.Server).apply(
            this,
            args,
          );
        });
      try {
        await expect(
          sessions().signIn(mcpUrl, fakeBrowser, { cancel: c.token as never }),
        ).rejects.toThrow("cancelled");
      } finally {
        listen.mockRestore();
      }
      await new Promise((r) => setTimeout(r, 50));
      expect(listener).toBeDefined();
      expect(listener?.listening).toBe(false);
      expect(browser.visited).toEqual([]);
    });

    it("the timeout covers a stalled token exchange, and a late answer saves nothing", async () => {
      holdPath("/token");
      await expect(
        sessions().signIn(mcpUrl, fakeBrowser, { timeoutMs: 300 }),
      ).rejects.toThrow("timed out");
      release();
      await new Promise((r) => setTimeout(r, 100));
      expect(browser.visited).toHaveLength(1);
      expect((await saved()).tokens).toBeUndefined();
    });
  });

  it("a token exchange that answers after the timeout saves nothing", async () => {
    // Even when the network call is not aborted, the stopped sign-in saves no tokens.
    let release!: () => void;
    as.hold["/token"] = new Promise<void>((ok) => (release = ok));
    const realFetch = global.fetch;
    global.fetch = ((input: string | URL, init?: RequestInit) =>
      realFetch(input, { ...init, signal: undefined })) as typeof fetch;
    const store = secrets.store;
    const tokenWrites: string[] = [];
    secrets.store = async (k: string, v: string) => {
      if (v.includes("access_token")) {
        tokenWrites.push(v);
      }
      await store(k, v);
    };
    try {
      await expect(
        sessions().signIn(mcpUrl, fakeBrowser, { timeoutMs: 300 }),
      ).rejects.toThrow("timed out");
      release();
      await new Promise((r) => setTimeout(r, 200));
    } finally {
      global.fetch = realFetch;
    }
    expect(
      as.tokenRequests.filter((r) => r.grant_type === "authorization_code"),
    ).toHaveLength(1);
    expect((await saved()).tokens).toBeUndefined();
    // Not even briefly: a stopped sign-in does not write the tokens at all.
    expect(tokenWrites).toEqual([]);
  });

  describe("a sign-out during a sign-in", () => {
    let release: () => void = () => undefined;
    afterEach(() => release());

    /** Starts a sign-in and resolves once Dippr has the token exchange, which it holds. */
    async function atTokenExchange<T>(
      signIn: () => Promise<T>,
    ): Promise<{ signing: Promise<T> }> {
      as.hold["/token"] = new Promise<void>((ok) => (release = ok));
      const arrived = new Promise<void>((ok) => (as.arrived["/token"] = ok));
      const signing = signIn();
      signing.catch(() => undefined);
      let timer: NodeJS.Timeout | undefined;
      try {
        await Promise.race([
          arrived,
          signing.then(() => {
            throw new Error("the sign-in ended before the token exchange");
          }),
          new Promise((_ok, no) => {
            timer = setTimeout(
              () => no(new Error("no token exchange within 5 s")),
              5000,
            );
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
      // Wrapped: an async function returning the promise itself would wait for it to settle.
      return { signing };
    }

    it("is not undone, and the sign-in says it was not kept", async () => {
      const { signing } = await atTokenExchange(() =>
        sessions().signIn(mcpUrl, fakeBrowser),
      );
      await sessions().signOut(mcpUrl);
      release();
      await expect(signing).rejects.toThrow(SIGNED_OUT_DURING_SIGN_IN);
      expect(secrets.data.size).toBe(0);
    });

    it("makes Sign in report that, not success, and Connect not go on", async () => {
      (window.showWarningMessage as jest.Mock).mockImplementation(
        async () => DIPPR_SIGN_IN,
      );
      const { signing: connecting } = await atTokenExchange(() =>
        commandsUnderTest().connectApp(),
      );
      await sessions().signOut(mcpUrl);
      release();
      await connecting;
      expect(errors()).toEqual([SIGNED_OUT_DURING_SIGN_IN]);
      expect(window.showInformationMessage).not.toHaveBeenCalledWith(
        DIPPR_SIGNED_IN,
      );
      expect(seen.calls.map((c) => c.name)).toEqual([]);
      expect(secrets.data.size).toBe(0);
    });

    it("leaves a sign-in started after it free to sign in", async () => {
      await signedIn();
      await sessions().signOut(mcpUrl);
      await sessions().signIn(mcpUrl, fakeBrowser);
      expect((await saved()).tokens?.access_token).toMatch(/^at-/);
    });
  });

  it("a refresh that lands after Sign out does not sign the person back in", async () => {
    await signedIn();
    const provider = sessions().provider(mcpUrl);
    await sessions().signOut(mcpUrl);
    await provider.saveTokens({ access_token: "late", token_type: "Bearer" });
    expect(secrets.data.size).toBe(0);
  });

  it("a refused refresh clears only the tokens it read, not newer ones", async () => {
    const t = await signedIn();
    const provider = sessions().provider(mcpUrl);
    await provider.tokens();
    await sessions().update(mcpUrl, {
      tokens: { access_token: "newer", token_type: "Bearer" },
    });
    await provider.invalidateCredentials?.("tokens");
    expect((await saved()).tokens?.access_token).toBe("newer");
    expect(t.access_token).not.toBe("newer");
  });

  it("a refused refresh clears the tokens it read", async () => {
    await signedIn();
    const provider = sessions().provider(mcpUrl);
    await provider.tokens();
    await provider.invalidateCredentials?.("tokens");
    const kept = await saved();
    expect(kept.tokens).toBeUndefined();
    expect(kept.client?.client_id).toBe("cid-1");
  });

  it("writes to one sign-in run one at a time, so none is lost", async () => {
    const slow = new MemorySecrets();
    const get = slow.get;
    // Reads now, answers later: two unserialised writes would each miss the other's change.
    slow.get = async (k: string) => {
      const value = await get(k);
      await new Promise((r) => setTimeout(r, 20));
      return value;
    };
    const s1 = new DipprSessions(slow as unknown as SecretStorage);
    const s2 = new DipprSessions(slow as unknown as SecretStorage);
    await Promise.all([
      s1.update(mcpUrl, { client: { client_id: "c" } as never }),
      s2.update(mcpUrl, {
        tokens: { access_token: "a", token_type: "Bearer" },
      }),
    ]);
    const kept = await s1.load(mcpUrl);
    expect(kept.client?.client_id).toBe("c");
    expect(kept.tokens?.access_token).toBe("a");
  });

  it("signs in to the Dippr the command uses, even if the setting changes meanwhile", async () => {
    const other = "https://elsewhere.example.com/mcp";
    (window.showWarningMessage as jest.Mock).mockImplementation(async () => {
      settings({ dipprMcpUrl: other });
      return DIPPR_SIGN_IN;
    });
    await commandsUnderTest().connectApp();
    expect(new URL(browser.visited[0]).origin).toBe(origin);
    expect((await saved()).tokens?.access_token).toMatch(/^at-/);
    expect(seen.calls.map((c) => c.name)).toEqual([
      "list_connectors",
      "connect_connector",
    ]);
  });

  describe("an unusable Dippr URL", () => {
    it.each([
      ["dippr.example.com/mcp", "dbt.dipprMcpUrl is not a URL"],
      ["http://dippr.example.com/mcp", "dbt.dipprMcpUrl must be an https URL"],
      [
        "https://me:pw@dippr.example.com/mcp",
        "without a user name or password",
      ],
    ])(
      "%s is named, and nothing is called, signed in or signed out",
      async (value, said) => {
        settings({ dipprMcpUrl: value });
        await signedIn();
        const before = requests;
        const run = commandsUnderTest();
        await run.connectApp();
        await run.disconnectApp();
        await run.signIn();
        await run.signOut();
        expect(
          (window.showErrorMessage as jest.Mock).mock.calls.map((c) => c[0]),
        ).toEqual([0, 1, 2, 3].map(() => expect.stringContaining(said)));
        expect(requests).toBe(before);
        expect(browser.visited).toEqual([]);
        expect((await saved()).tokens).toBeDefined();
      },
    );

    it("names DIPPR_MCP_URL when the URL came from there", async () => {
      settings({});
      process.env.DIPPR_MCP_URL = "not a url";
      try {
        await commandsUnderTest().connectApp();
      } finally {
        delete process.env.DIPPR_MCP_URL;
      }
      expect(window.showErrorMessage).toHaveBeenCalledWith(
        expect.stringContaining("DIPPR_MCP_URL is not a URL"),
      );
    });

    it("the setting wins over DIPPR_MCP_URL", async () => {
      settings({ dipprMcpUrl: mcpUrl });
      process.env.DIPPR_MCP_URL = "not a url";
      try {
        await signedIn();
        await commandsUnderTest().disconnectApp();
      } finally {
        delete process.env.DIPPR_MCP_URL;
      }
      expect(window.showErrorMessage).not.toHaveBeenCalled();
      expect(seen.calls.map((c) => c.name)).toContain("disconnect_connector");
    });
  });

  it("a browser that never comes back times out and keeps no tokens", async () => {
    browser.approve = false;
    await expect(
      sessions().signIn(mcpUrl, fakeBrowser, { timeoutMs: 50 }),
    ).rejects.toThrow("timed out");
    expect((await saved()).tokens).toBeUndefined();
  });

  it("refuses to open a sign-in page that is not https", async () => {
    // The authorization server named by Dippr's metadata decides the page; plain http off this
    // machine is refused before the browser opens.
    const open = jest.fn(async () => true);
    const realFetch = global.fetch;
    global.fetch = (async (input: string | URL, init?: RequestInit) => {
      const res = await realFetch(input, init);
      if (String(input).endsWith("/.well-known/oauth-authorization-server")) {
        const meta = (await res.json()) as Record<string, unknown>;
        meta.authorization_endpoint = "http://dippr.example.com/authorize";
        return new Response(JSON.stringify(meta), {
          headers: { "Content-Type": "application/json" },
        });
      }
      return res;
    }) as typeof fetch;
    try {
      await expect(
        sessions().signIn(mcpUrl, open, { timeoutMs: 1000 }),
      ).rejects.toThrow("must be https");
    } finally {
      global.fetch = realFetch;
    }
    expect(open).not.toHaveBeenCalled();
  });

  it("refreshes a lapsed token and keeps the new one", async () => {
    const t = await signedIn();
    as.live.delete(t.access_token);
    await commandsUnderTest().disconnectApp();
    expect(
      as.tokenRequests.map((r) => [r.grant_type, r.refresh_token]),
    ).toEqual([["refresh_token", t.refresh_token]]);
    const kept = (await saved()).tokens!;
    expect(kept.access_token).not.toBe(t.access_token);
    expect(seen.auth).toBe(`Bearer ${kept.access_token}`);
    expect(seen.calls.map((c) => c.name)).toContain("disconnect_connector");
  });

  it("a refused refresh asks to sign in again, opens no browser and calls nothing", async () => {
    const t = await signedIn();
    as.live.delete(t.access_token);
    as.refuseRefresh = true;
    await commandsUnderTest().connectApp();
    expect(window.showWarningMessage).toHaveBeenCalledWith(
      `${DIPPR_SIGN_IN_NEEDED} Sign in again.`,
      DIPPR_SIGN_IN,
    );
    expect(browser.visited).toEqual([]);
    expect(seen.calls).toEqual([]);
    expect((await saved()).tokens).toBeUndefined();
  });

  it("with only an API key, connect says to sign in and never calls Dippr", async () => {
    settings({ dipprMcpUrl: mcpUrl, dipprApiKey: KEY });
    const before = requests;
    await commandsUnderTest().connectApp();
    expect(requests).toBe(before);
    expect(window.showWarningMessage).toHaveBeenCalledWith(
      DIPPR_KEY_ONLY,
      DIPPR_SIGN_IN,
    );
    expect(seen.auth).toBeUndefined();
    expect(seen.calls).toEqual([]);
    expect(browser.visited).toEqual([]);
  });

  it("with only an API key, disconnect says to sign in and never calls Dippr", async () => {
    settings({ dipprMcpUrl: mcpUrl, dipprApiKey: KEY });
    const before = requests;
    await commandsUnderTest().disconnectApp();
    expect(requests).toBe(before);
    expect(window.showWarningMessage).toHaveBeenCalledWith(
      DIPPR_KEY_ONLY,
      DIPPR_SIGN_IN,
    );
    expect(seen.auth).toBeUndefined();
    expect(seen.calls).toEqual([]);
  });

  it("choosing Sign in from the prompt signs in and then connects", async () => {
    (window.showWarningMessage as jest.Mock).mockImplementation(
      async () => DIPPR_SIGN_IN,
    );
    await commandsUnderTest().connectApp();
    expect(browser.visited).toHaveLength(2);
    expect(browser.visited[0]).toContain("/authorize");
    expect(appLinks()).toEqual([`${origin}/connect/start?s=abc`]);
    expect(seen.calls.map((c) => c.name)).toEqual([
      "list_connectors",
      "connect_connector",
    ]);
  });

  describe("in a remote window", () => {
    let listen: jest.SpiedFunction<typeof http.Server.prototype.listen>;
    beforeEach(() => {
      (env as Record<string, unknown>).remoteName = "dev-container";
      listen = jest.spyOn(http.Server.prototype, "listen");
    });
    afterEach(() => {
      delete (env as Record<string, unknown>).remoteName;
      listen.mockRestore();
    });

    it("Sign in says to sign in from a local window, with no listener, browser or request", async () => {
      const before = requests;
      expect(await commandsUnderTest().signIn()).toBe(false);
      expect(errors()).toEqual([DIPPR_REMOTE_WINDOW]);
      expect(listen).not.toHaveBeenCalled();
      expect(browser.visited).toEqual([]);
      expect(requests).toBe(before);
      expect(secrets.data.size).toBe(0);
    });

    it("Connect's sign-in offer says so up front, with no Sign in button", async () => {
      const before = requests;
      await commandsUnderTest().connectApp();
      expect(window.showWarningMessage).toHaveBeenCalledWith(
        `${DIPPR_SIGN_IN_NEEDED} ${DIPPR_REMOTE_WINDOW}`,
      );
      expect(listen).not.toHaveBeenCalled();
      expect(browser.visited).toEqual([]);
      expect(requests).toBe(before);
    });

    it("Disconnect with only an API key says so up front too", async () => {
      settings({ dipprMcpUrl: mcpUrl, dipprApiKey: KEY });
      await commandsUnderTest().disconnectApp();
      expect(window.showWarningMessage).toHaveBeenCalledWith(
        `${DIPPR_KEY_ONLY} ${DIPPR_REMOTE_WINDOW}`,
      );
      expect(listen).not.toHaveBeenCalled();
    });

    it("a person already signed in still connects apps", async () => {
      await signedIn();
      await commandsUnderTest().connectApp();
      expect(seen.calls.map((c) => c.name)).toEqual([
        "list_connectors",
        "connect_connector",
      ]);
    });
  });

  it("in a local window, Sign in starts the loopback listener as before", async () => {
    const listen = jest.spyOn(http.Server.prototype, "listen");
    try {
      expect(await commandsUnderTest().signIn()).toBe(true);
      expect(listen).toHaveBeenCalledWith(0, "127.0.0.1", expect.anything());
    } finally {
      listen.mockRestore();
    }
  });

  it("sign out forgets the tokens", async () => {
    await signedIn();
    await commandsUnderTest().signOut();
    expect(secrets.data.size).toBe(0);
  });
});

describe("Dippr commands in the palette", () => {
  beforeEach(() => {
    delete process.env.DIPPR_MCP_URL;
    (commands.executeCommand as jest.Mock).mockClear();
    (workspace.onDidChangeConfiguration as jest.Mock).mockClear();
  });

  const shown = () =>
    (commands.executeCommand as jest.Mock).mock.calls
      .filter((c) => c[0] === "setContext" && c[1] === DIPPR_CONFIGURED_CONTEXT)
      .map((c) => c[2]);

  it("are shown only once a Dippr URL is set, and follow the setting", () => {
    settings({});
    watchDipprConfigured();
    expect(shown()).toEqual([false]);
    const onChange = (workspace.onDidChangeConfiguration as jest.Mock).mock
      .calls[0][0] as (e: { affectsConfiguration(k: string): boolean }) => void;
    settings({ dipprMcpUrl: mcpUrl });
    onChange({ affectsConfiguration: (k) => k === "dbt.queryLimit" });
    expect(shown()).toEqual([false]);
    onChange({ affectsConfiguration: (k) => k === "dbt.dipprMcpUrl" });
    expect(shown()).toEqual([false, true]);
  });

  it("stay hidden, without throwing, when the settings cannot be read", () => {
    (workspace.getConfiguration as jest.Mock).mockReturnValue(undefined);
    expect(() => watchDipprConfigured()).not.toThrow();
    expect(shown()).toEqual([false]);
  });

  it("count DIPPR_MCP_URL as configured", () => {
    settings({});
    process.env.DIPPR_MCP_URL = mcpUrl;
    watchDipprConfigured();
    expect(shown()).toEqual([true]);
    delete process.env.DIPPR_MCP_URL;
  });
});

describe("Dippr commands in package.json", () => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const pkg = require("../../../package.json") as {
    contributes: {
      commands: { command: string; category?: string }[];
      menus: { commandPalette: { command: string; when?: string }[] };
    };
  };
  const ids = [
    "dbtPowerUser.connectDipprApp",
    "dbtPowerUser.disconnectDipprApp",
    "dbtPowerUser.signInToDippr",
    "dbtPowerUser.signOutOfDippr",
  ];

  it("hide each command from the palette until Dippr is configured", () => {
    // The setting itself shows them before the extension activates, as in a window with no dbt
    // project; the context key adds DIPPR_MCP_URL once it has.
    for (const id of ids) {
      expect(
        pkg.contributes.menus.commandPalette.find((m) => m.command === id)
          ?.when,
      ).toBe(`config.dbt.dipprMcpUrl || ${DIPPR_CONFIGURED_CONTEXT}`);
    }
  });

  it("use the extension's palette category", () => {
    for (const id of ids) {
      expect(
        pkg.contributes.commands.find((c) => c.command === id)?.category,
      ).toBe("Power User for dbt");
    }
  });
});
