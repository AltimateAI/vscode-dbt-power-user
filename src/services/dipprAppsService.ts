// Connecting a person's apps (Linear, GitHub, Jira, ...) through their Dippr workspace.
// Dippr's MCP server owns the flow: `list_connectors`, `connect_connector` (a one-use sign-in link
// opened in the person's browser) and `disconnect_connector`. The extension never sees a vendor
// token; it relays the link and Dippr's refusals. Dippr does all of this only for a person signed in
// with Dippr OAuth (dipprSignIn.ts), never for an API key.
import type { OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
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

export class DipprRefusal extends Error {
  constructor(
    message: string,
    readonly code?: string,
    readonly nextAction?: string,
  ) {
    super(message);
    this.name = "DipprRefusal";
  }
  /** Dippr API keys act as their own service user, not as the person. */
  get byApiKey(): boolean {
    return /api key|service user/i.test(
      `${this.message} ${this.nextAction ?? ""}`,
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

const text = (v: unknown): string | undefined =>
  typeof v === "string" && v.trim() !== "" ? v.trim() : undefined;

/** The context key that shows the Dippr commands in the palette once a Dippr URL is set. */
export const DIPPR_CONFIGURED_CONTEXT = "dbtPowerUser.dipprConfigured";

/** Keeps DIPPR_CONFIGURED_CONTEXT in step with dbt.dipprMcpUrl. */
export function watchDipprConfigured(): Disposable {
  const update = () =>
    commands.executeCommand(
      "setContext",
      DIPPR_CONFIGURED_CONTEXT,
      dipprUrl() !== undefined,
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

// Dippr's connector tools. With the workspace's `app_connectors` flag off, Dippr hides all of them
// but disconnect and withdraw, so a person can always give access back.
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

/** One MCP session with Dippr for one command. */
export class DipprAppsClient {
  private toolNames?: Promise<Set<string>>;

  private constructor(
    private readonly client: Client,
    /** Dippr serves its sign-in links on the MCP server's own origin. */
    private readonly origin: string,
  ) {}

  /** authProvider sends the person's Dippr token and refreshes it. */
  static async open(
    mcpUrl: string,
    authProvider: OAuthClientProvider,
  ): Promise<DipprAppsClient> {
    const url = new URL(mcpUrl);
    if (!safeUrl(url)) {
      throw new Error(`The Dippr MCP URL must be https: ${url.origin}`);
    }
    const transport = new StreamableHTTPClientTransport(url, { authProvider });
    const client = new Client({ name: "power-user-for-dbt", version: "1" });
    await client.connect(transport);
    return new DipprAppsClient(client, url.origin);
  }

  async close(): Promise<void> {
    await this.client.close().catch(() => undefined);
  }

  private async call(
    name: string,
    args: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const result = await this.client.callTool({ name, arguments: args });
    let body: unknown = result.structuredContent;
    if (!body) {
      const content = Array.isArray(result.content) ? result.content : [];
      const first = content.find(
        (c): c is { type: "text"; text: string } =>
          typeof c === "object" && c !== null && c.type === "text",
      );
      try {
        body = JSON.parse(first?.text ?? "");
      } catch {
        body = { message: first?.text };
      }
    }
    const obj =
      body && typeof body === "object" ? (body as Record<string, unknown>) : {};
    if (result.isError) {
      const err = (
        obj.error && typeof obj.error === "object" ? obj.error : obj
      ) as Record<string, unknown>;
      throw new DipprRefusal(
        text(err.message_for_user) ??
          text(err.message) ??
          "Dippr refused the request without a reason.",
        text(err.code),
        text(err.next_action),
      );
    }
    return obj;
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

  /** Whether Dippr offers this tool to the caller now (tools/list, read once per session). */
  async has(tool: string): Promise<boolean> {
    this.toolNames ??= this.client
      .listTools()
      .then(({ tools }) => new Set(tools.map((t) => t.name)));
    return (await this.toolNames).has(tool);
  }

  async disconnect(connector: string): Promise<void> {
    await this.call(DISCONNECT, { connector });
  }

  /** Withdraws the person's pending request for access to an app. */
  async withdraw(connector: string): Promise<void> {
    await this.call(WITHDRAW, { connector });
  }
}

/** The palette commands: "Connect an app", "Disconnect an app", "Sign in to/out of Dippr". */
export class DipprAppsCommands {
  constructor(
    private readonly secrets: () => SecretStorage,
    private readonly openClient: (
      mcpUrl: string,
      authProvider: OAuthClientProvider,
    ) => Promise<DipprAppsClient> = DipprAppsClient.open,
    private readonly openBrowser: OpenBrowser = async (url) =>
      // A string, not a Uri: a Uri writes the query back re-encoded.
      env.openExternal(url as unknown as Uri),
  ) {}

  /** The checked Dippr settings, after telling the person what is missing or wrong. */
  private config(): DipprConfig | undefined {
    let cfg: DipprConfig | undefined;
    try {
      cfg = dipprConfig();
    } catch (e) {
      window.showErrorMessage(e instanceof Error ? e.message : String(e));
      return undefined;
    }
    if (!cfg) {
      window.showWarningMessage(DIPPR_NOT_CONFIGURED);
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
      window.showErrorMessage(e instanceof Error ? e.message : String(e));
      return false;
    }
    window.showInformationMessage(DIPPR_SIGNED_IN);
    return true;
  }

  async signOut(): Promise<void> {
    const cfg = this.config();
    if (!cfg) {
      return;
    }
    await this.sessions().signOut(cfg.mcpUrl);
    window.showInformationMessage(DIPPR_SIGNED_OUT);
  }

  /** Asks the person to sign in; true once they have. */
  private async offerSignIn(
    message: string,
    cfg: DipprConfig,
  ): Promise<boolean> {
    const choice = await window.showWarningMessage(message, DIPPR_SIGN_IN);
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
      client = await this.openClient(cfg.mcpUrl, sessions.provider(cfg.mcpUrl));
      await fn(client);
    } catch (e) {
      if (e instanceof DipprSignInNeeded) {
        // The sign-in lapsed and could not be refreshed.
        if (
          await this.offerSignIn(`${DIPPR_SIGN_IN_NEEDED} Sign in again.`, cfg)
        ) {
          window.showInformationMessage(
            `${DIPPR_SIGNED_IN} Run the command again.`,
          );
        }
        return;
      }
      const message = e instanceof Error ? e.message : String(e);
      const refusal = e instanceof DipprRefusal ? e : undefined;
      const next = refusal?.byApiKey ? DIPPR_API_KEY_HINT : refusal?.nextAction;
      window.showErrorMessage(next ? `${message} Next: ${next}` : message);
    } finally {
      await client?.close();
    }
  }

  private async pick(
    client: DipprAppsClient,
    keep: (c: DipprConnector) => boolean,
    placeHolder: string,
    none: string,
  ): Promise<DipprConnector | undefined> {
    const apps = (await client.list()).filter(keep);
    if (apps.length === 0) {
      window.showInformationMessage(none);
      return undefined;
    }
    const chosen = await window.showQuickPick(
      apps.map((a) => ({
        label: a.name || a.id,
        description: [
          a.category,
          a.state === REQUESTABLE ? "ask an admin for access" : a.state,
        ]
          .filter(Boolean)
          .join(" · "),
        detail: a.summary,
        app: a,
      })),
      { placeHolder },
    );
    return chosen?.app;
  }

  async connectApp(): Promise<void> {
    await this.withClient(async (client) => {
      const app = await this.pick(
        client,
        (a) =>
          !connected(a) &&
          (CONNECTABLE.includes(a.state) || a.state === REQUESTABLE),
        "Connect which app through Dippr?",
        "No app is left that you can connect or ask for.",
      );
      if (!app) {
        return;
      }
      if (app.state === REQUESTABLE) {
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
      const s = await client.connect(app.id, method);
      if (!s.sign_in_url) {
        window.showInformationMessage(
          s.message_for_user ?? `${app.name || app.id} is connected.`,
        );
        return;
      }
      await env.openExternal(Uri.parse(s.sign_in_url));
      window.showInformationMessage(
        s.message_for_user ??
          `Finish connecting ${app.name || app.id} in your browser.`,
      );
    });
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
    await client.requestAccess(app.id, reason.trim());
    window.showInformationMessage(
      `Asked your Dippr admin for access to ${name}. Run Connect an app again once they allow it.`,
    );
  }

  /**
   * Disconnects an app or withdraws an access request. Dippr keeps both working with connectors
   * off, when it cannot list apps, so then the person names the app instead of picking it.
   */
  async disconnectApp(): Promise<void> {
    await this.withClient(async (client) => {
      const chosen = (await client.has(LIST))
        ? await this.pickToGiveBack(client)
        : await this.nameToGiveBack(client);
      if (!chosen) {
        return;
      }
      const name = chosen.name || chosen.id;
      if (chosen.action === WITHDRAW) {
        await client.withdraw(chosen.id);
        window.showInformationMessage(
          `Your request for access to ${name} was withdrawn.`,
        );
        return;
      }
      await client.disconnect(chosen.id);
      window.showInformationMessage(`${name} disconnected.`);
    });
  }

  private async pickToGiveBack(
    client: DipprAppsClient,
  ): Promise<GiveBack | undefined> {
    const apps = (await client.list()).flatMap((a): GiveBack[] => {
      if (connected(a)) {
        return [{ id: a.id, name: a.name, action: DISCONNECT }];
      }
      return a.state === "requested"
        ? [{ id: a.id, name: a.name, action: WITHDRAW }]
        : [];
    });
    if (apps.length === 0) {
      window.showInformationMessage(
        "No app is connected and no access request is waiting.",
      );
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

  private async nameToGiveBack(
    client: DipprAppsClient,
  ): Promise<GiveBack | undefined> {
    const actions = [
      { label: "Disconnect it", action: DISCONNECT },
      { label: "Withdraw my access request", action: WITHDRAW },
    ];
    const offered: typeof actions = [];
    for (const a of actions) {
      if (await client.has(a.action)) {
        offered.push(a);
      }
    }
    if (offered.length === 0) {
      throw new DipprRefusal(DIPPR_CONNECTORS_OFF);
    }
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
    const chosen =
      offered.length === 1
        ? offered[0]
        : await window.showQuickPick(offered, {
            placeHolder: `What should Dippr do with ${id}?`,
          });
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

const connected = (a: DipprConnector) =>
  a.state === "connected" || a.connection_status === "connected";
