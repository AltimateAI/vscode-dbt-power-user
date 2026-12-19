import { NotebookProviders } from "@lib";
import * as path from "path";
import {
  commands,
  Disposable,
  ExtensionContext,
  Uri,
  window,
  workspace,
} from "vscode";
import { AltimateRequest } from "./altimate";
import { AutocompletionProviders } from "./autocompletion_provider";
import { CodeLensProviders } from "./code_lens_provider";
import { VSCodeCommands } from "./commands";
import { CommentProviders } from "./comment_provider";
import { ContentProviders } from "./content_provider";
import { DBTProjectContainer } from "./dbt_client/dbtProjectContainer";
import {
  getDbtIntegrationMode,
  readConfiguredDbtIntegration,
} from "./dbt_client/integrationMode";
import { IntegrationModeService } from "./dbt_client/integrationModeService";
import { SourceWatcherCheck } from "./dbt_client/sourceWatcherCheck";
import { DefinitionProviders } from "./definition_provider";
import { DocumentFormattingEditProviders } from "./document_formatting_edit_provider";
import { HoverProviders } from "./hover_provider";
import { DbtPowerUserMcpServer } from "./mcp";
import { DbtPowerUserActionsCenter } from "./quickpick";
import { AltimateAuthService } from "./services/altimateAuthService";
import {
  AltimateConnectService,
  AUTH_CALLBACK_PATH,
  SETUP_CALLBACK_PATH,
  WORKSPACE_CALLBACK_PATH,
} from "./services/altimateConnectService";
import {
  clearCachedCredits,
  fetchAndCacheCredits,
  handleExecutionsExhausted,
  updateCachedAvailableExecutions,
} from "./services/creditsService";
import {
  noteAltimateCredentialsChanged,
  showDipprMigrationNotice,
} from "./services/dipprMigrationNotice";
import { StatusBars } from "./statusbar";
import { TelemetryService } from "./telemetry";
import { TelemetryEvents } from "./telemetry/events";
import { TreeviewProviders } from "./treeview_provider";
import { ValidationProvider } from "./validation_provider";
import { WebviewViewProviders } from "./webview_provider";
import { WhatsNewPanel } from "./webview_provider/whatsNewPanel";

enum PromptAnswer {
  YES = "Yes",
  NO = "No",
}

const POWER_USER_EXTENSION_MARKER = "innoverio.vscode-dbt-power-user";

// `process.on("unhandledRejection")` fires for every rejection in the
// extension host — including rejections originating in other extensions
// (GitLens, Ruff, SQLFluff, VS Code core RPC, etc.) that happen to be
// loaded in the same process. Without filtering, our `catchAllError`
// telemetry attributes other vendors' failures to power-user, inflating
// our error volume by ~5-10x and polluting triage. Restrict forwarding
// to rejections whose stack points at the published extension directory.
export function isPowerUserRejection(reason: unknown): boolean {
  if (reason === null || reason === undefined) {
    return false;
  }
  const stack = (reason as { stack?: unknown }).stack;
  return (
    typeof stack === "string" && stack.includes(POWER_USER_EXTENSION_MARKER)
  );
}

/**
 * A project's dbt major version, undefined when its reader throws: this
 * runs inside the container's rebuild event, whose other listeners and
 * bookkeeping must still run.
 */
function dbtMajorVersion(project: {
  getDBTVersion(): number[] | undefined;
}): number | undefined {
  try {
    return project.getDBTVersion()?.[0];
  } catch {
    return undefined;
  }
}

/** The interpreter selected for a project; reading it can throw. */
function selectedInterpreter(project: {
  getPythonPath(): string | undefined;
}): string | undefined {
  try {
    return project.getPythonPath();
  } catch {
    return undefined;
  }
}

export class DBTPowerUserExtension implements Disposable {
  static DBT_SQL_SELECTOR = [
    { language: "jinja-sql", scheme: "file" },
    { language: "sql", scheme: "file" },
    { language: "jinja-sql", scheme: "untitled" },
    { language: "jinja-sql", scheme: "vscode-notebook-cell" },
  ];
  static DBT_YAML_SELECTOR = [
    { language: "yaml", scheme: "file" },
    { language: "jinja-yaml", scheme: "file" },
  ];
  static DBT_YAML_SQL_SELECTOR = [
    { language: "jinja-sql", scheme: "file" },
    { language: "sql", scheme: "file" },
    { language: "yaml", scheme: "file" },
    { language: "jinja-yaml", scheme: "file" },
  ];

  private disposables: Disposable[] = [];

  constructor(
    private dbtProjectContainer: DBTProjectContainer,
    private webviewViewProviders: WebviewViewProviders,
    private autocompletionProviders: AutocompletionProviders,
    private definitionProviders: DefinitionProviders,
    private vscodeCommands: VSCodeCommands,
    private treeviewProviders: TreeviewProviders,
    private contentProviders: ContentProviders,
    private codeLensProviders: CodeLensProviders,
    private documentFormattingEditProviders: DocumentFormattingEditProviders,
    private statusBars: StatusBars,
    private puStatusBars: DbtPowerUserActionsCenter,
    private telemetry: TelemetryService,
    private hoverProviders: HoverProviders,
    private validationProvider: ValidationProvider,
    private commentProviders: CommentProviders,
    private notebookProviders: NotebookProviders,
    private mcpServer: DbtPowerUserMcpServer,
    private altimateRequest: AltimateRequest,
    private altimateAuthService: AltimateAuthService,
    private whatsNewPanel: WhatsNewPanel,
    private altimateConnectService: AltimateConnectService,
    private integrationModeService: IntegrationModeService,
    private sourceWatcherCheck: SourceWatcherCheck,
  ) {
    this.disposables.push(
      this.dbtProjectContainer,
      this.webviewViewProviders,
      this.definitionProviders,
      this.autocompletionProviders,
      this.treeviewProviders,
      this.contentProviders,
      this.codeLensProviders,
      this.vscodeCommands,
      this.documentFormattingEditProviders,
      this.statusBars,
      this.puStatusBars,
      this.telemetry,
      this.hoverProviders,
      this.validationProvider,
      this.commentProviders,
      this.notebookProviders,
      this.mcpServer,
      this.whatsNewPanel,
      this.altimateConnectService,
      this.integrationModeService,
      this.sourceWatcherCheck,
    );
  }

  /**
   * The extension is deactivating: VS Code waits for this, so a trial parse
   * in progress is stopped and its scratch folder removed before the
   * extension host exits.
   */
  deactivate(): Promise<void> {
    return this.integrationModeService.stopTrial();
  }

  dispose() {
    while (this.disposables.length) {
      const x = this.disposables.pop();
      if (x) {
        x.dispose();
      }
    }
  }

  async activate(context: ExtensionContext): Promise<void> {
    try {
      // The webview view providers are registered when the container builds
      // them, before `activate` runs, so VS Code can resolve a view it is
      // restoring (the lineage view after a window reload) at any point from
      // here on. Those providers read `extensionUri` off the project
      // container, which dereferences the context set here: it has to be set
      // before the first `await` below yields to the event loop, or a restore
      // that lands during that await throws
      // "Cannot read properties of undefined (reading 'extensionUri')".
      this.dbtProjectContainer.setContext(context);

      // VS Code's `@vscode/extension-telemetry` library auto-emits an
      // `unhandlederror` event for uncaught promise rejections, but it only
      // captures `name`/`message`/`stack` (baseTelemetrySender.sendErrorData)
      // and skips `error.code`. That makes IPC failures like `Channel
      // closed` (errno `ERR_IPC_CHANNEL_CLOSED`), `EPIPE`, `EBADF`, etc.
      // indistinguishable from each other in App Insights — all just show
      // up with `name="Error"` and `message="Channel closed"`.
      //
      // Route uncaught rejections through `sendTelemetryError` in addition,
      // so they pick up our consistent `error_name` / `error_message` /
      // `error_code` fields plus `dbtIntegrationMode` / `instanceName` /
      // `localMode`. The upstream `unhandlederror` event keeps firing in
      // parallel — both events stream to App Insights, queryable separately.
      //
      // Filter to rejections whose stack originates in our extension; see
      // `isPowerUserRejection` above for the rationale.
      const onUnhandledRejection = (reason: unknown) => {
        if (!isPowerUserRejection(reason)) {
          return;
        }
        try {
          this.telemetry.sendTelemetryError("catchAllError", reason);
        } catch {
          // Telemetry failures must never re-enter the rejection path.
        }
      };
      process.on("unhandledRejection", onUnhandledRejection);
      context.subscriptions.push({
        dispose: () => process.off("unhandledRejection", onUnhandledRejection),
      });

      const telemetry = this.telemetry;
      const altimateConnectService = this.altimateConnectService;
      context.subscriptions.push(
        window.registerUriHandler({
          handleUri(uri: Uri): void {
            if (
              uri.path === AUTH_CALLBACK_PATH ||
              uri.path === SETUP_CALLBACK_PATH ||
              uri.path === WORKSPACE_CALLBACK_PATH
            ) {
              void altimateConnectService.handleUri(uri);
            } else if (uri.path === "/troubleshoot") {
              const params = new URLSearchParams(uri.query);
              const errorMessage = params.get("error") ?? "";
              const source = params.get("source") ?? "dbt";
              telemetry.sendTelemetryEvent(
                TelemetryEvents["AltimateCode/TroubleshootCodeActionClick"],
                { source },
              );
              commands.executeCommand("altimate.troubleshootError", {
                errorMessage,
                source,
                filePath: "",
                lineNumber: 0,
              });
            }
          },
        }),
      );

      await this.mcpServer.updateMcpExtensionApi();
      this.dbtProjectContainer.initializeWalkthrough();
      // Settles once the open decision is made; it never rejects.
      void this.whatsNewPanel.checkAndShowOnActivation();
      // Ask to reload the window if the dbt integration changes
      workspace.onDidChangeConfiguration((e) => {
        if (!e.affectsConfiguration("dbt")) {
          return;
        }
        // An open Dippr migration prompt belongs to the account it was shown for.
        if (
          e.affectsConfiguration("dbt.altimateAiKey") ||
          e.affectsConfiguration("dbt.altimateInstanceName") ||
          e.affectsConfiguration("dbt.altimateUrl")
        ) {
          noteAltimateCredentialsChanged();
        }
        // Credentials changed (sign-in / sign-out / instance switch): the initial
        // activation fetch is gated on auth and never retried, so refresh here.
        if (
          e.affectsConfiguration("dbt.altimateAiKey") ||
          e.affectsConfiguration("dbt.altimateInstanceName")
        ) {
          if (this.altimateAuthService.isAuthenticated()) {
            void fetchAndCacheCredits(this.altimateRequest);
          } else {
            clearCachedCredits();
          }
        }
        if (
          e.affectsConfiguration("dbt.dbtIntegration") &&
          ["core", "cloud", "corecommand", "fusion"].includes(
            readConfiguredDbtIntegration().value,
          ) &&
          this.integrationModeService.needsReload()
        ) {
          commands.executeCommand("workbench.action.reloadWindow");
        }
      });
      try {
        // Before detection: the mode decides which dbt is looked for.
        await this.integrationModeService.resolve(
          context.workspaceState,
          context.globalState,
        );
      } catch (error) {
        this.telemetry.sendTelemetryError("dbtIntegrationModeError", error);
      }
      if (["core", "corecommand"].includes(getDbtIntegrationMode())) {
        // A project that read dbt 1.x shows dbt Core works on this machine:
        // other windows aren't switched to dbt Fusion for a while.
        context.subscriptions.push(
          this.dbtProjectContainer.onProjectRebuildManifestStatusChange(
            ({ project, inProgress }) => {
              if (!inProgress && dbtMajorVersion(project) === 1) {
                void this.integrationModeService
                  .dbtCoreWorked(selectedInterpreter(project))
                  .catch((error) =>
                    this.telemetry.sendTelemetryError(
                      "dbtIntegrationDbtCoreWorkedError",
                      error,
                    ),
                  );
              }
            },
          ),
        );
      }
      if (this.integrationModeService.autoSwitched) {
        // Subscribed before the projects start, so each one's first rebuild is seen.
        context.subscriptions.push(
          this.dbtProjectContainer.onProjectRebuildManifestStatusChange(
            ({ project, inProgress }) =>
              void this.integrationModeService
                .rebuildStatusChanged({
                  root: project.projectRoot.fsPath,
                  name: project.getProjectName(),
                  inProgress,
                  errorCount: inProgress
                    ? 0
                    : project.rebuildManifestErrorCount(),
                })
                .catch((error) =>
                  this.telemetry.sendTelemetryError(
                    "dbtIntegrationAutoSwitchParseFailedError",
                    error,
                  ),
                ),
          ),
        );
      }
      await this.dbtProjectContainer.detectDBT();
      // After detection: where dbt Core mode can't start, detection already
      // showed why the window was held, as its "dbt is not installed" error.
      void this.integrationModeService
        .notifySwitchHeld()
        .catch((error) =>
          this.telemetry.sendTelemetryError(
            "dbtIntegrationSwitchHeldNoticeError",
            error,
          ),
        );
      await this.dbtProjectContainer.initializeDBTProjects();
      const notifyAutoSwitch = (roots: Uri[]) =>
        void this.integrationModeService
          .notifyProjects(
            roots.map((root) => ({
              root: root.fsPath,
              name: path.basename(root.fsPath),
            })),
          )
          .catch((error) =>
            this.telemetry.sendTelemetryError(
              "dbtIntegrationAutoSwitchNoticeError",
              error,
            ),
          );
      notifyAutoSwitch(
        this.dbtProjectContainer
          .getProjects()
          .map((project) => project.projectRoot),
      );
      context.subscriptions.push(
        this.dbtProjectContainer.onProjectRegisteredUnregistered((event) => {
          if (event.registered) {
            notifyAutoSwitch([event.root]);
          }
        }),
      );
      await this.statusBars.initialize();

      // Fetch credits balance if user is authenticated (failures are silently ignored)
      if (this.altimateAuthService.isAuthenticated()) {
        void fetchAndCacheCredits(this.altimateRequest);
        void showDipprMigrationNotice(
          this.altimateRequest,
          context.globalState,
          this.telemetry,
        );
      }
      // Keep the cached credits balance live: the backend sets an
      // `X-Credits-Remaining` header on every response, so each action updates
      // the balance with no extra API calls. Guarded so listener registration
      // can never interfere with activation.
      try {
        this.altimateRequest.setCreditsRemainingListener((remaining) =>
          updateCachedAvailableExecutions(remaining),
        );
        // Single central handler: every 402 from any feature shows the same
        // out-of-credits popup.
        this.altimateRequest.setExecutionsExhaustedListener(() =>
          handleExecutionsExhausted(this.altimateRequest),
        );
      } catch (error) {
        // Listener registration must never block activation; record it so a
        // version-skew failure is observable instead of silently swallowed.
        this.telemetry.sendTelemetryError(
          "creditsListenerRegistrationError",
          error,
        );
      }
    } catch (error) {
      this.telemetry.sendTelemetryError("extensionActivationError", error);
    }
  }
}
