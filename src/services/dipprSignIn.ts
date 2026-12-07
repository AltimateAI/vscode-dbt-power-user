// Signing a person in to their Dippr workspace (AI-11861). Dippr connects, disconnects and withdraws
// apps only for a person signed in with Dippr OAuth; an `alt_` API key acts as its own service user
// and is refused. Dippr's MCP server is a standard MCP OAuth resource (protected-resource metadata,
// authorization server metadata, dynamic client registration, PKCE), so the MCP SDK's `auth()` runs
// the flow and refreshes tokens. This file supplies the parts the SDK leaves to the client: where the
// tokens live (VS Code SecretStorage, per Dippr origin) and the loopback redirect the browser returns to.
import {
  auth,
  OAuthClientProvider,
} from "@modelcontextprotocol/sdk/client/auth.js";
import type {
  OAuthClientInformationMixed,
  OAuthClientMetadata,
  OAuthTokens,
} from "@modelcontextprotocol/sdk/shared/auth.js";
import { randomBytes } from "crypto";
import http from "http";
import type { AddressInfo } from "net";
import type { CancellationToken, SecretStorage } from "vscode";

const LOOPBACK = "127.0.0.1";
const CALLBACK_PATH = "/callback";
// Registered without a port: Dippr's authorization server matches a loopback redirect on any port
// (RFC 8252 §7.3), and it refuses custom schemes such as vscode://.
const REGISTERED_REDIRECT = `http://${LOOPBACK}${CALLBACK_PATH}`;
export const SIGN_IN_TIMEOUT_MS = 5 * 60 * 1000;

export class DipprSignInNeeded extends Error {
  constructor() {
    super("Sign in to Dippr as yourself to continue.");
    this.name = "DipprSignInNeeded";
  }
}

type Saved = { client?: OAuthClientInformationMixed; tokens?: OAuthTokens };

const isLoopback = (u: URL) =>
  ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);

/** https, or plain http only to this machine. */
export const secureUrl = (u: URL) =>
  u.protocol === "https:" || (u.protocol === "http:" && isLoopback(u));

type Interactive = {
  redirectUrl: string;
  state: string;
  open: (url: string) => Promise<unknown>;
};

class DipprOAuthProvider implements OAuthClientProvider {
  private verifier?: string;

  constructor(
    private readonly sessions: DipprSessions,
    private readonly mcpUrl: string,
    private readonly interactive?: Interactive,
  ) {}

  // Always set, so the SDK never falls back to a client-credentials grant.
  get redirectUrl(): string {
    return this.interactive?.redirectUrl ?? REGISTERED_REDIRECT;
  }

  get clientMetadata(): OAuthClientMetadata {
    return {
      client_name: "Power User for dbt",
      redirect_uris: [REGISTERED_REDIRECT],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    };
  }

  state(): string {
    return this.interactive?.state ?? randomBytes(16).toString("base64url");
  }

  async clientInformation() {
    return (await this.sessions.load(this.mcpUrl)).client;
  }

  async saveClientInformation(client: OAuthClientInformationMixed) {
    await this.sessions.update(this.mcpUrl, { client });
  }

  async tokens() {
    return (await this.sessions.load(this.mcpUrl)).tokens;
  }

  async saveTokens(tokens: OAuthTokens) {
    await this.sessions.update(this.mcpUrl, { tokens });
  }

  /** Outside an explicit sign-in, a lapsed session asks the person instead of opening a browser. */
  async redirectToAuthorization(url: URL) {
    if (!this.interactive) {
      throw new DipprSignInNeeded();
    }
    if (!secureUrl(url)) {
      throw new Error(
        `Dippr's sign-in page must be https, so it was not opened: ${url.origin}`,
      );
    }
    // A string, not a Uri: a Uri writes the query back re-encoded (see altimateConnectService).
    await this.interactive.open(url.toString());
  }

  saveCodeVerifier(verifier: string) {
    this.verifier = verifier;
  }

  codeVerifier(): string {
    if (!this.verifier) {
      throw new Error("The Dippr sign-in has no PKCE verifier.");
    }
    return this.verifier;
  }

  async invalidateCredentials(
    scope: "all" | "client" | "tokens" | "verifier" | "discovery",
  ) {
    if (scope === "all" || scope === "client") {
      await this.sessions.update(this.mcpUrl, {
        client: undefined,
        tokens: undefined,
      });
    } else if (scope === "tokens") {
      await this.sessions.update(this.mcpUrl, { tokens: undefined });
    } else if (scope === "verifier") {
      this.verifier = undefined;
    }
  }
}

type Callback = { redirectUrl: string; code: Promise<string>; close(): void };

/** One loopback listener for one browser round trip; resolves with the authorization code. */
async function listenForCallback(
  state: string,
  timeoutMs: number,
  cancel?: CancellationToken,
): Promise<Callback> {
  let settle!: { ok: (code: string) => void; fail: (e: Error) => void };
  const code = new Promise<string>((ok, fail) => (settle = { ok, fail }));
  code.catch(() => undefined);
  const server = http.createServer((req, res) => {
    const u = new URL(req.url ?? "/", `http://${LOOPBACK}`);
    if (u.pathname !== CALLBACK_PATH) {
      res.writeHead(404).end();
      return;
    }
    const reply = (status: number, message: string) =>
      res
        .writeHead(status, { "Content-Type": "text/plain; charset=utf-8" })
        .end(message);
    if (u.searchParams.get("state") !== state) {
      reply(400, "This sign-in link does not belong to this sign-in.");
      settle.fail(
        new Error(
          "Dippr's sign-in answer did not match this sign-in, so it was ignored. Try again.",
        ),
      );
      return;
    }
    const error = u.searchParams.get("error");
    const got = u.searchParams.get("code");
    if (error || !got) {
      reply(400, "Signing in to Dippr did not finish.");
      settle.fail(
        new Error(
          `Signing in to Dippr did not finish: ${
            u.searchParams.get("error_description") ?? error ?? "no code"
          }`,
        ),
      );
      return;
    }
    reply(200, "Signed in to Dippr. You can close this tab.");
    settle.ok(got);
  });
  await new Promise<void>((ok, fail) => {
    server.once("error", fail);
    server.listen(0, LOOPBACK, () => ok());
  });
  const timer = setTimeout(
    () => settle.fail(new Error("Signing in to Dippr timed out.")),
    timeoutMs,
  );
  const cancelled = cancel?.onCancellationRequested(() =>
    settle.fail(new Error("Signing in to Dippr was cancelled.")),
  );
  return {
    redirectUrl: `http://${LOOPBACK}:${(server.address() as AddressInfo).port}${CALLBACK_PATH}`,
    code,
    close() {
      clearTimeout(timer);
      cancelled?.dispose();
      server.close();
    },
  };
}

/** A person's Dippr sign-ins, one per Dippr origin, kept in VS Code's SecretStorage. */
export class DipprSessions {
  constructor(private readonly secrets: SecretStorage) {}

  private key(mcpUrl: string) {
    return `dippr.oauth:${new URL(mcpUrl).origin}`;
  }

  async load(mcpUrl: string): Promise<Saved> {
    const raw = await this.secrets.get(this.key(mcpUrl));
    if (!raw) {
      return {};
    }
    try {
      const saved = JSON.parse(raw);
      return saved && typeof saved === "object" ? (saved as Saved) : {};
    } catch {
      return {};
    }
  }

  async update(mcpUrl: string, patch: Partial<Saved>): Promise<void> {
    const next = { ...(await this.load(mcpUrl)), ...patch };
    await this.secrets.store(this.key(mcpUrl), JSON.stringify(next));
  }

  async signedIn(mcpUrl: string): Promise<boolean> {
    return !!(await this.load(mcpUrl)).tokens?.access_token;
  }

  async signOut(mcpUrl: string): Promise<void> {
    await this.secrets.delete(this.key(mcpUrl));
  }

  /** For MCP calls: sends the person's token and refreshes it; never opens a browser. */
  provider(mcpUrl: string): OAuthClientProvider {
    return new DipprOAuthProvider(this, mcpUrl);
  }

  /** Signs the person in through their browser and keeps the tokens. */
  async signIn(
    mcpUrl: string,
    open: (url: string) => Promise<unknown>,
    options: { timeoutMs?: number; cancel?: CancellationToken } = {},
  ): Promise<void> {
    const state = randomBytes(16).toString("base64url");
    const callback = await listenForCallback(
      state,
      options.timeoutMs ?? SIGN_IN_TIMEOUT_MS,
      options.cancel,
    );
    try {
      const provider = new DipprOAuthProvider(this, mcpUrl, {
        redirectUrl: callback.redirectUrl,
        state,
        open,
      });
      // A still-valid refresh token signs in without the browser.
      if ((await auth(provider, { serverUrl: mcpUrl })) === "AUTHORIZED") {
        return;
      }
      const code = await callback.code;
      const done = await auth(provider, {
        serverUrl: mcpUrl,
        authorizationCode: code,
      });
      if (done !== "AUTHORIZED") {
        throw new Error("Dippr did not finish the sign-in. Try again.");
      }
    } finally {
      callback.close();
    }
  }
}
