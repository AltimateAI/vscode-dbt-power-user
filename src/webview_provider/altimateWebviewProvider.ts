import { DBTTerminal, PythonException } from "@altimateai/dbt-integration";
import { NotebookSchema } from "@lib";
import { inject } from "inversify";
import {
  CancellationToken,
  commands,
  Disposable,
  env,
  Uri,
  Webview,
  WebviewOptions,
  WebviewPanel,
  WebviewView,
  WebviewViewProvider,
  WebviewViewResolveContext,
  window,
  workspace,
} from "vscode";
import { AltimateRequest, UserInputError } from "../altimate";
import { DBTProjectContainer } from "../dbt_client/dbtProjectContainer";
import {
  ManifestCacheChangedEvent,
  ManifestCacheProjectAddedEvent,
} from "../dbt_client/event/manifestCacheChangedEvent";
import { AltimateAuthService } from "../services/altimateAuthService";
import { AltimateCodeChatService } from "../services/altimateCodeChatService";
import {
  fetchAndCacheCredits,
  getCachedCredits,
  handleExecutionsExhausted,
  registerCreditsBroadcaster,
} from "../services/creditsService";
import { QueryManifestService } from "../services/queryManifestService";
import { SharedStateService } from "../services/sharedStateService";
import { UsersService } from "../services/usersService";
import { TelemetryService } from "../telemetry";
import { extendErrorWithSupportLinks } from "../utils";
import { getNonce } from "./webviewNonce";
import path = require("path");

const TENANT_INFO_ENDPOINT = "auth/tenant-info";

export type UpdateConfigProps = {
  key: string;
  value: string | boolean | number;
  isPreviewFeature?: boolean;
};

export interface HandleCommandProps extends Record<string, unknown> {
  command: string;
  syncRequestId?: string;
}

export interface SharedStateEventEmitterProps {
  command: string;
  payload: Record<string, unknown>;
}

export interface SendMessageProps extends Record<string, unknown> {
  command: string;
  syncRequestId?: string;
  error?: string;
  data?: unknown;
}

/**
 * This class is responsible for rendering the webview
 * Each panel needs to have its own provider which extends this class with correct viewPath and description
 */
export class AltimateWebviewProvider implements WebviewViewProvider {
  public viewType = "dbtPowerUser.Default";
  protected viewPath = "/"; // webview route path from AppRoutes.tsx
  protected panelDescription = "Altimate default webview";

  protected _panel: WebviewView | WebviewPanel | undefined = undefined;
  protected _webview: Webview | undefined = undefined;
  protected _disposables: Disposable[] = [];
  protected eventMap: Map<string, ManifestCacheProjectAddedEvent> = new Map();
  // Flag to know if panel's webview is rendered and ready to receive message
  protected isWebviewReady = false;

  public constructor(
    protected dbtProjectContainer: DBTProjectContainer,
    protected altimateRequest: AltimateRequest,
    protected telemetry: TelemetryService,
    protected emitterService: SharedStateService,
    @inject("DBTTerminal")
    protected dbtTerminal: DBTTerminal,
    protected queryManifestService: QueryManifestService,
    protected usersService: UsersService,
    protected altimateAuthService: AltimateAuthService,
    protected altimateCodeChatService: AltimateCodeChatService,
  ) {
    this._disposables.push(
      dbtProjectContainer.onManifestChanged((event) =>
        this.onManifestCacheChanged(event),
      ),
    );

    const t = this;
    this._disposables.push(
      emitterService.eventEmitter.event((d) =>
        t.onEvent(d as SharedStateEventEmitterProps),
      ),
    );

    // Register credits broadcaster — updates this panel's chip whenever the balance changes
    const unregister = registerCreditsBroadcaster((available) => {
      this._panel?.webview?.postMessage({
        command: "creditsUpdate",
        args: { availableExecutions: available },
      });
    });
    this._disposables.push({ dispose: unregister });
  }

  public isWebviewView(
    panel: WebviewPanel | WebviewView,
  ): panel is WebviewView {
    return (<WebviewView>panel).show !== undefined;
  }

  /** Answers a webview's request; `to` is the webview that asked, when it may
   * not be the current panel's. */
  protected sendResponseToWebview(
    { command, data, error, syncRequestId, ...rest }: SendMessageProps,
    to: Webview | undefined = this._panel?.webview,
  ) {
    to?.postMessage({
      command,
      args: {
        syncRequestId,
        body: data,
        status: !error,
        error,
      },
      ...rest,
    });
  }

  /**
   * common method to trigger the command and handle errors and send response to webview
   * @param syncRequestId
   * @param callback
   * @param command
   */
  protected async handleSyncRequestFromWebview(
    syncRequestId: string | undefined,
    callback: () => any,
    command: string,
    showErrorNotification?: boolean,
    to?: Webview,
  ) {
    try {
      const response = await callback();

      this.sendResponseToWebview(
        {
          command: "response",
          syncRequestId,
          status: true,
          data: response,
        },
        to,
      );
    } catch (error) {
      const message =
        error instanceof PythonException
          ? error.exception.message
          : (error as Error).message;
      if (error instanceof UserInputError) {
        this.dbtTerminal.debug(command, message, error);
      } else {
        this.dbtTerminal.error(command, message, error);
      }
      if (showErrorNotification) {
        window.showErrorMessage(extendErrorWithSupportLinks(message));
      }
      this.sendResponseToWebview(
        {
          command: "response",
          syncRequestId,
          error: message,
          status: false,
        },
        to,
      );
    }
  }

  protected onManifestCacheChanged(event: ManifestCacheChangedEvent): void {
    event.added?.forEach((added) => {
      this.eventMap.set(added.project.projectRoot.fsPath, added);
    });
    event.removed?.forEach((removed) => {
      this.eventMap.delete(removed.projectRoot.fsPath);
    });
  }

  protected async onEvent({ command, payload }: SharedStateEventEmitterProps) {
    switch (command) {
      case "stream:chunk":
        this.sendResponseToWebview({
          command: "response",
          syncRequestId: payload.syncRequestId as string | undefined,
          data: payload.body,
        });
        break;

      default:
        break;
    }
  }

  protected renderWebviewView(webview: Webview) {
    this._webview = webview;
    this._panel!.webview.onDidReceiveMessage(this.handleCommand, this, []);

    webview.html = this.getHtml(webview, this.dbtProjectContainer.extensionUri);
  }

  // typegaurd to UpdateConfigProps
  private isUpdateConfigProps(
    data: UpdateConfigProps | Record<string, unknown>,
  ): data is UpdateConfigProps {
    return (data as UpdateConfigProps).key !== undefined;
  }

  /** `from` is the webview that reported ready (by default, the current
   * panel's). */
  protected onWebviewReady(from?: Webview) {
    this.isWebviewReady = true;
    this.sendCreditsToWebview(from);
  }

  private sendCreditsToWebview(to: Webview | undefined = this._panel?.webview) {
    const credits = getCachedCredits();
    if (credits !== null) {
      to?.postMessage({
        command: "creditsUpdate",
        args: { availableExecutions: credits.available_executions },
      });
    }
  }

  private async handleWarningMessage(
    params: {
      infoMessage: string;
      items: any[];
    },
    syncRequestId?: string,
    to?: Webview,
  ) {
    const { infoMessage, items } = params;
    const result = await window.showWarningMessage(infoMessage, ...items);
    if (syncRequestId) {
      this.sendResponseToWebview(
        {
          command: "response",
          data: result,
          syncRequestId,
        },
        to,
      );
    }
  }

  /** Handles a message from a webview; `from` is the webview that sent it,
   * which gets the answer (by default, the current panel's). */
  protected async handleCommand(
    message: HandleCommandProps,
    from?: Webview,
  ): Promise<void> {
    const { command, syncRequestId, ...params } = message;

    try {
      switch (command) {
        case "configEnabled":
          this.handleSyncRequestFromWebview(
            syncRequestId,
            () => {
              return workspace
                .getConfiguration(params.section as string)
                .get(params.config as string);
            },
            command,
            true,
            from,
          );
          break;
        case "deleteNotebook":
          this.handleSyncRequestFromWebview(
            syncRequestId,
            () => {
              return this.altimateRequest.deleteNotebook(
                params.notebookId as number,
              );
            },
            command,
            true,
            from,
          );
          break;
        case "updateNotebook":
          this.handleSyncRequestFromWebview(
            syncRequestId,
            async () => {
              const { notebookId, name, data } = params as {
                notebookId: number;
                name: string;
                data?: NotebookSchema;
              };
              return await this.altimateRequest.updateNotebook(notebookId, {
                name,
                data,
              });
            },
            command,
            true,
            from,
          );
          break;
        case "openNewNotebook":
          commands.executeCommand(
            "dbtPowerUser.createAltimateNotebook",
            params,
          );
          break;
        case "setToWorkspaceState":
          this.dbtProjectContainer.setToWorkspaceState(
            params.key as string,
            params.value,
          );
          break;
        case "openProblemsTab":
          commands.executeCommand("workbench.action.problems.focus");

          break;
        case "dbtdocsview:render":
          this.emitterService.fire({
            command: "dbtdocsview:render",
            payload: params,
          });
          break;
        case "getUsers":
          this.handleSyncRequestFromWebview(
            syncRequestId,
            () => {
              return this.usersService.users;
            },
            command,
            true,
            from,
          );
          break;
        case "getCurrentUser":
          this.handleSyncRequestFromWebview(
            syncRequestId,
            () => {
              return this.usersService.user;
            },
            command,
            true,
            from,
          );
          break;
        case "fetch":
          this.handleSyncRequestFromWebview(
            syncRequestId,
            () => {
              // Tenant info only tailors a panel, so without an API key the
              // panel gets none rather than a credentials error.
              if (
                params.endpoint === TENANT_INFO_ENDPOINT &&
                !this.altimateAuthService.isAuthenticated()
              ) {
                return null;
              }
              return this.altimateRequest.fetch(
                params.endpoint as string,
                params.fetchArgs as Record<string, unknown>,
              );
            },
            command,
            params.endpoint === TENANT_INFO_ENDPOINT ? false : true,
            from,
          );
          break;
        case "getProjectAdapterType":
          this.handleSyncRequestFromWebview(
            syncRequestId,
            () => {
              return this.queryManifestService.getProject()?.getAdapterType();
            },
            command,
            undefined,
            from,
          );
          break;
        case "openFile":
          workspace.openTextDocument(params.path as string).then((doc) => {
            window.showTextDocument(doc);
          });
          break;
        case "webview:ready":
          this.onWebviewReady(from);
          break;
        case "openURL":
          if (!params.url) {
            return;
          }
          env.openExternal(Uri.parse(params.url as string));
          break;
        case "showCreditsExhausted":
          void handleExecutionsExhausted(this.altimateRequest);
          break;
        case "validateCredentials":
          const isValid = this.altimateAuthService.handlePreviewFeatures();
          this.sendResponseToWebview(
            {
              command: "response",
              syncRequestId,
              data: {
                isValid,
              },
            },
            from,
          );
          break;
        case "sendTelemetryEvent":
          this.telemetry.sendTelemetryEvent(
            params.eventName as string,
            params.properties as { [key: string]: string },
            params.measurements as { [key: string]: number },
          );
          break;
        case "sendTelemetryError":
          this.telemetry.sendTelemetryError(
            params.eventName as string,
            params.error,
            params.properties as { [key: string]: string },
          );
          break;
        case "setContext":
          this.dbtProjectContainer.setToGlobalState(
            params.key as string,
            params.value,
          );
          break;
        case "getFromContext":
          this.sendResponseToWebview(
            {
              command: "response",
              data: this.dbtProjectContainer.getFromGlobalState(
                params.key as string,
              ),
              syncRequestId,
            },
            from,
          );
          break;
        case "updateConfig":
          if (!this.isUpdateConfigProps(params)) {
            return;
          }
          this.dbtTerminal.debug(
            "altimateWebviewProvider:handleCommand",
            "Updating config",
            params,
          );
          // If config is for preview feature, then check keys
          const shouldUpdate =
            !params.isPreviewFeature ||
            this.altimateAuthService.handlePreviewFeatures();
          if (shouldUpdate) {
            await workspace
              .getConfiguration("dbt")
              .update(params.key, params.value);
          }
          if (syncRequestId) {
            this.sendResponseToWebview(
              {
                command: "response",
                syncRequestId,
                data: {
                  updated: shouldUpdate,
                },
              },
              from,
            );
          }
          break;
        case "showInformationMessage":
          const { infoMessage, items } = params as {
            infoMessage: string;
            items: any[];
          };
          const result = await window.showInformationMessage(
            infoMessage,
            ...items,
          );
          if (syncRequestId) {
            this.sendResponseToWebview(
              {
                command: "response",
                data: result,
                syncRequestId,
              },
              from,
            );
          }
          break;
        case "showErrorMessage":
          const args = params as {
            infoMessage: string;
            items: any[];
          };
          window.showErrorMessage(args.infoMessage, ...(args.items || []));
          break;
        case "showWarningMessage":
          this.handleWarningMessage(
            params as Parameters<typeof this.handleWarningMessage>["0"],
            syncRequestId,
            from,
          );
          break;
        case "findPackageVersion":
          this.handleSyncRequestFromWebview(
            syncRequestId,
            () => {
              try {
                return this.queryManifestService
                  .getProject()
                  ?.findPackageVersion(params.packageName as string);
              } catch (err) {
                this.dbtTerminal.debug(
                  "findPackageVersion",
                  (err as Error).message,
                );
              }
              return undefined;
            },
            command,
            false,
            from,
          );

          break;
        case "queryResultTab:render":
          this.emitterService.fire({
            command: "queryResultTab:render",
            payload: params,
          });
          break;
        case "openAltimateCodeChat": {
          // The lineage webview wraps its payload as `{ args: { params } }`,
          // while other webviews send command params flat. Normalize both so
          // any provider can trigger this.
          const payload =
            (params as { args?: { params?: unknown } }).args?.params ?? params;
          const { table, column, level, question } = payload as {
            table: string;
            column?: string;
            level: "model" | "column";
            question?: string;
          };
          // unique_id is `model.project.name` — surface the readable name;
          // Altimate Code Chat resolves the rest via MCP.
          const modelName = table?.split(".").pop() || table;
          const target =
            level === "column" && column
              ? `column \`${column}\` in the dbt model \`${modelName}\``
              : `dbt model \`${modelName}\``;
          const title =
            level === "column" && column
              ? `Chat: ${modelName}.${column}`
              : `Chat: ${modelName}`;
          if (question) {
            await this.altimateCodeChatService.openChat({
              initialMessage: `Regarding the ${target}:\n\n${question}`,
              title,
              beside: true,
            });
          } else {
            await this.altimateCodeChatService.openChat({
              prefillMessage: `Regarding the ${target}:\n\n`,
              title,
              beside: true,
            });
          }
          break;
        }
        default:
          break;
      }
    } catch (err) {
      this.dbtTerminal.error(
        "altimateWebviewProvider:handleCommand",
        "error while handling command",
        err,
      );
    }
  }

  protected async checkIfWebviewReady() {
    return new Promise<void>((resolve) => {
      const interval = setInterval(() => {
        if (this.isWebviewReady) {
          clearInterval(interval);
          resolve();
        }
      }, 500);
    });
  }

  resolveWebviewView(
    panel: WebviewView,
    context: WebviewViewResolveContext<unknown>,
    _token: CancellationToken,
  ): void | Thenable<void> {
    this._panel = panel;
    this.setupWebviewOptions(context);
    this.renderWebviewView(this._panel!.webview);
    const visibilityListener = panel.onDidChangeVisibility(() => {
      if (panel.visible && this.altimateAuthService.isAuthenticated()) {
        // Refetch the full CreditsInfo (balance + grant eligibility) so focusing
        // a panel repopulates eligibility, not just the balance. Best-effort.
        void fetchAndCacheCredits(this.altimateRequest);
      }
    });
    this._disposables.push(visibilityListener);
  }

  private setupWebviewOptions(context: WebviewViewResolveContext) {
    if (this._panel && "description" in this._panel) {
      this._panel.description = this.panelDescription;
    }
    this._panel!.webview.options = <WebviewOptions>{
      enableScripts: true,
      localResourceRoots: [
        Uri.file(
          path.join(
            this.dbtProjectContainer.extensionUri.fsPath,
            "webview_panels",
            "dist",
            "assets",
          ),
        ),
      ],
    };
  }

  protected getHtml(webview: Webview, extensionUri: Uri) {
    const indexJs = webview.asWebviewUri(
      Uri.file(
        path.join(
          extensionUri.fsPath,
          "webview_panels",
          "dist",
          "assets",
          "main.js",
        ),
      ),
    );
    const indexCss = webview.asWebviewUri(
      Uri.file(
        path.join(
          extensionUri.fsPath,
          "webview_panels",
          "dist",
          "assets",
          "main.css",
        ),
      ),
    );
    const LineageGif = webview.asWebviewUri(
      Uri.file(
        path.join(
          extensionUri.fsPath,
          "webview_panels",
          "dist",
          "assets",
          "lineage.gif",
        ),
      ),
    );
    const AltimateCodeBannerUrl = webview.asWebviewUri(
      Uri.file(
        path.join(
          extensionUri.fsPath,
          "webview_panels",
          "dist",
          "assets",
          "altimate-code-banner-sml.png",
        ),
      ),
    );

    // Tutorial images - convert URIs to strings for serialization
    const GenerateModelFromSourceGif = webview.asWebviewUri(
      Uri.file(
        path.join(
          extensionUri.fsPath,
          "webview_panels",
          "dist",
          "assets",
          "generate-model-from-source.gif",
        ),
      ),
    );
    const GenerateModelFromSQLGif = webview.asWebviewUri(
      Uri.file(
        path.join(
          extensionUri.fsPath,
          "webview_panels",
          "dist",
          "assets",
          "generate-model-from-SQL.gif",
        ),
      ),
    );
    const AutocompleteModelGif = webview.asWebviewUri(
      Uri.file(
        path.join(
          extensionUri.fsPath,
          "webview_panels",
          "dist",
          "assets",
          "autocomplete-model.gif",
        ),
      ),
    );
    const AutocompleteMacroGif = webview.asWebviewUri(
      Uri.file(
        path.join(
          extensionUri.fsPath,
          "webview_panels",
          "dist",
          "assets",
          "autocomplete-macro.gif",
        ),
      ),
    );
    const AutocompleteSourceGif = webview.asWebviewUri(
      Uri.file(
        path.join(
          extensionUri.fsPath,
          "webview_panels",
          "dist",
          "assets",
          "autocomplete-source.gif",
        ),
      ),
    );
    const DefinitionModelGif = webview.asWebviewUri(
      Uri.file(
        path.join(
          extensionUri.fsPath,
          "webview_panels",
          "dist",
          "assets",
          "definition-model.gif",
        ),
      ),
    );
    const DefinitionMacroGif = webview.asWebviewUri(
      Uri.file(
        path.join(
          extensionUri.fsPath,
          "webview_panels",
          "dist",
          "assets",
          "definition-macro.gif",
        ),
      ),
    );
    const QueryResultsAndSQLGif = webview.asWebviewUri(
      Uri.file(
        path.join(
          extensionUri.fsPath,
          "webview_panels",
          "dist",
          "assets",
          "query-results-and-SQL.gif",
        ),
      ),
    );
    const EDAAndExportGif = webview.asWebviewUri(
      Uri.file(
        path.join(
          extensionUri.fsPath,
          "webview_panels",
          "dist",
          "assets",
          "EDA-and-export.gif",
        ),
      ),
    );
    const QueryExplanationGif = webview.asWebviewUri(
      Uri.file(
        path.join(
          extensionUri.fsPath,
          "webview_panels",
          "dist",
          "assets",
          "query-explanation.gif",
        ),
      ),
    );
    const GraphGif = webview.asWebviewUri(
      Uri.file(
        path.join(
          extensionUri.fsPath,
          "webview_panels",
          "dist",
          "assets",
          "graph.gif",
        ),
      ),
    );
    const DocsEditorGif = webview.asWebviewUri(
      Uri.file(
        path.join(
          extensionUri.fsPath,
          "webview_panels",
          "dist",
          "assets",
          "docs-editor.gif",
        ),
      ),
    );
    const DocGenerationUsingAiGif = webview.asWebviewUri(
      Uri.file(
        path.join(
          extensionUri.fsPath,
          "webview_panels",
          "dist",
          "assets",
          "doc-generation-using-ai.gif",
        ),
      ),
    );
    const ModelLineageGif = webview.asWebviewUri(
      Uri.file(
        path.join(
          extensionUri.fsPath,
          "webview_panels",
          "dist",
          "assets",
          "model-lineage.gif",
        ),
      ),
    );
    const ColumnLineageGif = webview.asWebviewUri(
      Uri.file(
        path.join(
          extensionUri.fsPath,
          "webview_panels",
          "dist",
          "assets",
          "column-lineage.gif",
        ),
      ),
    );
    const ProjectScanGif = webview.asWebviewUri(
      Uri.file(
        path.join(
          extensionUri.fsPath,
          "webview_panels",
          "dist",
          "assets",
          "project-scan.gif",
        ),
      ),
    );

    const codiconsUri = webview.asWebviewUri(
      Uri.joinPath(
        extensionUri,
        "webview_panels",
        "dist",
        "assets",
        "codicons",
        "codicon.css",
      ),
    );

    const nonce = getNonce();
    return `
        <!DOCTYPE html>
          <html lang="en">
          <head>
            <meta charset="UTF-8">
            <meta name="viewport" content="width=device-width, initial-scale=1.0">
            <!--
              Use a content security policy to only allow loading images from https or from our extension directory,
              and only allow scripts that have a specific nonce.
              Added unsafe-inline for css due to csp issue: https://github.com/JedWatson/react-select/issues/4631

              font-src allows data: so panels can inline webfonts as base64.
              Emitted font files don't reliably resolve through the
              vscode-resource protocol, and the CDN is unreachable from a
              webview, so a data URI is the only path that works offline.
              -->
            <meta http-equiv="Content-Security-Policy" content="default-src 'none'; worker-src blob:; font-src ${webview.cspSource} data:; style-src 'unsafe-inline' ${webview.cspSource}; img-src ${webview.cspSource} https: data:; script-src 'unsafe-eval' 'nonce-${nonce}' https://*.vscode-resource.vscode-cdn.net; connect-src https://*.s3.amazonaws.com">
            <title>Power User for dbt</title>
            <link rel="stylesheet" type="text/css" href="${indexCss}">
            <link rel="stylesheet" type="text/css" href="${codiconsUri}">
          </head>
      
          <body class="${this.viewPath.replace(/\//g, "")}">
            <div id="root"></div>
            <div id="sidebar"></div>
            <div id="modal"></div>
            <script nonce="${nonce}" >
              window.viewPath = "${this.viewPath}";
              var lineageGif = "${LineageGif}"
              window.altimateCodeBannerUrl = "${AltimateCodeBannerUrl}";
              window.tutorialImages = {
                generateModelFromSource: "${GenerateModelFromSourceGif}",
                generateModelFromSQL: "${GenerateModelFromSQLGif}",
                autocompleteModel: "${AutocompleteModelGif}",
                autocompleteMacro: "${AutocompleteMacroGif}",
                autocompleteSource: "${AutocompleteSourceGif}",
                definitionModel: "${DefinitionModelGif}",
                definitionMacro: "${DefinitionMacroGif}",
                queryResultsAndSQL: "${QueryResultsAndSQLGif}",
                edaAndExport: "${EDAAndExportGif}",
                queryExplanation: "${QueryExplanationGif}",
                graph: "${GraphGif}",
                docsEditor: "${DocsEditorGif}",
                docGenerationUsingAi: "${DocGenerationUsingAiGif}",
                modelLineage: "${ModelLineageGif}",
                columnLineage: "${ColumnLineageGif}",
                projectScan: "${ProjectScanGif}"
              }
            </script>
            
            <script nonce="${nonce}" type="module" src="${indexJs}"></script>
          </body>
        </html>
      `;
  }

  dispose() {
    while (this._disposables.length) {
      const x = this._disposables.pop();
      if (x) {
        x.dispose();
      }
    }
  }
}
