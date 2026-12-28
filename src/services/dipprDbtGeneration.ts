// dbt docs generation for an Altimate workspace that moved to Dippr (altimate-adp #6927).
// The SaaS backend refuses these calls for a moved workspace; Dippr's DbtGenerationService runs the
// same generation and meters it. Everyone else keeps calling the backend.
//
// Dippr's gateway RPCs accept only a token whose audience is the workspace's own origin
// (https://<slug>.app.<domain>), not the MCP-audience token the Dippr apps commands use. The SaaS
// backend says which Dippr workspace the person moved to (GET dippr/migration/destination answers
// that origin). dbt.dipprMcpUrl, when set, overrides it: its origin is then the issuer of the
// authorization server the MCP server names in its protected-resource metadata.
import {
  DBTTerminal,
  NotFoundError,
  RateLimitException,
} from "@altimateai/dbt-integration";
import {
  discoverOAuthServerInfo,
  UnauthorizedError,
} from "@modelcontextprotocol/sdk/client/auth.js";
import {
  OAuthError,
  ServerError,
  TemporarilyUnavailableError,
} from "@modelcontextprotocol/sdk/server/auth/errors.js";
import { env, ProgressLocation, SecretStorage, Uri, window } from "vscode";
import {
  AltimateRequest,
  DocsGenerateModelRequestV2,
  DocsGenerateResponse,
} from "../altimate";
import {
  DIPPR_REMOTE_WINDOW,
  DIPPR_REQUEST_TIMEOUT_MS,
  DIPPR_SIGN_IN,
  dipprConfig,
  DipprConfigError,
} from "./dipprAppsService";
import { ConnectCall, ConnectError, connectUnary } from "./dipprConnect";
import {
  altimateAccount,
  altimateAccountChanged,
  workspaceMovedToDippr,
} from "./dipprMigrationNotice";
import {
  DipprAudience,
  DipprSessions,
  DipprSignInNeeded,
  MANAGEMENT_STORE,
  OpenBrowser,
  secureUrl,
} from "./dipprSignIn";

/** The scope Dippr's DbtGenerationService requires of a management-audience token. */
export const DBT_GENERATE_SCOPE = "dbt:generate";
// offline_access keeps a refresh token, so the person consents once.
const MANAGEMENT_SCOPE = `${DBT_GENERATE_SCOPE} offline_access`;

const SERVICE = "/altimate.agent.v1.DbtGenerationService/";
/** The backend endpoint docs generation replaces; local mode is checked against it. */
export const DOCS_ENDPOINT = "dbt/v2";
export const GENERATE_DOCS = `${SERVICE}GenerateDbtDocs`;

// Longer than Dippr's own bounds (its backend call 150 s, its agents 170 s), so Dippr's answer, a
// timeout included, arrives before this one gives up.
export const DBT_GENERATION_TIMEOUT_MS = 180_000;
// What the docs flow waits before retrying a rate-limited call.
const RATE_LIMIT_RETRY_MS = 10_000;

/** The SaaS backend's answer to where the signed-in person's workspace moved in Dippr. */
export const MIGRATION_DESTINATION = "dippr/migration/destination";

export const DIPPR_GENERATION_NEEDS_URL =
  "This workspace has moved to Dippr, which now generates dbt docs, but Altimate did not say which Dippr workspace is yours. Set dbt.dipprMcpUrl to your Dippr workspace's MCP address (such as https://<workspace>.mcp.<domain>/), then try again.";
export const DIPPR_GENERATION_SIGN_IN =
  "This workspace has moved to Dippr, which now generates dbt docs. Sign in to Dippr to continue.";
export const DIPPR_GENERATION_NOT_SIGNED_IN =
  "Generating dbt docs in Dippr needs you signed in to Dippr. Try again and choose Sign in to Dippr.";

/** Which service answered a generation request: for telemetry. */
export type GenerationPath = "backend" | "dippr";

/** A generation answer and the service that gave it. */
export type Routed<T> = { result: T; path: GenerationPath };

// The service a failed generation request went to, kept on the error itself: the error's class is
// what callers branch on (rate limit, out of credits), so it is not wrapped.
const failedPaths = new WeakMap<object, GenerationPath>();

/** The service a generation error came from; "unattempted" when it failed before one was chosen. */
export function generationPathOf(e: unknown): GenerationPath | "unattempted" {
  const path =
    typeof e === "object" && e !== null ? failedPaths.get(e) : undefined;
  return path ?? "unattempted";
}

/** Dippr could not be used for generation; the message is for the person. */
export class DipprGenerationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DipprGenerationError";
  }
}

/**
 * One deadline for a whole exchange: every request and every body read under it stops when it
 * passes. `expired()` and `failure()` tell a timeout or a network failure apart from what the SDK
 * makes of it: it swallows a failed protected-resource fetch and falls back.
 */
export function deadlineFetch(
  timeoutMs: number,
  base: typeof fetch = fetch,
): {
  fetchFn: typeof fetch;
  expired: () => boolean;
  /** The first request that got no answer at all (DNS, connection, TLS). */
  failure: () => unknown;
} {
  const deadline = AbortSignal.timeout(timeoutMs);
  let failed: unknown;
  const fetchFn = (async (
    input: Parameters<typeof fetch>[0],
    init?: RequestInit,
  ) => {
    try {
      return await base(input, {
        ...init,
        signal: init?.signal
          ? AbortSignal.any([init.signal, deadline])
          : deadline,
      });
    } catch (e) {
      failed ??= e;
      throw e;
    }
  }) as typeof fetch;
  return { fetchFn, expired: () => deadline.aborted, failure: () => failed };
}

/** A failed request's code: undici puts the system or TLS code on `cause`. */
export function networkCode(e: unknown): string {
  const cause = (e as { cause?: { code?: unknown; message?: unknown } })?.cause;
  for (const v of [cause?.code, cause?.message]) {
    if (typeof v === "string" && v) {
      return v;
    }
  }
  return e instanceof Error ? e.message : String(e);
}

const seconds = (ms: number) => `${Math.ceil(ms / 1000)} s`;

/**
 * The Dippr workspace origin the SaaS backend named: https (http only on loopback), no user name or
 * password. Undefined for anything else.
 */
export function workspaceOrigin(url: unknown): string | undefined {
  if (typeof url !== "string") {
    return undefined;
  }
  let parsed: URL;
  try {
    parsed = new URL(url.trim());
  } catch {
    return undefined;
  }
  if (!secureUrl(parsed) || parsed.username || parsed.password) {
    return undefined;
  }
  return parsed.origin;
}

/**
 * The workspace's management origin: the issuer of the authorization server that the MCP server's
 * protected-resource metadata names. It must be an https origin (http only on loopback) with no
 * path, and the issuer must be the server it was read from, or nothing is signed in to.
 */
export async function discoverManagementOrigin(
  mcpUrl: string,
  fetchFn?: typeof fetch,
  timeoutMs = DIPPR_REQUEST_TIMEOUT_MS,
): Promise<string> {
  const mcpOrigin = new URL(mcpUrl).origin;
  const unusable = (why: string) =>
    new DipprGenerationError(
      `Could not find your Dippr workspace's address from ${mcpOrigin} (${why}). Check that dbt.dipprMcpUrl is your Dippr workspace's MCP address.`,
    );
  const bounded = deadlineFetch(timeoutMs, fetchFn);
  const unreachable = () =>
    new DipprGenerationError(
      `Could not reach Dippr at ${mcpOrigin} to sign in (${networkCode(bounded.failure())}). Check your network, proxy or certificates.`,
    );
  const timedOut = () =>
    unusable(
      `its sign-in metadata did not arrive within ${seconds(timeoutMs)}`,
    );
  let info: Awaited<ReturnType<typeof discoverOAuthServerInfo>>;
  try {
    info = await discoverOAuthServerInfo(mcpUrl, { fetchFn: bounded.fetchFn });
  } catch (e) {
    if (bounded.expired()) {
      throw timedOut();
    }
    if (bounded.failure() !== undefined) {
      throw unreachable();
    }
    throw unusable(
      `its sign-in metadata could not be read: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
  // The SDK falls back silently when the protected-resource metadata fails, a timeout included.
  if (bounded.expired()) {
    throw timedOut();
  }
  if (bounded.failure() !== undefined) {
    throw unreachable();
  }
  if (!info.resourceMetadata?.authorization_servers?.length) {
    throw unusable("it names no authorization server");
  }
  const issuer = info.authorizationServerMetadata?.issuer;
  let url: URL;
  try {
    url = new URL(issuer ?? "");
  } catch {
    throw unusable("its authorization server names no issuer");
  }
  if (
    !secureUrl(url) ||
    url.username ||
    url.password ||
    (url.pathname !== "/" && url.pathname !== "") ||
    url.search ||
    url.hash
  ) {
    throw unusable(`its issuer is not a workspace origin: ${url.origin}`);
  }
  if (url.origin !== new URL(info.authorizationServerUrl).origin) {
    throw unusable("its issuer is not the server it was read from");
  }
  return url.origin;
}

/**
 * The management-audience sign-in for the workspace at `origin`: the workspace is both the audience
 * and the authorization server, so a sign-in from any other server is not used.
 */
export const managementAudience = (origin: string): DipprAudience => ({
  store: MANAGEMENT_STORE,
  scope: MANAGEMENT_SCOPE,
  resource: origin,
  issuer: origin,
});

/** Whether saved tokens were issued by the authorization server at `origin`, as the SDK stamps them. */
function issuedBy(tokens: { issuer?: unknown }, origin: string): boolean {
  if (typeof tokens.issuer !== "string") {
    return false;
  }
  try {
    const issuer = new URL(tokens.issuer);
    return (
      issuer.origin === origin &&
      (issuer.pathname === "/" || issuer.pathname === "") &&
      !issuer.search &&
      !issuer.hash
    );
  } catch {
    return false;
  }
}

const NETWORK_CODES = [
  "ECONNREFUSED",
  "ECONNRESET",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ETIMEDOUT",
  "EHOSTUNREACH",
  "ENETUNREACH",
];

/** A failed Dippr call, said for the person in the extension's error style. */
export function explainGenerationError(
  e: unknown,
  what: "docs",
  origin: string,
  timeoutMs = DBT_GENERATION_TIMEOUT_MS,
): Error {
  if (e instanceof DipprGenerationError || e instanceof RateLimitException) {
    return e;
  }
  if (e instanceof ConnectError) {
    const said = e.message.replace(/\.?$/, ".");
    switch (e.code) {
      case "resource_exhausted":
        // The docs flow waits and retries a rate limit, as it does for the backend's.
        return new RateLimitException(
          `Dippr is busy generating dbt ${what}: ${said}`,
          RATE_LIMIT_RETRY_MS,
        );
      case "permission_denied":
        return new DipprGenerationError(
          `Dippr did not let you generate dbt ${what}: ${said} Ask a Dippr workspace admin for access.`,
        );
      case "unimplemented":
        return new DipprGenerationError(
          `This Dippr workspace cannot generate dbt ${what} yet. Ask your Dippr admin to update it.`,
        );
      case "deadline_exceeded":
        return new DipprGenerationError(
          `Dippr at ${origin} did not finish generating dbt ${what} in time. Try again.`,
        );
      default:
        // failed_precondition (out of credits), unavailable (not set up), invalid_argument, ...:
        // Dippr's message is written for the person.
        return new DipprGenerationError(
          `Dippr could not generate dbt ${what}: ${said}`,
        );
    }
  }
  // A DOMException from AbortSignal.timeout() is not always an Error instance (another realm).
  const name = (e as { name?: unknown } | undefined)?.name;
  if (name === "TimeoutError" || name === "AbortError") {
    return new DipprGenerationError(
      `Dippr at ${origin} did not finish generating dbt ${what} within ${seconds(timeoutMs)}. Try again.`,
    );
  }
  const cause = (e as { cause?: { code?: unknown } } | undefined)?.cause;
  if (
    (e instanceof TypeError && /fetch failed/i.test(e.message)) ||
    NETWORK_CODES.includes(String(cause?.code))
  ) {
    return new DipprGenerationError(
      `Could not reach Dippr at ${origin}. Check your network or proxy, and dbt.dipprMcpUrl if you set it.`,
    );
  }
  return new DipprGenerationError(
    `Dippr could not generate dbt ${what}: ${e instanceof Error ? e.message : String(e)}`,
  );
}

type Options = {
  fetchFn?: typeof fetch;
  openBrowser?: OpenBrowser;
  /** Asks the person to sign in; true when they agreed. */
  askToSignIn?: (message: string) => Promise<boolean>;
  timeoutMs?: number;
  /** The bound on OAuth discovery, on a silent refresh and on the destination lookup. */
  authTimeoutMs?: number;
  inRemoteWindow?: () => boolean;
};

/** What the SaaS backend is asked: where the signed-in person's workspace moved. */
type AltimateAccountRequest = Pick<
  AltimateRequest,
  "fetch" | "getInstanceName" | "getAltimateUrl"
>;

/**
 * Where a generation goes: `origin` is the workspace's management origin (the RPCs' audience and
 * the authorization server); `sessionUrl` is the address the sign-in is kept and discovered under.
 */
type Target = { sessionUrl: string; origin: string };

/** Calls Dippr's DbtGenerationService as the signed-in person. */
export class DipprDbtGeneration {
  private readonly origins = new Map<string, Promise<string>>();
  /** The destination per Altimate account and credentials generation. */
  private readonly destinations = new Map<string, Promise<string>>();
  /** One sign-in at a time per saved sign-in (its SecretStorage key). */
  private readonly signingIn = new Map<string, Promise<void>>();
  /** One refresh at a time per saved sign-in: a refresh token may be good for one use only. */
  private readonly refreshing = new Map<string, Promise<void>>();
  private readonly authTimeoutMs: number;
  private readonly fetchFn?: typeof fetch;
  private readonly openBrowser: OpenBrowser;
  private readonly askToSignIn: (message: string) => Promise<boolean>;
  private readonly timeoutMs: number;
  private readonly inRemoteWindow: () => boolean;

  constructor(
    private readonly secrets: () => SecretStorage,
    private readonly altimateRequest: AltimateAccountRequest,
    options: Options = {},
  ) {
    this.fetchFn = options.fetchFn;
    this.openBrowser =
      options.openBrowser ??
      // A string, not a Uri: a Uri writes the query back re-encoded.
      (async (url) => env.openExternal(url as unknown as Uri));
    this.askToSignIn =
      options.askToSignIn ??
      (async (message) =>
        (await window.showWarningMessage(message, DIPPR_SIGN_IN)) ===
        DIPPR_SIGN_IN);
    this.timeoutMs = options.timeoutMs ?? DBT_GENERATION_TIMEOUT_MS;
    this.authTimeoutMs = options.authTimeoutMs ?? DIPPR_REQUEST_TIMEOUT_MS;
    this.inRemoteWindow = options.inRemoteWindow ?? (() => !!env.remoteName);
  }

  async generateDocs(
    request: DocsGenerateModelRequestV2,
  ): Promise<DocsGenerateResponse> {
    return this.withToken("docs", async (call) => {
      const answer = await connectUnary<{ result?: DocsGenerateResponse }>(
        { ...call, procedure: GENERATE_DOCS },
        { request },
      );
      return answer.result ?? ({} as DocsGenerateResponse);
    });
  }

  /** dbt.dipprMcpUrl (else DIPPR_MCP_URL) when set: it overrides the destination lookup. */
  private configuredMcpUrl(): string | undefined {
    try {
      return dipprConfig()?.mcpUrl;
    } catch (e) {
      throw new DipprGenerationError(
        e instanceof DipprConfigError ? e.message : String(e),
      );
    }
  }

  private async target(): Promise<Target> {
    const mcpUrl = this.configuredMcpUrl();
    if (mcpUrl) {
      return { sessionUrl: mcpUrl, origin: await this.origin(mcpUrl) };
    }
    const origin = await this.destination();
    return { sessionUrl: origin, origin };
  }

  /** Discovered once per MCP URL; a failed discovery is tried again next time. */
  private origin(mcpUrl: string): Promise<string> {
    let found = this.origins.get(mcpUrl);
    if (!found) {
      found = discoverManagementOrigin(
        mcpUrl,
        this.fetchFn,
        this.authTimeoutMs,
      );
      found.catch(() => this.origins.delete(mcpUrl));
      this.origins.set(mcpUrl, found);
    }
    return found;
  }

  /**
   * The person's Dippr workspace origin, as the SaaS backend names it. Read once per Altimate account
   * and credentials generation; a failed or empty answer is asked again next time.
   */
  private async destination(): Promise<string> {
    const account = altimateAccount(this.altimateRequest);
    if (!account) {
      throw new DipprGenerationError(DIPPR_GENERATION_NEEDS_URL);
    }
    const key = `${account.generation}|${account.account}`;
    let found = this.destinations.get(key);
    if (!found) {
      found = this.lookUpDestination(account);
      found.catch(() => this.destinations.delete(key));
      this.destinations.set(key, found);
    }
    return found;
  }

  private async lookUpDestination(
    account: NonNullable<ReturnType<typeof altimateAccount>>,
  ): Promise<string> {
    let answer: { url?: unknown } | undefined;
    try {
      answer = await this.altimateRequest.fetch<{ url?: unknown }>(
        MIGRATION_DESTINATION,
        { method: "GET" },
        this.authTimeoutMs,
      );
    } catch (e) {
      // An Altimate backend without the endpoint.
      if (e instanceof NotFoundError) {
        throw new DipprGenerationError(DIPPR_GENERATION_NEEDS_URL);
      }
      throw new DipprGenerationError(
        `Could not ask Altimate which Dippr workspace is yours (${
          e instanceof Error ? e.message : String(e)
        }). Try again, or set dbt.dipprMcpUrl to your Dippr workspace's MCP address.`,
      );
    }
    if (altimateAccountChanged(this.altimateRequest, account)) {
      throw new DipprGenerationError(
        "Your Altimate sign-in changed while finding your Dippr workspace. Try again.",
      );
    }
    const origin = workspaceOrigin(answer?.url);
    if (!origin) {
      throw new DipprGenerationError(DIPPR_GENERATION_NEEDS_URL);
    }
    return origin;
  }

  /**
   * Runs `fn` with the person's management token. A refused token is refreshed once; with no
   * sign-in, one Dippr no longer accepts, or one another server issued, the person is asked to sign
   * in, then `fn` runs again.
   */
  private async withToken<T>(
    what: "docs",
    fn: (call: Omit<ConnectCall, "procedure">) => Promise<T>,
  ): Promise<T> {
    let origin = "your Dippr workspace";
    try {
      const target = await this.target();
      origin = target.origin;
      const { sessionUrl } = target;
      const sessions = new DipprSessions(
        this.secrets(),
        managementAudience(target.origin),
      );
      const saved = async () => {
        const { tokens } = await sessions.load(sessionUrl);
        if (tokens && !issuedBy(tokens, target.origin)) {
          // Issued by another authorization server: sent nowhere, and signed in again.
          await sessions.clearIf(sessionUrl, (now) =>
            now.tokens?.access_token === tokens.access_token ? {} : undefined,
          );
          return undefined;
        }
        return tokens?.access_token;
      };
      const run = async (token: string | undefined) => {
        if (!token) {
          throw new DipprSignInNeeded();
        }
        return fn({
          origin: target.origin,
          token,
          timeoutMs: this.timeoutMs,
          fetchFn: this.fetchFn,
        });
      };
      const refused = await saved();
      try {
        return await run(refused);
      } catch (e) {
        if (!refusedToken(e)) {
          throw e;
        }
      }
      try {
        await this.refreshOnce(sessions, sessionUrl, target.origin, refused);
        return await run(await saved());
      } catch (e) {
        if (refreshRefused(e)) {
          // Dropped, or the sign-in would try the same refresh token first and fail the same way.
          await sessions.clearIf(sessionUrl, (now) =>
            now.tokens?.access_token === refused
              ? { client: now.client }
              : undefined,
          );
        } else if (!refusedToken(e)) {
          throw e;
        }
      }
      await this.signIn(sessions, sessionUrl);
      return await run(await saved());
    } catch (e) {
      throw explainGenerationError(
        e instanceof DipprSignInNeeded
          ? new DipprGenerationError(DIPPR_GENERATION_NOT_SIGNED_IN)
          : e,
        what,
        origin,
        this.timeoutMs,
      );
    }
  }

  /**
   * Renews the sign-in once for every request the same token failed: parallel column requests
   * share one refresh and its result, failure included. A request whose token was already replaced
   * by a refresh that has finished just uses the new one.
   */
  private refreshOnce(
    sessions: DipprSessions,
    sessionUrl: string,
    origin: string,
    refused: string | undefined,
  ): Promise<void> {
    const key = sessions.key(sessionUrl);
    let running = this.refreshing.get(key);
    if (!running) {
      running = (async () => {
        const current = (await sessions.load(sessionUrl)).tokens?.access_token;
        if (current && current !== refused) {
          return;
        }
        const bounded = deadlineFetch(this.authTimeoutMs, this.fetchFn);
        try {
          await sessions.refresh(sessionUrl, bounded.fetchFn);
        } catch (e) {
          if (bounded.expired()) {
            throw new DipprGenerationError(
              `Dippr at ${origin} did not renew your sign-in within ${seconds(this.authTimeoutMs)}. Check your network or proxy, then try again.`,
            );
          }
          throw e;
        }
      })().finally(() => this.refreshing.delete(key));
      this.refreshing.set(key, running);
    }
    return running;
  }

  /**
   * One sign-in at a time per saved sign-in: parallel column requests for a workspace share the
   * person's one consent, and a sign-in for another workspace is its own.
   */
  private signIn(sessions: DipprSessions, sessionUrl: string): Promise<void> {
    const key = sessions.key(sessionUrl);
    let running = this.signingIn.get(key);
    if (!running) {
      running = this.askAndSignIn(sessions, sessionUrl).finally(() =>
        this.signingIn.delete(key),
      );
      this.signingIn.set(key, running);
    }
    return running;
  }

  private async askAndSignIn(sessions: DipprSessions, sessionUrl: string) {
    if (this.inRemoteWindow()) {
      throw new DipprGenerationError(
        `${DIPPR_GENERATION_SIGN_IN} ${DIPPR_REMOTE_WINDOW}`,
      );
    }
    if (!(await this.askToSignIn(DIPPR_GENERATION_SIGN_IN))) {
      throw new DipprSignInNeeded();
    }
    await window.withProgress(
      {
        location: ProgressLocation.Notification,
        title: "Signing in to Dippr in your browser…",
        cancellable: true,
      },
      (_progress, cancel) =>
        sessions.signIn(sessionUrl, this.openBrowser, { cancel }),
    );
  }
}

/** Dippr did not take the token, or there was none: a refresh or a sign-in may fix it. */
const refusedToken = (e: unknown) =>
  e instanceof DipprSignInNeeded ||
  e instanceof UnauthorizedError ||
  (e instanceof ConnectError && e.code === "unauthenticated");

/**
 * The authorization server answered the refresh and turned it down (invalid_grant, invalid_scope,
 * ...): a new sign-in may fix that. Its own trouble (server_error, temporarily_unavailable) and a
 * request that got no answer stay errors.
 */
const refreshRefused = (e: unknown) =>
  e instanceof OAuthError &&
  !(e instanceof ServerError) &&
  !(e instanceof TemporarilyUnavailableError);

/**
 * Sends docs generation to Dippr for a workspace that moved there, and to the SaaS backend
 * for every other one.
 */
export class DbtGenerationRouter {
  constructor(
    private readonly altimateRequest: AltimateRequest,
    private readonly dippr: DipprDbtGeneration,
    private readonly dbtTerminal: DBTTerminal,
  ) {}

  async path(): Promise<GenerationPath> {
    const path: GenerationPath = (await workspaceMovedToDippr(
      this.altimateRequest,
      this.dbtTerminal,
    ))
      ? "dippr"
      : "backend";
    this.dbtTerminal.debug(
      "dbtGenerationRouter",
      `dbt generation goes to ${path}`,
    );
    return path;
  }

  /** The answer and the service that gave it; a failure carries it too (generationPathOf). */
  async generateDocs(
    request: DocsGenerateModelRequestV2,
  ): Promise<Routed<DocsGenerateResponse>> {
    // Local mode keeps the model's SQL and columns on this machine, whichever service would get them.
    this.altimateRequest.throwIfLocalMode(DOCS_ENDPOINT);
    const path = await this.path();
    try {
      const result =
        path === "dippr"
          ? await this.dippr.generateDocs(request)
          : await this.altimateRequest.generateModelDocsV2(request);
      return { result, path };
    } catch (e) {
      if (e && typeof e === "object") {
        failedPaths.set(e, path);
      }
      throw e;
    }
  }
}
