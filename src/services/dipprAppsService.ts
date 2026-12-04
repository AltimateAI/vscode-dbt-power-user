// Connecting a person's apps (Linear, GitHub, Jira, ...) through their Dippr workspace (AI-11861).
// Dippr's MCP server owns the flow: `list_connectors`, `connect_connector` (a one-use sign-in link
// opened in the person's browser) and `disconnect_connector`. The extension never sees a vendor
// token; it relays the link and Dippr's refusals.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { env, Uri, window, workspace } from "vscode";

export type DipprConfig = { mcpUrl: string; apiKey: string };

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

export type DipprSignIn = {
  connector: string;
  sign_in_url: string;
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
  /** Dippr API keys act as their own service user, not as the person (AI-11771). */
  get byApiKey(): boolean {
    return /api key|service user/i.test(
      `${this.message} ${this.nextAction ?? ""}`,
    );
  }
}

export const DIPPR_NOT_CONFIGURED =
  "Dippr is not configured. Connect to Dippr first (dbt.dipprMcpUrl and dbt.dipprApiKey).";
export const DIPPR_CONNECTORS_OFF =
  "Connectors aren't enabled for this Dippr workspace. Ask your Dippr admin.";
export const DIPPR_API_KEY_HINT =
  "Dippr API keys act as their own service user, not as you, so they cannot connect your apps yet. Sign in to Dippr as yourself, or ask Altimate chat to connect the app.";

const text = (v: unknown): string | undefined =>
  typeof v === "string" && v.trim() !== "" ? v.trim() : undefined;

/** dbt.dipprMcpUrl and dbt.dipprApiKey, else DIPPR_MCP_URL and DIPPR_API_KEY. */
export function dipprConfig(): DipprConfig | undefined {
  const settings = workspace.getConfiguration("dbt");
  const mcpUrl =
    text(settings.get<string>("dipprMcpUrl")) ??
    text(process.env.DIPPR_MCP_URL);
  const apiKey =
    text(settings.get<string>("dipprApiKey")) ??
    text(process.env.DIPPR_API_KEY);
  return mcpUrl && apiKey ? { mcpUrl, apiKey } : undefined;
}

const isLocal = (u: URL) => ["localhost", "127.0.0.1"].includes(u.hostname);
const safeUrl = (u: URL) =>
  u.protocol === "https:" || (u.protocol === "http:" && isLocal(u));

/** One MCP session with Dippr for one command. */
export class DipprAppsClient {
  private constructor(private readonly client: Client) {}

  static async open(cfg: DipprConfig): Promise<DipprAppsClient> {
    const url = new URL(cfg.mcpUrl);
    if (!safeUrl(url)) {
      throw new Error(`The Dippr MCP URL must be https: ${url.origin}`);
    }
    const transport = new StreamableHTTPClientTransport(url, {
      requestInit: { headers: { Authorization: `Bearer ${cfg.apiKey}` } },
    });
    const client = new Client({ name: "power-user-for-dbt", version: "1" });
    await client.connect(transport);
    return new DipprAppsClient(client);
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
    const { tools } = await this.client.listTools();
    if (!tools.some((t) => t.name === "list_connectors")) {
      throw new DipprRefusal(DIPPR_CONNECTORS_OFF);
    }
    const body = await this.call("list_connectors", {});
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
    const link = text(body.sign_in_url);
    if (!link || !safeUrl(new URL(link))) {
      throw new DipprRefusal(
        "Dippr returned no usable sign-in link, so nothing was opened.",
      );
    }
    return {
      connector: text(body.connector) ?? connector,
      sign_in_url: link,
      message_for_user: text(body.message_for_user),
    };
  }

  async disconnect(connector: string): Promise<void> {
    await this.call("disconnect_connector", { connector });
  }
}

/** The two palette commands: "Connect an app" and "Disconnect an app". */
export class DipprAppsCommands {
  constructor(
    private readonly openClient: (
      cfg: DipprConfig,
    ) => Promise<DipprAppsClient> = DipprAppsClient.open,
  ) {}

  private async withClient(
    fn: (c: DipprAppsClient) => Promise<void>,
  ): Promise<void> {
    const cfg = dipprConfig();
    if (!cfg) {
      window.showWarningMessage(DIPPR_NOT_CONFIGURED);
      return;
    }
    let client: DipprAppsClient | undefined;
    try {
      client = await this.openClient(cfg);
      await fn(client);
    } catch (e) {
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
        description: a.category ? `${a.category} · ${a.state}` : a.state,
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
        (a) => !connected(a) && a.state !== "blocked",
        "Connect which app through Dippr?",
        "Every app you can connect is already connected.",
      );
      if (!app) {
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
      await env.openExternal(Uri.parse(s.sign_in_url));
      window.showInformationMessage(
        s.message_for_user ??
          `Finish connecting ${app.name || app.id} in your browser.`,
      );
    });
  }

  async disconnectApp(): Promise<void> {
    await this.withClient(async (client) => {
      const app = await this.pick(
        client,
        connected,
        "Disconnect which app?",
        "No app is connected.",
      );
      if (!app) {
        return;
      }
      await client.disconnect(app.id);
      window.showInformationMessage(`${app.name || app.id} disconnected.`);
    });
  }
}

const METHOD_LABELS: Record<string, string> = {
  oauth: "Sign in with the app",
  api_key: "Use a personal API key",
  none: "Turn it on (no sign-in)",
};
const methodLabel = (m: string) => METHOD_LABELS[m] ?? m;

const connected = (a: DipprConnector) =>
  a.state === "connected" || a.connection_status === "connected";
