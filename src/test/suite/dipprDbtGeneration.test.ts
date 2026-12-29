import {
  AltimateHttpClient,
  NotFoundError,
  RateLimitException,
} from "@altimateai/dbt-integration";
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
import { createHash } from "crypto";
import http from "http";
import type { AddressInfo } from "net";
import { Memento, SecretStorage, window, workspace } from "vscode";
import { AltimateRequest } from "../../altimate";
import {
  clearCachedCredits,
  fetchAndCacheCredits,
  getCachedCredits,
  registerCreditsBroadcaster,
  updateCachedAvailableExecutions,
} from "../../services/creditsService";
import { DipprAppsCommands } from "../../services/dipprAppsService";
import { ConnectError, connectUnary } from "../../services/dipprConnect";
import {
  DBT_GENERATION_TIMEOUT_MS,
  DbtGenerationRouter,
  DIPPR_GENERATION_NEEDS_URL,
  DIPPR_GENERATION_NOT_SIGNED_IN,
  DIPPR_GENERATION_SIGN_IN,
  DipprDbtGeneration,
  DipprGenerationError,
  discoverManagementOrigin,
  explainGenerationError,
  GENERATE_DOCS,
  generationPathOf,
  managementAudience,
} from "../../services/dipprDbtGeneration";
import {
  knownMovedToDippr,
  noteAltimateCredentialsChanged,
  showDipprMigrationNotice,
  workspaceMovedToDippr,
} from "../../services/dipprMigrationNotice";
import { DipprSessions, MCP_AUDIENCE } from "../../services/dipprSignIn";
import { DocGenService } from "../../services/docGenService";

// Two loopback servers: the data plane's MCP server, and the workspace origin (the authorization
// server and the gateway) that its protected-resource metadata names.
let mcp: http.Server;
let mgmt: http.Server;
let mcpOrigin = "";
let mcpUrl = "";
let origin = "";

const fake = {
  // Overrides for the MCP server's protected-resource metadata; null serves a 404.
  prm: undefined as Record<string, unknown> | null | undefined,
  // Overrides for the authorization server metadata.
  asMeta: {} as Record<string, unknown>,
  registrations: [] as Record<string, unknown>[],
  tokenRequests: [] as Record<string, string>[],
  codes: new Map<string, { challenge: string; redirect: string }>(),
  live: new Set<string>(),
  refresh: new Set<string>(),
  minted: 0,
  // An OAuth error code the token endpoint answers every refresh with.
  refreshError: undefined as string | undefined,
  rpcs: [] as { path: string; auth?: string; body: Buffer; type?: string }[],
  // What a procedure answers a call with a live token; set per test.
  answer: {} as Record<string, (res: http.ServerResponse) => void>,
  // Paths that never answer ("hang"), or send headers and then no body ("trickle").
  stall: {} as Record<string, "hang" | "trickle">,
  // Answers held open by a stall, ended after each test.
  held: [] as http.ServerResponse[],
};

/** Holds a stalled path's answer open; true when the request was stalled. */
function stalled(path: string, res: http.ServerResponse): boolean {
  const how = fake.stall[path];
  if (!how) {
    return false;
  }
  fake.held.push(res);
  if (how === "trickle") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.write("{");
  }
  return true;
}

const mint = () => {
  fake.minted += 1;
  const access = `at-${fake.minted}`;
  const refresh = `rt-${fake.minted}`;
  fake.live.add(access);
  fake.refresh.add(refresh);
  return {
    access_token: access,
    token_type: "Bearer",
    expires_in: 3600,
    refresh_token: refresh,
  };
};

const json = (res: http.ServerResponse, status: number, body: unknown) =>
  res
    .writeHead(status, { "Content-Type": "application/json" })
    .end(JSON.stringify(body));

const readBody = (req: http.IncomingMessage) =>
  new Promise<Buffer>((ok) => {
    const parts: Buffer[] = [];
    req.on("data", (c) => parts.push(c));
    req.on("end", () => ok(Buffer.concat(parts)));
  });

async function mgmtHandler(
  req: http.IncomingMessage,
  res: http.ServerResponse,
) {
  const path = new URL(req.url ?? "/", "http://x").pathname;
  if (stalled(path, res)) {
    return;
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
      ...fake.asMeta,
    });
    return;
  }
  // The workspace origin publishes no protected-resource metadata of its own.
  if (path.startsWith("/.well-known/oauth-protected-resource")) {
    res.writeHead(404).end();
    return;
  }
  if (path === "/register") {
    const meta = JSON.parse((await readBody(req)).toString());
    fake.registrations.push(meta);
    json(res, 201, { ...meta, client_id: `cid-${fake.registrations.length}` });
    return;
  }
  if (path === "/token") {
    const form = Object.fromEntries(
      new URLSearchParams((await readBody(req)).toString()),
    );
    fake.tokenRequests.push(form);
    if (form.grant_type === "refresh_token") {
      if (fake.refreshError) {
        json(res, 400, { error: fake.refreshError });
        return;
      }
      if (!fake.refresh.delete(form.refresh_token)) {
        json(res, 400, { error: "invalid_grant" });
        return;
      }
      json(res, 200, mint());
      return;
    }
    const issued = fake.codes.get(form.code);
    const challenge = createHash("sha256")
      .update(form.code_verifier ?? "")
      .digest("base64url");
    if (!issued || issued.challenge !== challenge) {
      json(res, 400, { error: "invalid_grant" });
      return;
    }
    fake.codes.delete(form.code);
    json(res, 200, mint());
    return;
  }
  const body = await readBody(req);
  const auth = req.headers.authorization;
  fake.rpcs.push({ path, auth, body, type: req.headers["content-type"] });
  if (!fake.live.has((auth ?? "").replace(/^Bearer /, ""))) {
    json(res, 401, { code: "unauthenticated", message: "token not valid" });
    return;
  }
  const answer = fake.answer[path];
  if (!answer) {
    json(res, 404, { code: "unimplemented", message: "no such procedure" });
    return;
  }
  answer(res);
}

beforeAll(async () => {
  mgmt = http.createServer((req, res) => void mgmtHandler(req, res));
  await new Promise<void>((r) => mgmt.listen(0, "127.0.0.1", () => r()));
  origin = `http://127.0.0.1:${(mgmt.address() as AddressInfo).port}`;
  mcp = http.createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://x").pathname;
    if (stalled(path, res)) {
      return;
    }
    if (path.startsWith("/.well-known/oauth-protected-resource")) {
      if (fake.prm === null) {
        res.writeHead(404).end();
        return;
      }
      json(res, 200, {
        resource: mcpUrl,
        authorization_servers: [origin],
        scopes_supported: ["query_engines:list", "offline_access"],
        ...fake.prm,
      });
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((r) => mcp.listen(0, "127.0.0.1", () => r()));
  mcpOrigin = `http://127.0.0.1:${(mcp.address() as AddressInfo).port}`;
  mcpUrl = `${mcpOrigin}/mcp`;
});
afterAll(() => {
  fake.held.splice(0).forEach((r) => r.destroy());
  mcp.close();
  mgmt.close();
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
const mgmtSessions = () =>
  new DipprSessions(
    secrets as unknown as SecretStorage,
    managementAudience(origin),
  );

const settings = (values: Record<string, string>) =>
  (workspace.getConfiguration as jest.Mock).mockReturnValue({
    get: (k: string) => values[k],
    has: jest.fn(),
    update: jest.fn(),
  });

// The person's browser at Dippr's sign-in page: approve and return to the loopback.
const visited: string[] = [];
async function fakeBrowser(url: string): Promise<boolean> {
  visited.push(url);
  const u = new URL(url);
  const code = `code-${fake.codes.size + 1}-${Date.now()}`;
  fake.codes.set(code, {
    challenge: u.searchParams.get("code_challenge")!,
    redirect: u.searchParams.get("redirect_uri")!,
  });
  const back = new URL(u.searchParams.get("redirect_uri")!);
  back.searchParams.set("code", code);
  back.searchParams.set("state", u.searchParams.get("state")!);
  await fetch(back);
  return true;
}

let asked: string[] = [];
let agree = true;
// The SaaS backend: who is signed in, and its answer to dippr/migration/destination.
const altimate = {
  instance: "acme",
  destination: (async () => ({ url: null })) as () => Promise<unknown>,
  getInstanceName: () => altimate.instance,
  getAltimateUrl: () => "https://api.example.com",
  fetch: jest.fn(async (endpoint: string): Promise<unknown> => {
    if (endpoint !== "dippr/migration/destination") {
      throw new Error(`unexpected ${endpoint}`);
    }
    return altimate.destination();
  }),
};
const generation = (authTimeoutMs?: number, timeoutMs = 5_000) =>
  new DipprDbtGeneration(
    () => secrets as unknown as SecretStorage,
    altimate as unknown as AltimateRequest,
    {
      authTimeoutMs,
      openBrowser: fakeBrowser,
      askToSignIn: async (message: string) => {
        asked.push(message);
        return agree;
      },
      inRemoteWindow: () => false,
      timeoutMs,
    },
  );

const docsRequest = {
  columns: ["id"],
  dbt_model: {
    model_name: "orders",
    adapter: "snowflake",
    columns: [{ column_name: "id" }],
  },
  gen_model_description: false,
  column_index_count: 1,
  session_id: "s-1",
  is_bulk_gen: false,
} as never;

async function signedIn() {
  const t = mint();
  await mgmtSessions().update(mcpUrl, {
    client: { client_id: "cid-0", issuer: origin } as never,
    tokens: { ...t, issuer: origin } as never,
  });
  return t;
}

const deferred = <T>() => {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
};

async function waitFor(cond: () => boolean) {
  for (let i = 0; i < 300 && !cond(); i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
  expect(cond()).toBe(true);
}

const memento = () =>
  ({
    get: () => undefined,
    update: async () => undefined,
  }) as unknown as Memento;
const telemetry = { sendTelemetryEvent: jest.fn() };

/** tenant-info as the startup notice reads it, for an account that moved. */
const movedTenant = (instance = "acme") =>
  ({
    getInstanceName: () => instance,
    getAltimateUrl: () => "https://api.example.com",
    fetch: jest.fn(async () => ({
      dipprMigrationStatus: "migrated",
      frontendUrl: "https://tenant.app.example.com/",
    })),
  }) as unknown as AltimateRequest;

beforeEach(() => {
  fake.prm = undefined;
  fake.asMeta = {};
  fake.refreshError = undefined;
  fake.registrations = [];
  fake.tokenRequests = [];
  fake.rpcs = [];
  fake.answer = {};
  fake.stall = {};
  fake.held.splice(0).forEach((r) => r.destroy());
  visited.length = 0;
  asked = [];
  agree = true;
  secrets = new MemorySecrets();
  altimate.instance = "acme";
  altimate.destination = async () => ({ url: null });
  altimate.fetch.mockClear();
  delete process.env.DIPPR_MCP_URL;
  settings({ dipprMcpUrl: mcpUrl });
  (window.showWarningMessage as jest.Mock).mockReset();
  (window.showInformationMessage as jest.Mock).mockReset();
});

describe("discoverManagementOrigin", () => {
  it("is the issuer of the authorization server the MCP server names", async () => {
    expect(await discoverManagementOrigin(mcpUrl)).toBe(origin);
  });

  it("refuses an issuer with a path: it is not a workspace origin", async () => {
    fake.asMeta = { issuer: `${origin}/tenant` };
    await expect(discoverManagementOrigin(mcpUrl)).rejects.toThrow(
      /issuer is not a workspace origin/,
    );
  });

  it("refuses an issuer that is not the server it was read from", async () => {
    fake.asMeta = { issuer: "https://elsewhere.example.com" };
    await expect(discoverManagementOrigin(mcpUrl)).rejects.toThrow(
      /not the server it was read from/,
    );
  });

  it("refuses an MCP server without protected-resource metadata", async () => {
    fake.prm = null;
    await expect(discoverManagementOrigin(mcpUrl)).rejects.toThrow(
      DipprGenerationError,
    );
  });

  it("says Dippr could not be reached when nothing answers", async () => {
    // A port that was just free: nothing listens on it.
    const closed = http.createServer();
    await new Promise<void>((r) => closed.listen(0, "127.0.0.1", () => r()));
    const port = (closed.address() as AddressInfo).port;
    await new Promise((r) => closed.close(r));
    await expect(
      discoverManagementOrigin(`http://127.0.0.1:${port}/mcp`),
    ).rejects.toThrow(
      `Could not reach Dippr at http://127.0.0.1:${port} to sign in (ECONNREFUSED). Check your network, proxy or certificates.`,
    );
  });

  it("names a TLS failure instead of a missing authorization server", async () => {
    // undici's shape for an untrusted certificate: TypeError "fetch failed", the code on cause.
    const tls = (async () => {
      throw Object.assign(new TypeError("fetch failed"), {
        cause: Object.assign(new Error("self-signed certificate in chain"), {
          code: "SELF_SIGNED_CERT_IN_CHAIN",
        }),
      });
    }) as unknown as typeof fetch;
    await expect(
      discoverManagementOrigin("https://acme.mcp.example.test/mcp", tls),
    ).rejects.toThrow(
      "Could not reach Dippr at https://acme.mcp.example.test to sign in (SELF_SIGNED_CERT_IN_CHAIN). Check your network, proxy or certificates.",
    );
  });
});

describe("DipprDbtGeneration sign-in", () => {
  beforeEach(() => {
    fake.answer[GENERATE_DOCS] = (res) =>
      json(res, 200, {
        result: {
          column_descriptions: [
            { column_name: "id", column_description: "Key" },
          ],
        },
      });
  });

  it("asks once, then signs in for the workspace origin with dbt:generate and calls the RPC", async () => {
    const result = await generation().generateDocs(docsRequest);

    expect(result).toEqual({
      column_descriptions: [{ column_name: "id", column_description: "Key" }],
    });
    expect(asked).toEqual([DIPPR_GENERATION_SIGN_IN]);
    // Its own registration, for the scope the MCP registration does not carry.
    expect(fake.registrations).toHaveLength(1);
    expect(fake.registrations[0].scope).toBe("dbt:generate offline_access");
    const authorize = new URL(visited[0]);
    expect(authorize.origin + authorize.pathname).toBe(`${origin}/authorize`);
    expect(authorize.searchParams.get("scope")).toBe(
      "dbt:generate offline_access",
    );
    expect(new URL(authorize.searchParams.get("resource")!).origin).toBe(
      origin,
    );
    const code = fake.tokenRequests.find(
      (t) => t.grant_type === "authorization_code",
    )!;
    expect(new URL(code.resource).origin).toBe(origin);
    // The request is the backend's body, unchanged, under `request`.
    const rpc = fake.rpcs.find((r) => r.path === GENERATE_DOCS)!;
    expect(JSON.parse(rpc.body.toString())).toEqual({ request: docsRequest });
    expect(rpc.type).toBe("application/json");
    expect(rpc.auth).toMatch(/^Bearer at-/);
  });

  it("keeps the management sign-in apart from the MCP sign-in", async () => {
    await generation().generateDocs(docsRequest);
    const keys = [...secrets.data.keys()];
    expect(keys).toEqual([`dippr.oauth.management:${mcpOrigin}`]);
    expect(
      await new DipprSessions(
        secrets as unknown as SecretStorage,
        MCP_AUDIENCE,
      ).signedIn(mcpUrl),
    ).toBe(false);
  });

  it("does not ask again once signed in", async () => {
    const g = generation();
    await g.generateDocs(docsRequest);
    await g.generateDocs(docsRequest);
    expect(asked).toHaveLength(1);
    expect(visited).toHaveLength(1);
  });

  it("shares one sign-in between parallel requests", async () => {
    const g = generation();
    await Promise.all([1, 2, 3].map(() => g.generateDocs(docsRequest)));
    expect(asked).toHaveLength(1);
    expect(visited).toHaveLength(1);
  });

  it("refreshes a refused token with the workspace origin as resource, then retries", async () => {
    const t = await signedIn();
    fake.live.delete(t.access_token);
    await generation().generateDocs(docsRequest);
    const refresh = fake.tokenRequests.find(
      (r) => r.grant_type === "refresh_token",
    )!;
    expect(refresh.refresh_token).toBe(t.refresh_token);
    expect(new URL(refresh.resource).origin).toBe(origin);
    expect(asked).toEqual([]);
    expect(fake.rpcs.filter((r) => r.path === GENERATE_DOCS)).toHaveLength(2);
  });

  it("says sign-in is needed when the person declines", async () => {
    agree = false;
    await expect(generation().generateDocs(docsRequest)).rejects.toThrow(
      DIPPR_GENERATION_NOT_SIGNED_IN,
    );
    expect(fake.rpcs.filter((r) => r.path === GENERATE_DOCS)).toHaveLength(0);
  });

  it("is signed out with the rest of Dippr", async () => {
    await signedIn();
    await new DipprAppsCommands(
      () => secrets as unknown as SecretStorage,
    ).signOut();
    expect(await mgmtSessions().signedIn(mcpUrl)).toBe(false);
  });

  it("signing out clears the docs sign-in even when the apps sign-in cannot be cleared", async () => {
    await signedIn();
    const appsKey = `dippr.oauth:${mcpOrigin}`;
    secrets.data.set(appsKey, "{}");
    const remove = secrets.delete;
    secrets.delete = async (k: string) => {
      if (k === appsKey) {
        throw new Error("keychain locked");
      }
      await remove(k);
    };
    await expect(
      new DipprAppsCommands(
        () => secrets as unknown as SecretStorage,
      ).signOut(),
    ).rejects.toThrow("keychain locked");
    expect(await mgmtSessions().signedIn(mcpUrl)).toBe(false);
  });

  it("a saved sign-in from another authorization server is discarded before any call", async () => {
    const t = mint();
    const elsewhere = "https://other.example.com";
    await mgmtSessions().update(mcpUrl, {
      client: { client_id: "cid-x", issuer: elsewhere } as never,
      tokens: { ...t, issuer: elsewhere } as never,
    });
    await generation().generateDocs(docsRequest);
    expect(
      fake.rpcs.filter((r) => r.path === GENERATE_DOCS).map((r) => r.auth),
    ).not.toContain(`Bearer ${t.access_token}`);
    expect(
      fake.tokenRequests.filter((r) => r.grant_type === "refresh_token"),
    ).toHaveLength(0);
    expect(asked).toEqual([DIPPR_GENERATION_SIGN_IN]);
    // Signed in again, with a registration of its own at this server.
    expect(fake.registrations).toHaveLength(1);
    const saved = await mgmtSessions().load(mcpUrl);
    expect((saved.tokens as { issuer?: string }).issuer).toBe(origin);
  });

  it("a sign-in for another workspace does not wait on this one's", async () => {
    const gate = deferred<void>();
    const g = new DipprDbtGeneration(
      () => secrets as unknown as SecretStorage,
      altimate as unknown as AltimateRequest,
      {
        openBrowser: fakeBrowser,
        askToSignIn: async (message: string) => {
          asked.push(message);
          await gate.promise;
          return true;
        },
        inRemoteWindow: () => false,
        timeoutMs: 5_000,
      },
    );
    // The first goes to the MCP address set; the second, once it is cleared, to the one Altimate names.
    const first = g.generateDocs(docsRequest);
    await waitFor(() => asked.length === 1);
    settings({});
    altimate.destination = async () => ({ url: origin });
    const second = g.generateDocs(docsRequest);
    await waitFor(() => asked.length === 2);
    gate.resolve();
    await Promise.all([first, second]);
    expect([...secrets.data.keys()].sort()).toEqual(
      [
        `dippr.oauth.management:${mcpOrigin}`,
        `dippr.oauth.management:${origin}`,
      ].sort(),
    );
  });

  it("a refresh the server turns down (invalid_scope) signs in again", async () => {
    const t = await signedIn();
    fake.live.delete(t.access_token);
    fake.refreshError = "invalid_scope";
    expect(await generation().generateDocs(docsRequest)).toEqual({
      column_descriptions: [{ column_name: "id", column_description: "Key" }],
    });
    expect(asked).toEqual([DIPPR_GENERATION_SIGN_IN]);
    expect(visited).toHaveLength(1);
  });

  it("never sends the refresh token to a token endpoint that is not https", async () => {
    const t = await signedIn();
    fake.live.delete(t.access_token);
    fake.asMeta = { token_endpoint: "http://dippr.example.com/token" };
    await expect(generation().generateDocs(docsRequest)).rejects.toThrow(
      "Dippr's sign-in server must use https, so nothing was sent to http://dippr.example.com.",
    );
    expect(fake.tokenRequests).toHaveLength(0);
    expect(asked).toEqual([]);
    expect(visited).toEqual([]);
  });

  it("never sends an authorization code to a token endpoint that is not https", async () => {
    fake.asMeta = { token_endpoint: "http://dippr.example.com/token" };
    await expect(generation().generateDocs(docsRequest)).rejects.toThrow(
      "Dippr's sign-in server must use https, so nothing was sent to http://dippr.example.com.",
    );
    expect(fake.tokenRequests).toHaveLength(0);
  });
});

describe("DipprDbtGeneration finds the Dippr workspace from Altimate", () => {
  beforeEach(() => {
    settings({});
    fake.answer[GENERATE_DOCS] = (res) => json(res, 200, { result: {} });
  });

  it("signs in to the workspace Altimate names, with nothing set", async () => {
    altimate.destination = async () => ({ url: `${origin}/` });
    const g = generation();
    expect(await g.generateDocs(docsRequest)).toEqual({});
    expect(altimate.fetch).toHaveBeenCalledWith(
      "dippr/migration/destination",
      { method: "GET" },
      expect.any(Number),
    );
    expect(asked).toEqual([DIPPR_GENERATION_SIGN_IN]);
    expect([...secrets.data.keys()]).toEqual([
      `dippr.oauth.management:${origin}`,
    ]);
    const authorize = new URL(visited[0]);
    expect(authorize.origin).toBe(origin);
    expect(new URL(authorize.searchParams.get("resource")!).origin).toBe(
      origin,
    );
    // Asked once per account and credentials.
    await g.generateDocs(docsRequest);
    expect(altimate.fetch).toHaveBeenCalledTimes(1);
    noteAltimateCredentialsChanged();
    await g.generateDocs(docsRequest);
    expect(altimate.fetch).toHaveBeenCalledTimes(2);
  });

  it("dbt.dipprMcpUrl overrides it", async () => {
    settings({ dipprMcpUrl: mcpUrl });
    altimate.destination = async () => ({
      url: "https://elsewhere.example.com",
    });
    await generation().generateDocs(docsRequest);
    expect(altimate.fetch).not.toHaveBeenCalled();
    expect([...secrets.data.keys()]).toEqual([
      `dippr.oauth.management:${mcpOrigin}`,
    ]);
  });

  it.each([
    ["names no workspace", async () => ({ url: null })],
    [
      "has no such endpoint",
      async () => {
        throw new NotFoundError("Resource Not found");
      },
    ],
    ["names a plain-http workspace", async () => ({ url: "http://a.app.x" })],
  ])("asks to set dbt.dipprMcpUrl when Altimate %s", async (_why, answer) => {
    altimate.destination = answer;
    await expect(generation().generateDocs(docsRequest)).rejects.toThrow(
      DIPPR_GENERATION_NEEDS_URL,
    );
    expect(fake.rpcs).toHaveLength(0);
    expect(asked).toEqual([]);
  });

  it("a failed lookup is said, and tried again next time", async () => {
    altimate.destination = async () => {
      throw new Error("socket hang up");
    };
    const g = generation();
    await expect(g.generateDocs(docsRequest)).rejects.toThrow(
      "Could not ask Altimate which Dippr workspace is yours (socket hang up).",
    );
    altimate.destination = async () => ({ url: origin });
    expect(await g.generateDocs(docsRequest)).toEqual({});
    expect(altimate.fetch).toHaveBeenCalledTimes(2);
  });

  it("an answer for an account that changed during the lookup is not used", async () => {
    altimate.destination = async () => {
      altimate.instance = "other";
      return { url: origin };
    };
    await expect(generation().generateDocs(docsRequest)).rejects.toThrow(
      /sign-in changed/,
    );
    expect(asked).toEqual([]);
  });
});

describe("DipprDbtGeneration timeout", () => {
  it("waits longer than Dippr's own bounds (150 s backend, 170 s agents)", () => {
    expect(DBT_GENERATION_TIMEOUT_MS).toBe(180_000);
    const timedOut = Object.assign(new Error("aborted"), {
      name: "TimeoutError",
    });
    expect(explainGenerationError(timedOut, "docs", origin).message).toBe(
      `Dippr at ${origin} did not finish generating dbt docs within 180 s. Try again.`,
    );
  });

  it("says how long it waited for an RPC that never answers", async () => {
    await signedIn();
    fake.stall[GENERATE_DOCS] = "hang";
    await expect(
      generation(undefined, 300).generateDocs(docsRequest),
    ).rejects.toThrow(
      `Dippr at ${origin} did not finish generating dbt docs within 1 s. Try again.`,
    );
  });
});

describe("DipprDbtGeneration parallel refresh", () => {
  beforeEach(() => {
    fake.answer[GENERATE_DOCS] = (res) => json(res, 200, { result: {} });
  });
  const refreshes = () =>
    fake.tokenRequests.filter((t) => t.grant_type === "refresh_token");

  it("parallel requests with a refused token share one refresh, and all succeed", async () => {
    const t = await signedIn();
    fake.live.delete(t.access_token);
    const g = generation();
    const results = await Promise.all(
      [1, 2, 3, 4, 5].map(() => g.generateDocs(docsRequest)),
    );
    expect(results).toEqual([{}, {}, {}, {}, {}]);
    expect(refreshes()).toHaveLength(1);
    expect(asked).toEqual([]);
    const retried = fake.rpcs.filter(
      (r) => r.path === GENERATE_DOCS && r.auth !== `Bearer ${t.access_token}`,
    );
    expect(new Set(retried.map((r) => r.auth)).size).toBe(1);
  });

  it("a failed refresh fails every waiting request with the same sign-in error", async () => {
    const t = await signedIn();
    fake.live.delete(t.access_token);
    fake.refresh.delete(t.refresh_token);
    agree = false;
    const g = generation();
    const results = await Promise.allSettled(
      [1, 2, 3].map(() => g.generateDocs(docsRequest)),
    );
    expect(results.map((r) => r.status)).toEqual([
      "rejected",
      "rejected",
      "rejected",
    ]);
    for (const r of results) {
      expect((r as PromiseRejectedResult).reason.message).toBe(
        DIPPR_GENERATION_NOT_SIGNED_IN,
      );
    }
    expect(refreshes()).toHaveLength(1);
    expect(asked).toHaveLength(1);
  });
});

describe("DipprDbtGeneration bounded sign-in traffic", () => {
  const BOUND_MS = 300;
  const within = async (p: Promise<unknown>, pattern: RegExp) => {
    const started = Date.now();
    await expect(p).rejects.toThrow(pattern);
    expect(Date.now() - started).toBeLessThan(BOUND_MS + 2_000);
  };

  it("a protected-resource metadata endpoint that never answers fails within the bound", async () => {
    fake.stall["/.well-known/oauth-protected-resource/mcp"] = "hang";
    fake.stall["/.well-known/oauth-protected-resource"] = "hang";
    await within(
      generation(BOUND_MS).generateDocs(docsRequest),
      /sign-in metadata did not arrive within 1 s/,
    );
  });

  it("authorization server metadata whose body never finishes fails within the bound", async () => {
    fake.stall["/.well-known/oauth-authorization-server"] = "trickle";
    await within(
      discoverManagementOrigin(mcpUrl, undefined, BOUND_MS),
      /did not arrive within 1 s/,
    );
  });

  it("a token endpoint that never answers a refresh fails within the bound", async () => {
    fake.answer[GENERATE_DOCS] = (res) => json(res, 200, { result: {} });
    const t = await signedIn();
    fake.live.delete(t.access_token);
    const g = generation(BOUND_MS);
    // Discovery for the origin first, then the token endpoint stalls.
    fake.stall["/token"] = "hang";
    await within(
      g.generateDocs(docsRequest),
      /did not renew your sign-in within 1 s/,
    );
  });
});

describe("DipprDbtGeneration errors", () => {
  const refuse = (code: string, message: string, status = 400) => {
    fake.answer[GENERATE_DOCS] = (res) => json(res, status, { code, message });
  };

  beforeEach(async () => {
    await signedIn();
  });

  it("out of credits (failed_precondition) passes Dippr's sentence on", async () => {
    refuse(
      "failed_precondition",
      "This workspace has used all its credits, so nothing new can start.",
    );
    await expect(generation().generateDocs(docsRequest)).rejects.toThrow(
      "Dippr could not generate dbt docs: This workspace has used all its credits, so nothing new can start.",
    );
  });

  it("not set up (unavailable) passes Dippr's sentence on", async () => {
    refuse(
      "unavailable",
      "dbt docs and test generation is not configured for this deployment",
      503,
    );
    await expect(generation().generateDocs(docsRequest)).rejects.toThrow(
      "Dippr could not generate dbt docs: dbt docs and test generation is not configured for this deployment.",
    );
  });

  it("a rate limit (resource_exhausted) is a RateLimitException the docs flow retries", async () => {
    refuse("resource_exhausted", "too many dbt generation requests", 429);
    const e = await generation()
      .generateDocs(docsRequest)
      .catch((x: unknown) => x);
    expect(e).toBeInstanceOf(RateLimitException);
    expect((e as RateLimitException).retryAfter).toBeGreaterThan(0);
  });

  it("a bare 429 without a Connect body is a rate limit too", async () => {
    fake.answer[GENERATE_DOCS] = (res) =>
      res.writeHead(429, { "Content-Type": "text/plain" }).end("slow down");
    const e = await generation()
      .generateDocs(docsRequest)
      .catch((x: unknown) => x);
    expect(e).toBeInstanceOf(RateLimitException);
  });

  it("permission_denied says to ask an admin", async () => {
    refuse("permission_denied", "not allowed", 403);
    await expect(generation().generateDocs(docsRequest)).rejects.toThrow(
      /did not let you generate dbt docs: not allowed\. Ask a Dippr workspace admin/,
    );
  });

  it("an older Dippr without the RPC (unimplemented)", async () => {
    await expect(generation().generateDocs(docsRequest)).rejects.toThrow(
      /cannot generate dbt docs yet/,
    );
  });
});

describe("Connect unary", () => {
  it("maps a non-Connect HTTP failure to its code", async () => {
    const fetchFn = (async () =>
      new Response("bad gateway", { status: 502 })) as unknown as typeof fetch;
    await expect(
      connectUnary(
        {
          origin,
          procedure: GENERATE_DOCS,
          token: "t",
          timeoutMs: 1000,
          fetchFn,
        },
        {},
      ),
    ).rejects.toMatchObject({ code: "unavailable" });
  });

  const failWith = (status: number, body: string) =>
    connectUnary(
      {
        origin,
        procedure: GENERATE_DOCS,
        token: "t",
        timeoutMs: 1000,
        fetchFn: (async () =>
          new Response(body, { status })) as unknown as typeof fetch,
      },
      {},
    ).catch((x: unknown) => x);

  it("maps a bare 429 to resource_exhausted, a rate limit", async () => {
    expect(await failWith(429, "Too Many Requests")).toMatchObject({
      code: "resource_exhausted",
    });
  });

  it("a 429 with a Connect body keeps the body's code", async () => {
    expect(
      await failWith(
        429,
        JSON.stringify({ code: "unavailable", message: "x" }),
      ),
    ).toMatchObject({ code: "unavailable" });
  });

  it.each([502, 503, 504])("maps a bare %i to unavailable", async (status) => {
    expect(await failWith(status, "gateway")).toMatchObject({
      code: "unavailable",
    });
  });

  it("keeps a Connect error body's code and message", async () => {
    const fetchFn = (async () =>
      new Response(
        JSON.stringify({ code: "failed_precondition", message: "no credits" }),
        {
          status: 400,
        },
      )) as unknown as typeof fetch;
    const e = await connectUnary(
      {
        origin,
        procedure: GENERATE_DOCS,
        token: "t",
        timeoutMs: 1000,
        fetchFn,
      },
      {},
    ).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(ConnectError);
    expect(e).toMatchObject({
      code: "failed_precondition",
      message: "no credits",
    });
  });
});

describe("DbtGenerationRouter", () => {
  const request = (status: unknown, fails = false) => {
    const fetchMock = jest.fn(async () => {
      if (fails) {
        throw new Error("down");
      }
      return { dipprMigrationStatus: status };
    });
    return {
      getInstanceName: () => "acme",
      getAltimateUrl: () => "https://api.example.com",
      fetch: fetchMock,
      generateModelDocsV2: jest.fn(async () => ({ from: "backend" })),
      throwIfLocalMode: jest.fn(),
    };
  };
  const dippr = {
    generateDocs: jest.fn(async () => ({ from: "dippr" })),
  };
  const terminal = { debug: jest.fn() };
  const router = (r: ReturnType<typeof request>) =>
    new DbtGenerationRouter(
      r as unknown as AltimateRequest,
      dippr as unknown as DipprDbtGeneration,
      terminal as never,
    );

  beforeEach(() => {
    noteAltimateCredentialsChanged();
    dippr.generateDocs.mockClear();
  });

  it("a moved workspace generates in Dippr", async () => {
    const r = request("migrated");
    const g = router(r);
    const dipprAnswer = { result: { from: "dippr" }, path: "dippr" };
    expect(await g.generateDocs(docsRequest)).toEqual(dipprAnswer);
    expect(await g.generateDocs(docsRequest)).toEqual(dipprAnswer);
    expect(dippr.generateDocs).toHaveBeenCalledWith(docsRequest);
    expect(r.generateModelDocsV2).not.toHaveBeenCalled();
    // tenant-info is read once: a moved workspace stays moved.
    expect(r.fetch).toHaveBeenCalledTimes(1);
  });

  it.each(["not_started", "running", "failed"])(
    "a workspace %s keeps the backend endpoints",
    async (status) => {
      const r = request(status);
      const g = router(r);
      expect(await g.generateDocs(docsRequest)).toEqual({
        result: { from: "backend" },
        path: "backend",
      });
      expect(r.generateModelDocsV2).toHaveBeenCalledWith(docsRequest);
      expect(dippr.generateDocs).not.toHaveBeenCalled();
    },
  );

  it("a failure carries the service it came from", async () => {
    const boom = new Error("dippr down");
    dippr.generateDocs.mockRejectedValueOnce(boom as never);
    await expect(
      router(request("migrated")).generateDocs(docsRequest),
    ).rejects.toBe(boom);
    expect(generationPathOf(boom)).toBe("dippr");
    expect(generationPathOf(new Error("never routed"))).toBe("unattempted");
  });

  it("each answer names its own service, whatever ran meanwhile", async () => {
    const slow = deferred<unknown>();
    const backend = request("not_started");
    backend.generateModelDocsV2.mockImplementationOnce(
      () => slow.promise as never,
    );
    const first = router(backend).generateDocs(docsRequest);
    await waitFor(() => backend.generateModelDocsV2.mock.calls.length === 1);
    // Another account, moved, generates in Dippr while the first waits.
    noteAltimateCredentialsChanged();
    const moved = request("migrated");
    expect((await router(moved).generateDocs(docsRequest)).path).toBe("dippr");
    slow.resolve({ from: "backend" });
    expect((await first).path).toBe("backend");
  });

  it("an unreadable tenant-info keeps the backend", async () => {
    const r = request(undefined, true);
    expect(await router(r).generateDocs(docsRequest)).toEqual({
      result: { from: "backend" },
      path: "backend",
    });
  });

  it("a change of account reads tenant-info again", async () => {
    const r = request("migrated");
    expect(await workspaceMovedToDippr(r as unknown as AltimateRequest)).toBe(
      true,
    );
    noteAltimateCredentialsChanged();
    await workspaceMovedToDippr(r as unknown as AltimateRequest);
    expect(r.fetch).toHaveBeenCalledTimes(2);
  });
});

describe("credit-only backend calls", () => {
  const altimate = (status: string) => {
    const calls: string[] = [];
    const http = {
      getAltimateUrl: () => "https://api.example.com",
      throwIfLocalMode: jest.fn(),
      fetch: jest.fn(async (endpoint: string) => {
        calls.push(endpoint);
        return endpoint === "auth/tenant-info"
          ? { dipprMigrationStatus: status }
          : { ok: true };
      }),
    };
    const config = { getAltimateInstanceName: () => "acme" };
    const request = new AltimateRequest(
      { debug: jest.fn() } as never,
      config as never,
      http as never,
    );
    return { request, calls };
  };

  beforeEach(() => noteAltimateCredentialsChanged());

  it("a moved workspace sends neither bulk_test_gen nor bulk-docs-prop-credits", async () => {
    const { request, calls } = altimate("migrated");
    expect(await request.trackBulkTestGen("s-1")).toEqual({ ok: true });
    expect(
      await request.bulkDocsPropCredit({ num_columns: 3, session_id: "s-2" }),
    ).toEqual({ ok: true });
    expect(calls).toEqual(["auth/tenant-info"]);
  });

  it("any other workspace sends both, as before", async () => {
    const { request, calls } = altimate("not_started");
    await request.trackBulkTestGen("s-1");
    await request.bulkDocsPropCredit({ num_columns: 3, session_id: "s-2" });
    expect(calls).toEqual([
      "auth/tenant-info",
      "dbt/v2/bulk_test_gen",
      "dbt/v4/bulk-docs-prop-credits",
    ]);
  });
});

describe("SaaS credits for a moved workspace", () => {
  const altimate = (status: string) => {
    const calls: string[] = [];
    const request = {
      getInstanceName: () => "acme",
      getAltimateUrl: () => "https://api.example.com",
      fetch: jest.fn(async (endpoint: string) => {
        calls.push(endpoint);
        return endpoint === "auth/tenant-info"
          ? { dipprMigrationStatus: status }
          : { total_available_executions: 42, total_executions: 100 };
      }),
    };
    return { request: request as unknown as AltimateRequest, calls };
  };
  let seen: (number | null)[];
  let unregister: () => void;

  beforeEach(() => {
    noteAltimateCredentialsChanged();
    clearCachedCredits();
    seen = [];
    unregister = registerCreditsBroadcaster((v) => seen.push(v));
  });
  afterEach(() => unregister());

  it("a moved workspace shows no credits badge, from the fetch or the header", async () => {
    const { request, calls } = altimate("migrated");
    expect(await fetchAndCacheCredits(request)).toBeNull();
    expect(calls).toEqual(["auth/tenant-info"]);
    expect(getCachedCredits()).toBeNull();
    expect(seen).toEqual([null]);
    updateCachedAvailableExecutions(0);
    expect(getCachedCredits()).toBeNull();
    expect(seen).toEqual([null]);
  });

  it("learning the move some other way clears the balance", async () => {
    const { request } = altimate("not_started");
    await fetchAndCacheCredits(request);
    // The startup notice reads tenant-info itself and finds the workspace moved.
    await showDipprMigrationNotice(movedTenant(), memento(), telemetry);
    expect(getCachedCredits()).toBeNull();
    expect(seen).toEqual([42, null]);
  });

  it("a credits answer that lands after the move is known is not shown", async () => {
    const late = deferred<unknown>();
    const request = {
      getInstanceName: () => "acme",
      getAltimateUrl: () => "https://api.example.com",
      fetch: jest.fn(async (endpoint: string) =>
        endpoint === "auth/tenant-info"
          ? { dipprMigrationStatus: "not_started" }
          : late.promise,
      ),
    } as unknown as AltimateRequest;
    const pending = fetchAndCacheCredits(request);
    await waitFor(() => (request.fetch as jest.Mock).mock.calls.length === 2);
    await showDipprMigrationNotice(movedTenant(), memento(), telemetry);
    late.resolve({ total_available_executions: 42 });
    expect(await pending).toBeNull();
    expect(getCachedCredits()).toBeNull();
    expect(seen).toEqual([null]);
  });

  it("a credits answer for credentials since replaced is not shown", async () => {
    const late = deferred<unknown>();
    const request = {
      getInstanceName: () => "acme",
      getAltimateUrl: () => "https://api.example.com",
      fetch: jest.fn(async (endpoint: string) =>
        endpoint === "auth/tenant-info"
          ? { dipprMigrationStatus: "not_started" }
          : late.promise,
      ),
    } as unknown as AltimateRequest;
    const pending = fetchAndCacheCredits(request);
    await waitFor(() => (request.fetch as jest.Mock).mock.calls.length === 2);
    noteAltimateCredentialsChanged();
    late.resolve({ total_available_executions: 42 });
    expect(await pending).toBeNull();
    expect(getCachedCredits()).toBeNull();
    expect(seen).toEqual([]);
  });

  it("any other workspace shows its SaaS credits, as before", async () => {
    const { request, calls } = altimate("not_started");
    expect((await fetchAndCacheCredits(request))?.available_executions).toBe(
      42,
    );
    expect(calls).toEqual(["auth/tenant-info", "payment/credits"]);
    updateCachedAvailableExecutions(41);
    expect(getCachedCredits()?.available_executions).toBe(41);
    expect(seen).toEqual([42, 41]);
  });
});

describe("DbtGenerationRouter in local mode", () => {
  let localMode: boolean;
  let networkCalls: number;
  const config = {
    getIsLocalMode: () => localMode,
    getAltimateInstanceName: () => "acme",
    getAltimateAiKey: () => "key",
    getAltimateUrl: () => "https://api.example.com",
  };
  const terminal = { debug: jest.fn(), info: jest.fn(), error: jest.fn() };
  const http = new AltimateHttpClient(terminal as never, config as never);
  const dippr = { generateDocs: jest.fn(async () => ({ from: "dippr" })) };
  let fetchSpy: ReturnType<typeof jest.spyOn>;
  let globalFetch: ReturnType<typeof jest.spyOn>;
  const request = () =>
    new AltimateRequest(terminal as never, config as never, http);
  const router = (r: AltimateRequest) =>
    new DbtGenerationRouter(
      r,
      dippr as unknown as DipprDbtGeneration,
      terminal as never,
    );

  beforeEach(async () => {
    noteAltimateCredentialsChanged();
    localMode = false;
    networkCalls = 0;
    dippr.generateDocs.mockClear();
    fetchSpy = jest.spyOn(http, "fetch").mockImplementation((async (
      endpoint: string,
    ) => {
      networkCalls += 1;
      return endpoint === "auth/tenant-info"
        ? { dipprMigrationStatus: "migrated" }
        : { from: "backend" };
    }) as never);
    globalFetch = jest
      .spyOn(globalThis, "fetch")
      .mockImplementation((async () => {
        networkCalls += 1;
        throw new Error("no network in this test");
      }) as never);
  });
  afterEach(() => {
    fetchSpy.mockRestore();
    globalFetch.mockRestore();
  });

  it("refuses with the local-mode error and calls nothing, even for a workspace known to have moved", async () => {
    const r = request();
    expect(await workspaceMovedToDippr(r)).toBe(true);
    networkCalls = 0;
    localMode = true;
    const refused = await router(r)
      .generateDocs(docsRequest)
      .catch((x: unknown) => x);
    expect((refused as Error).message).toBe(
      "Cannot use dbt/v2 in local mode. Please switch to cloud mode in settings.",
    );
    expect(generationPathOf(refused)).toBe("unattempted");
    expect(networkCalls).toBe(0);
    expect(dippr.generateDocs).not.toHaveBeenCalled();
  });

  it("refuses before reading tenant-info when nothing is known yet", async () => {
    localMode = true;
    await expect(router(request()).generateDocs(docsRequest)).rejects.toThrow(
      /in local mode/,
    );
    expect(networkCalls).toBe(0);
  });

  it("with local mode off a moved workspace still goes to Dippr", async () => {
    expect(await router(request()).generateDocs(docsRequest)).toEqual({
      result: { from: "dippr" },
      path: "dippr",
    });
    expect(dippr.generateDocs).toHaveBeenCalledWith(docsRequest);
  });
});

describe("workspaceMovedToDippr lookups", () => {
  const account = (fetchFn: (endpoint: string) => Promise<unknown>) => ({
    instance: "acme",
    getInstanceName() {
      return this.instance;
    },
    getAltimateUrl: () => "https://api.example.com",
    fetch: jest.fn(fetchFn),
  });

  beforeEach(() => noteAltimateCredentialsChanged());

  it("reads tenant-info once for concurrent lookups", async () => {
    const answer = deferred<unknown>();
    const r = account(() => answer.promise);
    const both = Promise.all([
      workspaceMovedToDippr(r as unknown as AltimateRequest),
      workspaceMovedToDippr(r as unknown as AltimateRequest),
    ]);
    answer.resolve({ dipprMigrationStatus: "migrated" });
    expect(await both).toEqual([true, true]);
    expect(r.fetch).toHaveBeenCalledTimes(1);
  });

  it("an older not-moved answer does not undo a moved one", async () => {
    const older = deferred<unknown>();
    const r = account(() => older.promise);
    const lookup = workspaceMovedToDippr(r as unknown as AltimateRequest);
    await showDipprMigrationNotice(movedTenant(), memento(), telemetry);
    expect(knownMovedToDippr()).toBe(true);
    older.resolve({ dipprMigrationStatus: "not_started" });
    expect(await lookup).toBe(true);
    expect(knownMovedToDippr()).toBe(true);
  });

  it("answers for the account signed in when the lookup ends", async () => {
    const r = account(async () => {
      if (r.instance === "acme") {
        r.instance = "beta";
        noteAltimateCredentialsChanged();
        return { dipprMigrationStatus: "migrated" };
      }
      return { dipprMigrationStatus: "not_started" };
    });
    expect(await workspaceMovedToDippr(r as unknown as AltimateRequest)).toBe(
      false,
    );
    expect(r.fetch).toHaveBeenCalledTimes(2);
    expect(knownMovedToDippr()).toBe(false);
  });

  it("logs a lookup that failed", async () => {
    const r = account(async () => {
      throw new Error("tenant-info down");
    });
    const log = { debug: jest.fn() };
    expect(
      await workspaceMovedToDippr(r as unknown as AltimateRequest, log),
    ).toBe(false);
    expect(log.debug).toHaveBeenCalledWith(
      "dipprMigration",
      expect.stringContaining("tenant-info down"),
    );
  });
});

describe("DocGenService column request after a rate limit", () => {
  const service = (generateDocs: jest.Mock) =>
    new DocGenService(
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      { debug: jest.fn() } as never,
      {} as never,
      { generateDocs } as never,
    );
  const ask = (svc: DocGenService) =>
    (
      svc as unknown as {
        generateDocsForColumn: (...args: unknown[]) => Promise<unknown>;
      }
    ).generateDocsForColumn(
      { name: "orders" },
      "select 1",
      "snowflake",
      { columns: [] },
      ["id"],
    );

  it("fails when the retry fails, instead of never settling", async () => {
    const generateDocs = jest
      .fn()
      .mockRejectedValueOnce(new RateLimitException("busy", 1) as never)
      .mockRejectedValueOnce(new Error("still down") as never);
    await expect(ask(service(generateDocs))).rejects.toThrow("still down");
    expect(generateDocs).toHaveBeenCalledTimes(2);
  });

  it("answers with the retry's answer", async () => {
    const answer = { result: {}, path: "dippr" };
    const generateDocs = jest
      .fn()
      .mockRejectedValueOnce(new RateLimitException("busy", 1) as never)
      .mockResolvedValueOnce(answer as never);
    expect(await ask(service(generateDocs))).toBe(answer);
  });
});
