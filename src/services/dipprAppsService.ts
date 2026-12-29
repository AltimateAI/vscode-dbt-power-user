// Connecting a person's apps (Linear, GitHub, Jira, ...) through their Dippr workspace.
// Dippr's MCP server owns the flow: `list_connectors`, `connect_connector` (a one-use sign-in link
// opened in the person's browser) and `disconnect_connector`. The extension never sees a vendor
// token; it relays the link and Dippr's refusals. Dippr does all of this only for a person signed in
// with Dippr OAuth (dipprSignIn.ts), never for an API key.
import {
  OAuthClientProvider,
  UnauthorizedError,
} from "@modelcontextprotocol/sdk/client/auth.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  StreamableHTTPClientTransport,
  StreamableHTTPError,
} from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { FetchLike } from "@modelcontextprotocol/sdk/shared/transport.js";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import {
  commands,
  Disposable,
  env,
  ProgressLocation,
  SecretStorage,
  Uri,
  window,
  workspace,
} from "vscode";
import {
  DipprSessions,
  DipprSignInNeeded,
  MANAGEMENT_STORE,
  OpenBrowser,
  secureUrl,
} from "./dipprSignIn";

/** apiKey is only read to explain that a key cannot act for the person. */
export type DipprConfig = { mcpUrl: string; apiKey?: string };

export type DipprConnector = {
  id: string;
  name: string;
  state: string;
  connection_status?: string;
  summary?: string;
  category?: string;
  /** How the app can be connected, default first: oauth, api_key or none. */
  sign_in_methods?: string[];
};

/** A sign-in link to open, or no link when Dippr connected the app at once (method none). */
export type DipprSignIn = {
  connector: string;
  sign_in_url?: string;
  message_for_user?: string;
};

/** A tool call Dippr refused, from its refusal envelope; message is the sentence for the person. */
export class DipprRefusal extends Error {
  constructor(
    message: string,
    readonly details: {
      /** The envelope's stable code: precondition, unavailable, connector_off, ... */
      code?: string;
      /** The envelope's engineer text (`message`). */
      detail?: string;
      nextAction?: string;
      /** Dippr asks people to quote it when they report a problem. */
      requestId?: string;
    } = {},
  ) {
    super(message);
    this.name = "DipprRefusal";
  }

  /** Dippr refuses an API-key caller with code precondition and "an API key cannot ...". */
  get byApiKey(): boolean {
    return (
      this.details.code === "precondition" &&
      /^an API key cannot\b/i.test(this.details.detail ?? "")
    );
  }
}

export const DIPPR_NOT_CONFIGURED =
  "Dippr is not configured. Connect to Dippr first (dbt.dipprMcpUrl).";
export const DIPPR_CONNECTORS_OFF =
  "Connectors aren't enabled for this Dippr workspace. Ask your Dippr admin.";
export const DIPPR_API_KEY_HINT =
  "Dippr API keys act as their own service user, not as you. Sign in to Dippr as yourself (Power User for dbt: Sign in to Dippr), then try again.";
export const DIPPR_NAME_THE_APP =
  "Connectors are off for this Dippr workspace, so Dippr can't list your apps, but you can still disconnect one or withdraw a request. Enter the app's id.";
export const DIPPR_SIGN_IN = "Sign in to Dippr";
export const DIPPR_SIGN_IN_NEEDED =
  "Connecting and disconnecting your apps needs you signed in to Dippr as yourself.";
export const DIPPR_KEY_ONLY =
  "Your Dippr API key acts as its own service user, not as you, so Dippr won't let it connect or disconnect your apps. Sign in to Dippr as yourself.";
export const DIPPR_SIGNED_IN = "Signed in to Dippr.";
export const DIPPR_SIGNED_OUT = "Signed out of Dippr.";
export const DIPPR_SIGN_IN_AGAIN =
  "Dippr did not accept your sign-in. Sign in to Dippr again.";
export const DIPPR_REMOTE_WINDOW =
  "Signing in to Dippr is not supported in remote windows (Dev Containers, SSH, WSL, Codespaces) yet. Sign in from a local VS Code window.";
export const DIPPR_COPY_LINK = "Copy sign-in link";
export const DIPPR_RETRY = "Retry";
export const DIPPR_REQUEST_TIMEOUT_MS = 30_000;

const text = (v: unknown): string | undefined =>
  typeof v === "string" && v.trim() !== "" ? v.trim() : undefined;

/** The context key that shows the Dippr commands in the palette once a Dippr URL is set. */
export const DIPPR_CONFIGURED_CONTEXT = "dbtPowerUser.dipprConfigured";

/**
 * Keeps DIPPR_CONFIGURED_CONTEXT in step with dbt.dipprMcpUrl. It runs while every command is
 * registered, so reading the setting can never fail that: an unreadable setting hides the commands.
 */
export function watchDipprConfigured(): Disposable {
  const configured = () => {
    try {
      return dipprUrl() !== undefined;
    } catch {
      return false;
    }
  };
  const update = () =>
    commands.executeCommand(
      "setContext",
      DIPPR_CONFIGURED_CONTEXT,
      configured(),
    );
  update();
  return workspace.onDidChangeConfiguration((e) => {
    if (e.affectsConfiguration("dbt.dipprMcpUrl")) {
      update();
    }
  });
}

/** A Dippr URL setting that cannot be used; its message names the setting. */
export class DipprConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DipprConfigError";
  }
}

/** The Dippr MCP URL as set, and where it was set: dbt.dipprMcpUrl, else DIPPR_MCP_URL. */
function dipprUrl(): { raw: string; from: string } | undefined {
  const setting = text(
    workspace.getConfiguration("dbt").get<string>("dipprMcpUrl"),
  );
  if (setting) {
    return { raw: setting, from: "dbt.dipprMcpUrl" };
  }
  const fromEnv = text(process.env.DIPPR_MCP_URL);
  return fromEnv ? { raw: fromEnv, from: "DIPPR_MCP_URL" } : undefined;
}

/**
 * dbt.dipprMcpUrl (else DIPPR_MCP_URL), checked once here, and dbt.dipprApiKey (else
 * DIPPR_API_KEY) when set. Undefined when no URL is set; a DipprConfigError when it is unusable.
 */
export function dipprConfig(): DipprConfig | undefined {
  const set = dipprUrl();
  if (!set) {
    return undefined;
  }
  let url: URL;
  try {
    url = new URL(set.raw);
  } catch {
    throw new DipprConfigError(
      `${set.from} is not a URL: "${set.raw}". Set it to your Dippr workspace's MCP address, such as https://<workspace>.mcp.<domain>/.`,
    );
  }
  if (!secureUrl(url) || url.username || url.password) {
    throw new DipprConfigError(
      `${set.from} must be an https URL without a user name or password (plain http only to this machine): ${url.origin}`,
    );
  }
  const apiKey =
    text(workspace.getConfiguration("dbt").get<string>("dipprApiKey")) ??
    text(process.env.DIPPR_API_KEY);
  return { mcpUrl: url.toString(), apiKey };
}

const safeUrl = secureUrl;

// Dippr's connector tools. With the workspace's `app_connectors` flag off, Dippr hides every one of
// them from tools/list, yet still runs disconnect and withdraw when called by name, so a person can
// always give access back.
const LIST = "list_connectors";
const DISCONNECT = "disconnect_connector" as const;
const WITHDRAW = "withdraw_connector_access" as const;
// A Dippr catalog id, as connect_connector and disconnect_connector accept it.
const APP_ID = /^[a-z0-9][a-z0-9-]*$/;
const REQUEST = "request_connector_access";
// list_connectors states connect_connector accepts; request_access goes to REQUEST instead.
const CONNECTABLE = ["available", "approved"];
const REQUESTABLE = "request_access";
const MAX_REASON = 500;

const record = (v: unknown): Record<string, unknown> | undefined =>
  v && typeof v === "object" && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : undefined;

/** A tool result's body: structuredContent, else the first text block that is a JSON object. */
function bodyOf(result: Record<string, unknown>): Record<string, unknown> {
  const structured = record(result.structuredContent);
  if (structured) {
    return structured;
  }
  const blocks = Array.isArray(result.content) ? result.content : [];
  let firstText: string | undefined;
  for (const block of blocks) {
    const b = record(block);
    if (b?.type !== "text" || typeof b.text !== "string") {
      continue;
    }
    firstText ??= b.text;
    try {
      const parsed = record(JSON.parse(b.text));
      if (parsed) {
        return parsed;
      }
    } catch {
      // Plain text: Dippr's engineer message before the envelope.
    }
  }
  return { message: firstText };
}

/** The SDK's long-lived server-sent event stream: a GET that accepts text/event-stream. */
const isEventStream = (init?: RequestInit) =>
  (init?.method ?? "GET").toUpperCase() === "GET" &&
  (new Headers(init?.headers).get("accept") ?? "").includes(
    "text/event-stream",
  );

/** Requests give up after timeoutMs, OAuth discovery GETs included; the event stream stays open. */
const boundedFetch =
  (timeoutMs: number): FetchLike =>
  (input, init) => {
    if (isEventStream(init)) {
      return fetch(input, init);
    }
    const deadline = AbortSignal.timeout(timeoutMs);
    return fetch(input, {
      ...init,
      signal: init?.signal
        ? AbortSignal.any([init.signal, deadline])
        : deadline,
    });
  };

/** One MCP session with Dippr for one command. */
export class DipprAppsClient {
  private toolNames?: Promise<Set<string>>;

  private constructor(
    private readonly client: Client,
    /** Dippr serves its sign-in links on the MCP server's own origin. */
    private readonly origin: string,
    private readonly timeoutMs: number,
  ) {}

  /** authProvider sends the person's Dippr token and refreshes it. */
  static async open(
    mcpUrl: string,
    authProvider: OAuthClientProvider,
    timeoutMs = DIPPR_REQUEST_TIMEOUT_MS,
  ): Promise<DipprAppsClient> {
    const url = new URL(mcpUrl);
    if (!safeUrl(url)) {
      throw new Error(`The Dippr MCP URL must be https: ${url.origin}`);
    }
    const transport = new StreamableHTTPClientTransport(url, {
      authProvider,
      fetch: boundedFetch(timeoutMs),
    });
    const client = new Client({ name: "power-user-for-dbt", version: "1" });
    // The SDK closes the client when initialize fails; this also covers a failed transport start.
    try {
      await client.connect(transport, { timeout: timeoutMs });
    } catch (e) {
      await client.close().catch(() => undefined);
      throw e;
    }
    return new DipprAppsClient(client, url.origin, timeoutMs);
  }

  async close(): Promise<void> {
    await this.client.close().catch(() => undefined);
  }

  private async call(
    name: string,
    args: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const result = await this.client.callTool(
      { name, arguments: args },
      undefined,
      { timeout: this.timeoutMs },
    );
    const body = bodyOf(result);
    if (result.isError) {
      throw new DipprRefusal(
        text(body.message_for_user) ??
          text(body.message) ??
          "Dippr refused the request without a reason.",
        {
          code: text(body.code),
          detail: text(body.message),
          nextAction: text(body.next_action),
          requestId: text(body.request_id),
        },
      );
    }
    return body;
  }

  /**
   * Dippr hides its connector tools when the workspace's `app_connectors` flag is off, so
   * a missing list_connectors means connectors are off, not that Dippr is broken.
   */
  async list(): Promise<DipprConnector[]> {
    if (!(await this.has(LIST))) {
      throw new DipprRefusal(DIPPR_CONNECTORS_OFF);
    }
    const body = await this.call(LIST, {});
    if (!Array.isArray(body.connectors)) {
      throw new Error("Dippr's list_connectors answer was not understood.");
    }
    return body.connectors.filter(
      (c): c is DipprConnector =>
        typeof c?.id === "string" && typeof c?.state === "string",
    );
  }

  /** Starts connecting; method is one of the app's sign_in_methods (Dippr's default when omitted). */
  async connect(connector: string, method?: string): Promise<DipprSignIn> {
    const body = await this.call(
      "connect_connector",
      method ? { connector, method } : { connector },
    );
    const done = {
      connector: text(body.connector) ?? connector,
      message_for_user: text(body.message_for_user),
    };
    const link = text(body.sign_in_url);
    if (!link && body.state === "connected") {
      return done;
    }
    let url: URL | undefined;
    try {
      url = link ? new URL(link) : undefined;
    } catch {
      url = undefined;
    }
    // Only a link on this Dippr's own origin is opened: anything else is not Dippr's sign-in.
    if (!url || !safeUrl(url) || url.origin !== this.origin) {
      throw new DipprRefusal(
        "Dippr returned no usable sign-in link, so nothing was opened.",
      );
    }
    return { ...done, sign_in_url: url.toString() };
  }

  /** Asks a workspace admin to allow an app whose state is request_access. */
  async requestAccess(connector: string, reason: string): Promise<void> {
    await this.call(REQUEST, reason ? { connector, reason } : { connector });
  }

  /** Whether Dippr lists this tool to the caller now (tools/list, read once per session). */
  async has(tool: string): Promise<boolean> {
    this.toolNames ??= this.client
      .listTools(undefined, { timeout: this.timeoutMs })
      .then(({ tools }) => new Set(tools.map((t) => t.name)));
    return (await this.toolNames).has(tool);
  }

  /** Called by name: Dippr runs it even while it hides it from tools/list. */
  async disconnect(connector: string): Promise<void> {
    await this.call(DISCONNECT, { connector });
  }

  /** Withdraws the person's pending request for access to an app; called by name like disconnect. */
  async withdraw(connector: string): Promise<void> {
    await this.call(WITHDRAW, { connector });
  }
}

// Notifications render `[text](target)` as a link, including `command:` targets. Text from Dippr
// (names, messages, next steps) is shown as text: the link syntax is broken apart.
const plain = (s: string) => s.replace(/\]\s*\(/g, "] (");
const info = (message: string, ...items: string[]) =>
  window.showInformationMessage(plain(message), ...items);
const warn = (message: string, ...items: string[]) =>
  window.showWarningMessage(plain(message), ...items);
const fail = (message: string, ...items: string[]) =>
  window.showErrorMessage(plain(message), ...items);

const NETWORK_CODES = [
  "ECONNREFUSED",
  "ECONNRESET",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ETIMEDOUT",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "CERT_HAS_EXPIRED",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "SELF_SIGNED_CERT_IN_CHAIN",
];

/** What went wrong, said for the person, and whether signing in again is the fix. */
function explain(e: unknown, origin: string): { say: string; signIn?: true } {
  if (e instanceof DipprRefusal) {
    const next = e.byApiKey ? DIPPR_API_KEY_HINT : e.details.nextAction;
    const id = e.details.requestId;
    return {
      say: [
        e.message,
        next ? `Next: ${next}` : "",
        id ? `(Dippr request id: ${id})` : "",
      ]
        .filter(Boolean)
        .join(" "),
    };
  }
  if (
    e instanceof UnauthorizedError ||
    (e instanceof StreamableHTTPError && (e.code === 401 || e.code === 403))
  ) {
    return { say: DIPPR_SIGN_IN_AGAIN, signIn: true };
  }
  const name = e instanceof Error ? e.name : "";
  if (
    (e instanceof McpError && e.code === ErrorCode.RequestTimeout) ||
    name === "TimeoutError" ||
    name === "AbortError"
  ) {
    return {
      say: `Dippr at ${origin} did not answer in time. Check your network or proxy, then try again.`,
    };
  }
  const cause = record(record(e)?.cause);
  const causeName = cause?.name;
  if (
    (e instanceof TypeError && /fetch failed/i.test(e.message)) ||
    NETWORK_CODES.includes(String(cause?.code)) ||
    causeName === "TimeoutError"
  ) {
    return {
      say: `Could not reach Dippr at ${origin}. Check your network or proxy, and dbt.dipprMcpUrl.`,
    };
  }
  return {
    say: `Dippr could not finish: ${e instanceof Error ? e.message : String(e)}`,
  };
}

/** Shows progress while Dippr is asked something; the person can still use the editor. */
const busy = <T>(title: string, task: () => Promise<T>): Promise<T> =>
  Promise.resolve(
    window.withProgress(
      { location: ProgressLocation.Notification, title },
      () => task(),
    ),
  );

/** A Dev Container, SSH, WSL or Codespaces window: the extension host is not on this machine. */
const inRemoteWindow = () => !!env.remoteName;

type Offer = {
  app: DipprConnector;
  action: "connect" | "reconnect" | "request";
};

/** The palette commands: "Connect an app", "Disconnect an app", "Sign in to/out of Dippr". */
export class DipprAppsCommands {
  private readonly openClient: (
    mcpUrl: string,
    authProvider: OAuthClientProvider,
    timeoutMs: number,
  ) => Promise<DipprAppsClient>;
  private readonly openBrowser: OpenBrowser;
  private readonly timeoutMs: number;

  constructor(
    private readonly secrets: () => SecretStorage,
    options: {
      openClient?: DipprAppsCommands["openClient"];
      openBrowser?: OpenBrowser;
      timeoutMs?: number;
    } = {},
  ) {
    this.openClient = options.openClient ?? DipprAppsClient.open;
    this.openBrowser =
      options.openBrowser ??
      // A string, not a Uri: a Uri writes the query back re-encoded.
      (async (url) => env.openExternal(url as unknown as Uri));
    this.timeoutMs = options.timeoutMs ?? DIPPR_REQUEST_TIMEOUT_MS;
  }

  /** The checked Dippr settings, after telling the person what is missing or wrong. */
  private config(): DipprConfig | undefined {
    let cfg: DipprConfig | undefined;
    try {
      cfg = dipprConfig();
    } catch (e) {
      fail(e instanceof Error ? e.message : String(e));
      return undefined;
    }
    if (!cfg) {
      warn(DIPPR_NOT_CONFIGURED);
    }
    return cfg;
  }

  private sessions() {
    return new DipprSessions(this.secrets());
  }

  /** Signs in to cfg's Dippr: the one a running command already uses, else the configured one. */
  async signIn(cfg = this.config()): Promise<boolean> {
    if (!cfg) {
      return false;
    }
    // The browser's redirect to the loopback listener would not reach a remote extension host.
    if (inRemoteWindow()) {
      fail(DIPPR_REMOTE_WINDOW);
      return false;
    }
    const mcpUrl = cfg.mcpUrl;
    try {
      await window.withProgress(
        {
          location: ProgressLocation.Notification,
          title: "Signing in to Dippr in your browser…",
          cancellable: true,
        },
        (_progress, cancel) =>
          this.sessions().signIn(mcpUrl, this.openBrowser, { cancel }),
      );
    } catch (e) {
      fail(e instanceof Error ? e.message : String(e));
      return false;
    }
    info(DIPPR_SIGNED_IN);
    return true;
  }

  async signOut(): Promise<void> {
    const cfg = this.config();
    if (!cfg) {
      return;
    }
    // The dbt docs sign-in (dipprDbtGeneration.ts) is the same person's. Each is cleared even when
    // clearing the other fails.
    const cleared = await Promise.allSettled([
      this.sessions().signOut(cfg.mcpUrl),
      new DipprSessions(this.secrets(), {
        store: MANAGEMENT_STORE,
      }).signOut(cfg.mcpUrl),
    ]);
    const failed = cleared.find(
      (r): r is PromiseRejectedResult => r.status === "rejected",
    );
    if (failed) {
      throw failed.reason;
    }
    info(DIPPR_SIGNED_OUT);
  }

  /** Asks the person to sign in; true once they have. */
  private async offerSignIn(
    message: string,
    cfg: DipprConfig,
  ): Promise<boolean> {
    if (inRemoteWindow()) {
      warn(`${message} ${DIPPR_REMOTE_WINDOW}`);
      return false;
    }
    const choice = await warn(message, DIPPR_SIGN_IN);
    return choice === DIPPR_SIGN_IN && this.signIn(cfg);
  }

  private async withClient(
    fn: (c: DipprAppsClient) => Promise<void>,
  ): Promise<void> {
    const cfg = this.config();
    if (!cfg) {
      return;
    }
    const sessions = this.sessions();
    // Dippr refuses an API key for these steps, so a key alone never reaches Dippr.
    if (
      !(await sessions.signedIn(cfg.mcpUrl)) &&
      !(await this.offerSignIn(
        cfg.apiKey ? DIPPR_KEY_ONLY : DIPPR_SIGN_IN_NEEDED,
        cfg,
      ))
    ) {
      return;
    }
    let client: DipprAppsClient | undefined;
    try {
      client = await busy("Connecting to Dippr…", () =>
        this.openClient(
          cfg.mcpUrl,
          sessions.provider(cfg.mcpUrl),
          this.timeoutMs,
        ),
      );
      await fn(client);
    } catch (e) {
      // DipprSignInNeeded: the sign-in lapsed and could not be refreshed.
      const why =
        e instanceof DipprSignInNeeded
          ? { say: `${DIPPR_SIGN_IN_NEEDED} Sign in again.`, signIn: true }
          : explain(e, new URL(cfg.mcpUrl).origin);
      if (!why.signIn) {
        fail(why.say);
        return;
      }
      if (await this.offerSignIn(why.say, cfg)) {
        info(`${DIPPR_SIGNED_IN} Run the command again.`);
      }
    } finally {
      await client?.close();
    }
  }

  private async pickToConnect(
    client: DipprAppsClient,
  ): Promise<Offer | undefined> {
    const apps = await busy("Asking Dippr for your apps…", () => client.list());
    const offers = apps.flatMap((app): Offer[] => {
      const action = offerFor(app);
      return action ? [{ app, action }] : [];
    });
    if (offers.length === 0) {
      info("No app is left that you can connect or ask for.");
      return undefined;
    }
    const chosen = await window.showQuickPick(
      offers.map((o) => ({
        label: o.app.name || o.app.id,
        description: [o.app.category, OFFER_LABELS[o.action](o.app)]
          .filter(Boolean)
          .join(" · "),
        detail: o.app.summary,
        offer: o,
      })),
      { placeHolder: "Connect which app through Dippr?" },
    );
    return chosen?.offer;
  }

  async connectApp(): Promise<void> {
    await this.withClient(async (client) => {
      const offer = await this.pickToConnect(client);
      if (!offer) {
        return;
      }
      const { app } = offer;
      if (offer.action === "request") {
        await this.requestAccess(client, app);
        return;
      }
      const methods = app.sign_in_methods ?? [];
      let method: string | undefined;
      if (methods.length > 1) {
        const chosen = await window.showQuickPick(
          methods.map((m) => ({ label: methodLabel(m), method: m })),
          { placeHolder: `How do you want to connect ${app.name || app.id}?` },
        );
        if (!chosen) {
          return;
        }
        method = chosen.method;
      }
      const s = await busy(
        `Asking Dippr to connect ${app.name || app.id}…`,
        () => client.connect(app.id, method),
      );
      if (!s.sign_in_url) {
        info(s.message_for_user ?? `${app.name || app.id} is connected.`);
        return;
      }
      await this.openSignInLink(s.sign_in_url, app, s.message_for_user);
    });
  }

  /**
   * Opens Dippr's one-use link. When VS Code cannot open the browser (a remote window, a
   * declined prompt), the person can copy the link or try again; the link itself is never logged.
   */
  private async openSignInLink(
    link: string,
    app: DipprConnector,
    message?: string,
  ) {
    const name = app.name || app.id;
    for (;;) {
      let opened = false;
      try {
        opened = await this.openBrowser(link);
      } catch {
        opened = false;
      }
      if (opened) {
        info(message ?? `Finish connecting ${name} in your browser.`);
        return;
      }
      const choice = await fail(
        `VS Code could not open your browser to connect ${name}.`,
        DIPPR_COPY_LINK,
        DIPPR_RETRY,
      );
      if (choice === DIPPR_COPY_LINK) {
        await env.clipboard.writeText(link);
        info(
          `Copied the sign-in link. Open it in your browser to connect ${name}; it works once and expires soon.`,
        );
        return;
      }
      if (choice !== DIPPR_RETRY) {
        return;
      }
    }
  }

  private async requestAccess(client: DipprAppsClient, app: DipprConnector) {
    const name = app.name || app.id;
    const reason = await window.showInputBox({
      prompt: `Your workspace admin must allow ${name} first. Why do you need it? Admins see this (optional).`,
      validateInput: (v) =>
        [...v.trim()].length > MAX_REASON
          ? `Keep the reason to ${MAX_REASON} characters.`
          : undefined,
    });
    if (reason === undefined) {
      return;
    }
    await busy(`Asking for access to ${name}…`, () =>
      client.requestAccess(app.id, reason.trim()),
    );
    info(
      `Asked your Dippr admin for access to ${name}. Run Connect an app again once they allow it.`,
    );
  }

  /**
   * Disconnects an app or withdraws an access request. Dippr keeps both working with connectors
   * off, when it cannot list apps, so then the person names the app instead of picking it.
   */
  async disconnectApp(): Promise<void> {
    await this.withClient(async (client) => {
      const chosen = (await busy("Connecting to Dippr…", () =>
        client.has(LIST),
      ))
        ? await this.pickToGiveBack(client)
        : await this.nameToGiveBack();
      if (!chosen) {
        return;
      }
      const name = chosen.name || chosen.id;
      if (chosen.action === WITHDRAW) {
        await busy(`Withdrawing your request for ${name}…`, () =>
          client.withdraw(chosen.id),
        );
        info(`Your request for access to ${name} was withdrawn.`);
        return;
      }
      await busy(`Disconnecting ${name}…`, () => client.disconnect(chosen.id));
      info(`${name} disconnected.`);
    });
  }

  private async pickToGiveBack(
    client: DipprAppsClient,
  ): Promise<GiveBack | undefined> {
    const apps = (
      await busy("Asking Dippr for your apps…", () => client.list())
    ).flatMap((a): GiveBack[] => {
      if (holdsConnection(a)) {
        return [{ id: a.id, name: a.name, action: DISCONNECT }];
      }
      return a.state === "requested"
        ? [{ id: a.id, name: a.name, action: WITHDRAW }]
        : [];
    });
    if (apps.length === 0) {
      info("No app is connected and no access request is waiting.");
      return undefined;
    }
    const chosen = await window.showQuickPick(
      apps.map((a) => ({
        label: a.name || a.id,
        description:
          a.action === WITHDRAW
            ? "access requested · withdraw the request"
            : "connected · disconnect",
        app: a,
      })),
      { placeHolder: "Disconnect which app?" },
    );
    return chosen?.app;
  }

  /** Connectors off: Dippr lists none of its connector tools but runs these two by name. */
  private async nameToGiveBack(): Promise<GiveBack | undefined> {
    const typed = await window.showInputBox({
      prompt: DIPPR_NAME_THE_APP,
      placeHolder: "linear",
      validateInput: (v) =>
        APP_ID.test(v.trim())
          ? undefined
          : "An app id is lowercase letters, digits and hyphens.",
    });
    const id = typed?.trim();
    if (!id) {
      return undefined;
    }
    const chosen = await window.showQuickPick(
      [
        { label: "Disconnect it", action: DISCONNECT },
        { label: "Withdraw my access request", action: WITHDRAW },
      ],
      { placeHolder: `What should Dippr do with ${id}?` },
    );
    return chosen && { id, action: chosen.action };
  }
}

type GiveBack = {
  id: string;
  name?: string;
  action: typeof DISCONNECT | typeof WITHDRAW;
};

const METHOD_LABELS: Record<string, string> = {
  oauth: "Sign in with the app",
  api_key: "Use a personal API key",
  none: "Turn it on (no sign-in)",
};
const methodLabel = (m: string) => METHOD_LABELS[m] ?? m;

const OFFER_LABELS: Record<Offer["action"], (a: DipprConnector) => string> = {
  connect: (a) => a.state,
  reconnect: () => "reconnect",
  request: () => "ask an admin for access",
};

/** Connected means the person's own connection works: Dippr's connection_status alone. */
const connected = (a: DipprConnector) => a.connection_status === "connected";

/** A connection Dippr holds for the person, working or not: one they can disconnect. */
const holdsConnection = (a: DipprConnector) =>
  connected(a) || a.connection_status === "reconnect_needed";

/** What Connect offers for an app; undefined when it offers nothing (connected, requested, blocked). */
function offerFor(a: DipprConnector): Offer["action"] | undefined {
  if (connected(a)) {
    return undefined;
  }
  if (a.connection_status === "reconnect_needed" || a.state === "connected") {
    return "reconnect";
  }
  if (CONNECTABLE.includes(a.state)) {
    return "connect";
  }
  return a.state === REQUESTABLE ? "request" : undefined;
}
