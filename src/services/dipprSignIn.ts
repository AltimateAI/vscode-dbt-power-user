// Signing a person in to their Dippr workspace. Dippr connects, disconnects and withdraws
// apps only for a person signed in with Dippr OAuth; an `alt_` API key acts as its own service user
// and is refused. Dippr's MCP server is a standard MCP OAuth resource (protected-resource metadata,
// authorization server metadata, dynamic client registration, PKCE), so the MCP SDK's `auth()` runs
// the flow and refreshes tokens. This file supplies the parts the SDK leaves to the client: where the
// tokens live (VS Code SecretStorage, per Dippr origin) and the loopback redirect the browser returns to.
import type { OAuthDiscoveryState } from "@modelcontextprotocol/sdk/client/auth.js";
import {
  auth,
  OAuthClientProvider,
} from "@modelcontextprotocol/sdk/client/auth.js";
import type {
  OAuthClientInformationMixed,
  OAuthClientMetadata,
  OAuthTokens,
} from "@modelcontextprotocol/sdk/shared/auth.js";
import type { FetchLike } from "@modelcontextprotocol/sdk/shared/transport.js";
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

/** Opens a URL in the person's browser; false when it could not. */
export type OpenBrowser = (url: string) => Promise<boolean>;

export const BROWSER_NOT_OPENED =
  "VS Code could not open your browser for the Dippr sign-in, so nothing was signed in. Try again.";

export const SIGNED_OUT_DURING_SIGN_IN =
  "You signed out of Dippr while this sign-in was running, so it was not kept. Sign in again to continue.";

type Saved = { client?: OAuthClientInformationMixed; tokens?: OAuthTokens };

/**
 * Which Dippr token a DipprSessions keeps. The MCP sign-in is bound to the MCP server and carries
 * the scopes it advertises. A management sign-in is bound (RFC 8707 `resource`) to the workspace's
 * own origin, the audience the gateway's RPCs accept, and asks for its scope by name: Dippr keeps
 * such scopes out of what the MCP server advertises, so it has its own client registration.
 */
export type DipprAudience = {
  /** The SecretStorage key prefix; the MCP server's origin completes the key. */
  store: string;
  /** Scopes asked for by name, at registration and sign-in. */
  scope?: string;
  /** The RFC 8707 resource; without it, the MCP server's own. */
  resource?: string;
  /**
   * The authorization server the sign-in must come from, whatever the MCP server's metadata names.
   * The SDK stamps saved tokens with it, so a sign-in from another server can be told apart.
   */
  issuer?: string;
};

export const MCP_AUDIENCE: DipprAudience = { store: "dippr.oauth" };
/** Where management-audience sign-ins are kept; signing out of Dippr clears them too. */
export const MANAGEMENT_STORE = "dippr.oauth.management";

const isLoopback = (u: URL) =>
  ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);

/** https, or plain http only to this machine. */
export const secureUrl = (u: URL) =>
  u.protocol === "https:" || (u.protocol === "http:" && isLoopback(u));

type Interactive = {
  redirectUrl: string;
  state: string;
  open: OpenBrowser;
  /** Set once the sign-in was cancelled or timed out: nothing is saved or opened after. */
  stopped: () => boolean;
};

class DipprOAuthProvider implements OAuthClientProvider {
  private verifier?: string;
  /** The tokens this provider last read, so a failed refresh clears only those. */
  private read?: OAuthTokens;

  /** Set only for an audience other than the MCP server's own. */
  validateResourceURL?: () => Promise<URL>;

  constructor(
    private readonly sessions: DipprSessions,
    private readonly mcpUrl: string,
    /** The sign-out count when this provider was made; a later sign-out voids its writes. */
    private readonly generation: number,
    private readonly interactive?: Interactive,
  ) {
    const resource = sessions.audience.resource;
    if (resource) {
      this.validateResourceURL = async () => new URL(resource);
    }
    const issuer = sessions.audience.issuer;
    if (issuer) {
      this.discoveryState = () => ({ authorizationServerUrl: issuer });
    }
  }

  /** Set only for an audience bound to one authorization server: the SDK then uses no other. */
  discoveryState?: () => OAuthDiscoveryState;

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
      ...(this.sessions.audience.scope && {
        scope: this.sessions.audience.scope,
      }),
    };
  }

  state(): string {
    return this.interactive?.state ?? randomBytes(16).toString("base64url");
  }

  private get stopped() {
    return this.interactive?.stopped() ?? false;
  }

  async clientInformation() {
    return (await this.sessions.load(this.mcpUrl)).client;
  }

  /** Saves for a sign-in only while it is still running: see DipprSessions.update. */
  private save(patch: Partial<Saved>) {
    if (this.stopped) {
      return Promise.resolve();
    }
    return this.sessions.update(
      this.mcpUrl,
      patch,
      this.generation,
      () => !this.stopped,
    );
  }

  async saveClientInformation(client: OAuthClientInformationMixed) {
    await this.save({ client });
  }

  async tokens() {
    this.read = (await this.sessions.load(this.mcpUrl)).tokens;
    return this.read;
  }

  async saveTokens(tokens: OAuthTokens) {
    await this.save({ tokens });
  }

  /** Outside an explicit sign-in, a lapsed session asks the person instead of opening a browser. */
  async redirectToAuthorization(url: URL) {
    if (!this.interactive) {
      throw new DipprSignInNeeded();
    }
    if (this.stopped) {
      return;
    }
    if (!secureUrl(url)) {
      throw new Error(
        `Dippr's sign-in page must be https, so it was not opened: ${url.origin}`,
      );
    }
    // A string, not a Uri: a Uri writes the query back re-encoded.
    if (!(await this.interactive.open(url.toString()))) {
      throw new Error(BROWSER_NOT_OPENED);
    }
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
    if (scope === "verifier") {
      this.verifier = undefined;
      return;
    }
    if (scope === "discovery") {
      return;
    }
    // Clear only what this provider read: another command may have saved newer tokens since.
    const read = this.read;
    await this.sessions.clearIf(this.mcpUrl, (saved) => {
      if (saved.tokens?.access_token !== read?.access_token) {
        return undefined;
      }
      return scope === "tokens"
        ? { client: saved.client }
        : { client: undefined, tokens: undefined };
    });
  }
}

type Callback = { redirectUrl: string; code: Promise<string>; close(): void };

/** One loopback listener for one browser round trip; resolves with the authorization code. */
async function listenForCallback(
  state: string,
  stop: Promise<never>,
): Promise<Callback> {
  let settle!: { ok: (code: string) => void; fail: (e: Error) => void };
  const code = new Promise<string>((ok, fail) => (settle = { ok, fail }));
  code.catch(() => undefined);
  stop.catch((e: Error) => settle.fail(e));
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
    // Any local process can reach this port: an answer for another sign-in is turned away and
    // this one keeps waiting for Dippr's.
    if (u.searchParams.get("state") !== state) {
      reply(400, "This answer does not belong to this Dippr sign-in.");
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
  return {
    redirectUrl: `http://${LOOPBACK}:${(server.address() as AddressInfo).port}${CALLBACK_PATH}`,
    code,
    close() {
      server.close();
    },
  };
}

/**
 * Refuses every sign-in request to a server that is not https (plain http only to this machine), so
 * a refresh token, an authorization code or a PKCE verifier never travels in the clear. The SDK
 * swallows a failed refresh, so `refused()` says what was refused.
 */
function secureOnly(base: FetchLike = fetch) {
  let refused: Error | undefined;
  const fetchFn: FetchLike = async (url, init) => {
    const target = new URL(url);
    if (!secureUrl(target)) {
      refused ??= new Error(
        `Dippr's sign-in server must use https, so nothing was sent to ${target.origin}.`,
      );
      throw refused;
    }
    return base(url, init);
  };
  return {
    fetchFn,
    refused: () => refused,
    throwIfRefused() {
      if (refused) {
        throw refused;
      }
    },
  };
}

/** A cancel or timeout as one rejected promise and an abort signal for the network calls. */
function stopper(timeoutMs: number, cancel?: CancellationToken) {
  const abort = new AbortController();
  let fail!: (e: Error) => void;
  const stop = new Promise<never>((_ok, no) => (fail = no));
  stop.catch(() => undefined);
  const end = (message: string) => {
    if (!abort.signal.aborted) {
      abort.abort(new Error(message));
      fail(new Error(message));
    }
  };
  const timer = setTimeout(
    () => end("Signing in to Dippr timed out."),
    timeoutMs,
  );
  const cancelled = cancel?.onCancellationRequested(() =>
    end("Signing in to Dippr was cancelled."),
  );
  if (cancel?.isCancellationRequested) {
    end("Signing in to Dippr was cancelled.");
  }
  return {
    stop,
    signal: abort.signal,
    stopped: () => abort.signal.aborted,
    dispose() {
      clearTimeout(timer);
      cancelled?.dispose();
    },
  };
}

type KeyState = { chain: Promise<unknown>; generation: number };
// Per SecretStorage and key, shared by every DipprSessions over it: writes run one at a time, and
// a sign-out bumps the generation so a write started before it is dropped.
const keyStates = new WeakMap<SecretStorage, Map<string, KeyState>>();

/** A person's Dippr sign-ins, one per Dippr origin, kept in VS Code's SecretStorage. */
export class DipprSessions {
  constructor(
    private readonly secrets: SecretStorage,
    readonly audience: DipprAudience = MCP_AUDIENCE,
  ) {}

  /** Where the sign-in for `mcpUrl` is kept: one per audience and origin. */
  key(mcpUrl: string) {
    return `${this.audience.store}:${new URL(mcpUrl).origin}`;
  }

  private keyState(key: string): KeyState {
    let byKey = keyStates.get(this.secrets);
    if (!byKey) {
      byKey = new Map();
      keyStates.set(this.secrets, byKey);
    }
    let state = byKey.get(key);
    if (!state) {
      state = { chain: Promise.resolve(), generation: 0 };
      byKey.set(key, state);
    }
    return state;
  }

  private locked<T>(mcpUrl: string, fn: (state: KeyState) => Promise<T>) {
    const state = this.keyState(this.key(mcpUrl));
    const run = state.chain.then(
      () => fn(state),
      () => fn(state),
    );
    state.chain = run.catch(() => undefined);
    return run;
  }

  /** The sign-out count for this Dippr; writes made under an older one are dropped. */
  generation(mcpUrl: string): number {
    return this.keyState(this.key(mcpUrl)).generation;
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

  /**
   * Merges patch into the saved sign-in, unless the person signed out after `generation` or `live`
   * turns false. A write that `live` stops while it is under way puts back what it replaced, under
   * the same lock, so a cancelled sign-in leaves nothing behind and undoes no other write.
   */
  update(
    mcpUrl: string,
    patch: Partial<Saved>,
    generation = this.generation(mcpUrl),
    live: () => boolean = () => true,
  ): Promise<void> {
    return this.locked(mcpUrl, async (state) => {
      if (state.generation !== generation || !live()) {
        return;
      }
      const key = this.key(mcpUrl);
      const before = await this.secrets.get(key);
      const next = { ...(await this.load(mcpUrl)), ...patch };
      await this.secrets.store(key, JSON.stringify(next));
      if (!live()) {
        await (before === undefined
          ? this.secrets.delete(key)
          : this.secrets.store(key, before));
      }
    });
  }

  /** Replaces the saved sign-in with what `decide` returns for it; undefined keeps it. */
  clearIf(
    mcpUrl: string,
    decide: (saved: Saved) => Saved | undefined,
  ): Promise<void> {
    return this.locked(mcpUrl, async () => {
      const next = decide(await this.load(mcpUrl));
      if (next) {
        await this.secrets.store(this.key(mcpUrl), JSON.stringify(next));
      }
    });
  }

  async signedIn(mcpUrl: string): Promise<boolean> {
    return !!(await this.load(mcpUrl)).tokens?.access_token;
  }

  signOut(mcpUrl: string): Promise<void> {
    return this.locked(mcpUrl, async (state) => {
      state.generation += 1;
      await this.secrets.delete(this.key(mcpUrl));
    });
  }

  /** For MCP calls: sends the person's token and refreshes it; never opens a browser. */
  provider(mcpUrl: string): OAuthClientProvider {
    return new DipprOAuthProvider(this, mcpUrl, this.generation(mcpUrl));
  }

  /**
   * Renews the saved sign-in with its refresh token, without a browser. Throws DipprSignInNeeded
   * when there is none or Dippr no longer accepts it.
   */
  async refresh(mcpUrl: string, fetchFn?: FetchLike): Promise<void> {
    // Without a refresh token the SDK would register a client only to ask for a browser.
    if (!(await this.load(mcpUrl)).tokens?.refresh_token) {
      throw new DipprSignInNeeded();
    }
    const guarded = secureOnly(fetchFn);
    try {
      await auth(this.provider(mcpUrl), {
        serverUrl: mcpUrl,
        scope: this.audience.scope,
        fetchFn: guarded.fetchFn,
      });
    } catch (e) {
      // The SDK turns a failed refresh into a request for the browser: say why instead.
      throw guarded.refused() ?? e;
    }
    guarded.throwIfRefused();
  }

  /** Signs the person in through their browser and keeps the tokens. */
  async signIn(
    mcpUrl: string,
    open: OpenBrowser,
    options: { timeoutMs?: number; cancel?: CancellationToken } = {},
  ): Promise<void> {
    const generation = this.generation(mcpUrl);
    const run = stopper(
      options.timeoutMs ?? SIGN_IN_TIMEOUT_MS,
      options.cancel,
    );
    const state = randomBytes(16).toString("base64url");
    // Owns the loopback listener from the moment it starts, even when the sign-in stops first.
    let starting: Promise<Callback> | undefined;
    // Discovery, registration and the token exchange stop with the sign-in, not after it.
    const guarded = secureOnly((url, init) =>
      fetch(url, { ...init, signal: run.signal }),
    );
    const fetchFn = guarded.fetchFn;
    const until = <T>(p: Promise<T>) =>
      Promise.race([p, run.stop]).catch((e) => {
        throw guarded.refused() ?? e;
      });
    try {
      if (run.stopped()) {
        await run.stop;
      }
      starting = listenForCallback(state, run.stop);
      const callback = await until(starting);
      const provider = new DipprOAuthProvider(this, mcpUrl, generation, {
        redirectUrl: callback.redirectUrl,
        state,
        open,
        stopped: run.stopped,
      });
      // A sign-out while this ran voided its writes: it must not report a sign-in it did not keep.
      const keptOrThrow = () => {
        if (this.generation(mcpUrl) !== generation) {
          throw new Error(SIGNED_OUT_DURING_SIGN_IN);
        }
      };
      // A still-valid refresh token signs in without the browser.
      if (
        (await until(
          auth(provider, {
            serverUrl: mcpUrl,
            scope: this.audience.scope,
            fetchFn,
          }),
        )) === "AUTHORIZED"
      ) {
        guarded.throwIfRefused();
        keptOrThrow();
        return;
      }
      // A refused refresh would otherwise go on to the browser for a token it cannot send.
      guarded.throwIfRefused();
      const code = await until(callback.code);
      const done = await until(
        auth(provider, {
          serverUrl: mcpUrl,
          authorizationCode: code,
          scope: this.audience.scope,
          fetchFn,
        }),
      );
      if (done !== "AUTHORIZED") {
        throw new Error("Dippr did not finish the sign-in. Try again.");
      }
      keptOrThrow();
    } finally {
      run.dispose();
      void starting?.then(
        (c) => c.close(),
        () => undefined,
      );
    }
  }
}
