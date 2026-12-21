import {
  DBTTerminal,
  ExecutionsExhaustedException,
  RunModelType,
} from "@altimateai/dbt-integration";
import {
  DatapilotNotebookController,
  NotebookDependencies,
  OpenNotebookRequest,
} from "@lib";
import { existsSync, readFileSync } from "fs";
import { inject } from "inversify";
import { basename } from "path";
import {
  CancellationTokenSource,
  CodeLens,
  commands,
  CommentReply,
  CommentThread,
  DecorationRangeBehavior,
  Disposable,
  env,
  extensions,
  languages,
  NotebookCell,
  ProgressLocation,
  Range,
  TextEditor,
  TextEditorDecorationType,
  Uri,
  version,
  ViewColumn,
  window,
  workspace,
} from "vscode";
import { AltimateRequest } from "../altimate";
import {
  CteCodeLensProvider,
  CteInfo,
} from "../code_lens_provider/cteCodeLensProvider";
import {
  ConversationCommentThread,
  ConversationProvider,
} from "../comment_provider/conversationProvider";
import { SqlPreviewContentProvider } from "../content_provider/sqlPreviewContentProvider";
import { CteProfilerDecorationProvider } from "../cte_profiler/cteProfilerDecorationProvider";
import { CteProfilerService } from "../cte_profiler/cteProfilerService";
import { DBTClient } from "../dbt_client";
import { DBTProject } from "../dbt_client/dbtProject";
import { DBTProjectContainer } from "../dbt_client/dbtProjectContainer";
import { getDbtIntegrationMode } from "../dbt_client/integrationMode";
import { PythonEnvironment } from "../dbt_client/pythonEnvironment";
import { NOTEBOOK_NEEDS } from "../pythonGatedClientMapper";
import {
  findMissingPython,
  promptForPython,
  stampBlocked,
} from "../pythonRequiredFeature";
import { NotebookQuickPick } from "../quickpick/notebookQuickPick";
import { ProjectQuickPickItem } from "../quickpick/projectQuickPick";
import { AltimateCodeChatService } from "../services/altimateCodeChatService";
import {
  buildCommandErrorPrompt,
  buildRunFailurePrompt,
  buildRunResultFailurePrompt,
  buildTestFailurePrompt,
} from "../services/chatPromptBuilders";
import { DiagnosticsOutputChannel } from "../services/diagnosticsOutputChannel";
import {
  DipprAppsCommands,
  watchDipprConfigured,
} from "../services/dipprAppsService";
import { QueryManifestService } from "../services/queryManifestService";
import {
  CommandFailedEvent,
  RunHistoryService,
} from "../services/runHistoryService";
import { SharedStateService } from "../services/sharedStateService";
import { TelemetryService } from "../telemetry";
import { TelemetryEvents } from "../telemetry/events";
import {
  ResultTreeItem,
  RunTreeItem,
} from "../treeview_provider/runHistoryTreeItems";
import {
  deepEqual,
  extendErrorWithSupportLinks,
  getFirstWorkspacePath,
  getFormattedDateTime,
} from "../utils";
import { SQLLineagePanel } from "../webview_provider/sqlLineagePanel";
import { WhatsNewPanel } from "../webview_provider/whatsNewPanel";
import { AltimateScan } from "./altimateScan";
import { BigQueryCostEstimate } from "./bigQueryCostEstimate";
import { dbtSetupDiagnostics } from "./diagnosticsSetup";
import { profileNotebookCell } from "./profileNotebookCell";
import { RunModel } from "./runModel";
import { RunTest } from "./runTest";
import { diagnosticsValue } from "./settingsRedaction";
import { SqlToModel } from "./sqlToModel";
import { ValidateSql } from "./validateSql";
import { WalkthroughCommands } from "./walkthroughCommands";

export class VSCodeCommands implements Disposable {
  private disposables: Disposable[] = [];

  constructor(
    private dbtProjectContainer: DBTProjectContainer,
    private runModel: RunModel,
    private runTest: RunTest,
    private sqlToModel: SqlToModel,
    private validateSql: ValidateSql,
    private altimateScan: AltimateScan,
    private walkthroughCommands: WalkthroughCommands,
    private bigQueryCostEstimate: BigQueryCostEstimate,
    @inject("DBTTerminal")
    private dbtTerminal: DBTTerminal,
    private diagnosticsOutputChannel: DiagnosticsOutputChannel,
    private eventEmitterService: SharedStateService,
    private conversationController: ConversationProvider,
    @inject(PythonEnvironment)
    private pythonEnvironment: PythonEnvironment,
    private dbtClient: DBTClient,
    private sqlLineagePanel: SQLLineagePanel,
    private queryManifestService: QueryManifestService,
    private altimate: AltimateRequest,
    private notebookController: DatapilotNotebookController,
    private runHistoryService: RunHistoryService,
    private altimateCodeChatService: AltimateCodeChatService,
    private cteProfilerService: CteProfilerService,
    private cteProfilerDecorationProvider: CteProfilerDecorationProvider,
    private cteCodeLensProvider: CteCodeLensProvider,
    private telemetry: TelemetryService,
    private whatsNewPanel: WhatsNewPanel,
    private notebookDependencies: NotebookDependencies,
  ) {
    const dipprApps = new DipprAppsCommands(
      () => this.dbtProjectContainer.secrets,
    );
    this.disposables.push(
      this.cteProfilerService,
      this.cteProfilerDecorationProvider,
      watchDipprConfigured(),
      commands.registerCommand("dbtPowerUser.connectDipprApp", () =>
        dipprApps.connectApp(),
      ),
      commands.registerCommand("dbtPowerUser.disconnectDipprApp", () =>
        dipprApps.disconnectApp(),
      ),
      commands.registerCommand("dbtPowerUser.signInToDippr", () =>
        dipprApps.signIn(),
      ),
      commands.registerCommand("dbtPowerUser.signOutOfDippr", () =>
        dipprApps.signOut(),
      ),
      commands.registerCommand(
        "dbtPowerUser.checkIfDbtIsInstalled",
        async () => {
          await this.dbtProjectContainer.detectDBT();
          this.dbtProjectContainer.initialize("dbtInstallationCheck");
        },
      ),
      commands.registerCommand("dbtPowerUser.installDbt", () =>
        this.walkthroughCommands.installDbt(),
      ),
      commands.registerCommand("dbtPowerUser.showWhatsNew", () =>
        this.whatsNewPanel.show("manual"),
      ),
      commands.registerCommand("dbtPowerUser.runCurrentModel", () => {
        // `dbt run` on a singular test file is never meaningful; route it
        // to `dbt test --select <test>` instead. See #1720.
        if (this.runTest.runSingularTestOnActiveWindowIfApplicable()) {
          return;
        }
        this.runModel.runModelOnActiveWindow();
      }),
      commands.registerCommand(
        "dbtPowerUser.rerunFromHistory",
        (item: RunTreeItem) => {
          this.dbtProjectContainer.rerunFromHistory(item.entry);
        },
      ),
      commands.registerCommand("dbtPowerUser.clearRunHistory", async () => {
        const confirm = await window.showWarningMessage(
          "Clear all run history entries?",
          { modal: true },
          "Clear",
        );
        if (confirm === "Clear") {
          this.runHistoryService.clear();
        }
      }),
      commands.registerCommand(
        "dbtPowerUser.profileCtes",
        async (uri?: Uri, ctes?: CteInfo[]) => {
          // When called from command palette, args are undefined — use active editor
          const source = uri ? "codeLens" : "commandPalette";
          const activeEditor = window.activeTextEditor;
          const docUri = uri ?? activeEditor?.document.uri;
          if (!docUri) {
            window.showErrorMessage("No active SQL file to profile.");
            return;
          }

          let document = workspace.textDocuments.find(
            (doc) => doc.uri.toString() === docUri.toString(),
          );
          if (!document) {
            try {
              document = await workspace.openTextDocument(docUri);
            } catch (error) {
              this.dbtTerminal.error(
                "CteProfiler",
                "Failed to open document",
                error,
              );
              window.showErrorMessage("Document not found");
              return;
            }
          }

          // If ctes not provided (command palette), re-detect from CodeLens provider
          if (!ctes) {
            const cts = new CancellationTokenSource();
            // `provideCodeLenses` returns `CodeLens[] | Thenable<CodeLens[]>`;
            // `await` handles all three (sync array, Promise, custom Thenable).
            const resolved = await this.cteCodeLensProvider.provideCodeLenses(
              document,
              cts.token,
            );
            cts.dispose();
            // Extract CteInfo from CodeLens arguments (index 1 is the ctes array)
            const profileLens = resolved.find(
              (cl: CodeLens) =>
                cl.command?.command === "dbtPowerUser.profileCtes",
            );
            ctes = profileLens?.command?.arguments?.[1] as
              | CteInfo[]
              | undefined;

            if (!ctes || ctes.length === 0) {
              window.showInformationMessage(
                "No CTEs found in this file to profile.",
              );
              return;
            }
          }

          const telemetryEvent = TelemetryEvents["CteProfiler/Profile"];
          const totalCtes = ctes.length;
          this.telemetry.startTelemetryEvent(
            telemetryEvent,
            { source },
            { cteCount: totalCtes },
          );

          await window.withProgress(
            {
              location: ProgressLocation.Notification,
              title: `Profiling ${totalCtes} CTE${totalCtes === 1 ? "" : "s"}`,
              cancellable: true,
            },
            async (progress, token) => {
              // Forward notification cancel to the service's own token.
              token.onCancellationRequested(() => {
                this.telemetry.sendTelemetryEvent(
                  TelemetryEvents["CteProfiler/Cancel"],
                  { source: "progressNotification" },
                );
                this.cteProfilerService.cancel();
              });

              // Report per-CTE increments as the service fires result updates.
              let lastCount = 0;
              const progressSub = this.cteProfilerService.onResultChanged(
                (result) => {
                  if (!result || result.uri !== docUri.toString()) {
                    return;
                  }
                  const done = result.ctes.length;
                  if (done <= lastCount) {
                    return;
                  }
                  const delta = done - lastCount;
                  lastCount = done;
                  progress.report({
                    increment: (delta / totalCtes) * 100,
                    message: `${done}/${totalCtes} — ${result.ctes[done - 1]?.name ?? ""}`,
                  });
                },
              );

              try {
                await this.cteProfilerService.profileModel(
                  docUri,
                  document!,
                  ctes!,
                );
                const result = this.cteProfilerService.getResult(
                  docUri.toString(),
                );
                this.telemetry.endTelemetryEvent(
                  telemetryEvent,
                  undefined,
                  { source, status: result?.status ?? "unknown" },
                  {
                    cteCount: totalCtes,
                    totalTimeMs: result?.totalTimeMs ?? 0,
                    profiledCount: result?.ctes.length ?? 0,
                  },
                );
              } catch (error) {
                this.telemetry.endTelemetryEvent(
                  telemetryEvent,
                  error,
                  { source },
                  { cteCount: totalCtes },
                );
              } finally {
                progressSub.dispose();
              }
            },
          );
        },
      ),
      commands.registerCommand("dbtPowerUser.cancelCteProfiling", () => {
        this.telemetry.sendTelemetryEvent(
          TelemetryEvents["CteProfiler/Cancel"],
          { source: "commandPalette" },
        );
        this.cteProfilerService.cancel();
      }),
      commands.registerCommand("dbtPowerUser.clearProfileResults", () =>
        this.cteProfilerService.clearResults(),
      ),
      commands.registerCommand("dbtPowerUser.toggleProfileDecorations", () =>
        this.cteProfilerDecorationProvider.toggle(),
      ),
      commands.registerCommand("dbtPowerUser.testCurrentModel", () => {
        // Singular data tests must be selected by their own test name, not
        // the surrounding model. See #1720.
        if (this.runTest.runSingularTestOnActiveWindowIfApplicable()) {
          return;
        }
        this.runModel.runTestsOnActiveWindow();
      }),
      commands.registerCommand("dbtPowerUser.compileCurrentModel", () =>
        this.runModel.compileModelOnActiveWindow(),
      ),
      commands.registerCommand(
        "dbtPowerUser.bigqueryCostEstimate",
        ({ returnResult }: { returnResult?: boolean } = {}) =>
          this.bigQueryCostEstimate.estimateCost({ returnResult }),
      ),
      commands.registerTextEditorCommand(
        "dbtPowerUser.sqlPreview",
        async (editor: TextEditor) => {
          const uri = editor.document.uri.with({
            scheme: SqlPreviewContentProvider.SCHEME,
          });
          const doc = await workspace.openTextDocument(uri);
          const isOpen = window.visibleTextEditors.some(
            (e) => e.document.uri === uri,
          );
          await window.showTextDocument(doc, ViewColumn.Beside, false);
          await languages.setTextDocumentLanguage(doc, "sql");
          if (!isOpen) {
            await commands.executeCommand("workbench.action.lockEditorGroup");
            await commands.executeCommand(
              "workbench.action.focusPreviousGroup",
            );
          } else {
            await commands.executeCommand("workbench.action.closeActiveEditor");
            return;
          }
        },
      ),
      commands.registerCommand(
        "dbtPowerUser.goToDocumentationEditor",
        async () => {
          await commands.executeCommand(
            "workbench.view.extension.docs_edit_view",
          );
        },
      ),
      commands.registerCommand("dbtPowerUser.runTest", (model) => {
        // Tree-item invocation (from the test treeview): run the selected
        // test node — never a singular test, always a generic test.
        if (model !== undefined) {
          this.runModel.runModelOnNodeTreeItem(RunModelType.TEST)(model);
          return;
        }
        // Command-palette invocation (no tree item): route singular test
        // files to `dbt test --select <test>`; otherwise fall back to
        // running the generic tests attached to the active model. See #1720.
        if (this.runTest.runSingularTestOnActiveWindowIfApplicable()) {
          return;
        }
        this.runModel.runModelOnNodeTreeItem(RunModelType.TEST)(model);
      }),
      commands.registerCommand("dbtPowerUser.runChildrenModels", (model) =>
        this.runModel.runModelOnNodeTreeItem(RunModelType.RUN_CHILDREN)(model),
      ),
      commands.registerCommand(
        "dbtPowerUser.yamlRunModel",
        (uri: Uri, modelName: string) => {
          this.dbtProjectContainer.runModelByName(uri, modelName);
        },
      ),
      commands.registerCommand(
        "dbtPowerUser.yamlTestModel",
        (uri: Uri, modelName: string) => {
          this.dbtProjectContainer.runModelTest(uri, modelName);
        },
      ),
      commands.registerCommand("dbtPowerUser.runParentModels", (model) =>
        this.runModel.runModelOnNodeTreeItem(RunModelType.RUN_PARENTS)(model),
      ),
      commands.registerCommand("dbtPowerUser.copyModelName", (model) =>
        env.clipboard.writeText(model.label.toString()),
      ),
      commands.registerCommand(
        "dbtPowerUser.copyNotebookCellResult",
        async (resultVariable: string) => {
          await env.clipboard.writeText(resultVariable);
          window.setStatusBarMessage(`Copied ${resultVariable}`, 3000);
        },
      ),
      commands.registerCommand("dbtPowerUser.showRunSQL", () =>
        this.runModel.showRunSQLOnActiveWindow(),
      ),
      commands.registerCommand("dbtPowerUser.showCompiledSQL", () =>
        this.runModel.showCompiledSQLOnActiveWindow(),
      ),
      commands.registerCommand("dbtPowerUser.generateSchemaYML", () =>
        this.runModel.generateSchemaYMLOnActiveWindow(),
      ),
      commands.registerCommand("dbtPowerUser.generateDBTDocs", () =>
        this.runModel.generateDBTDocsOnActiveWindow(),
      ),
      commands.registerCommand("dbtPowerUser.executeSQL", () =>
        this.runModel.executeQueryOnActiveWindow(),
      ),
      commands.registerCommand(
        "dbtPowerUser.runSelectedQuery",
        (uri: Uri, range: Range) => this.runSelectedQuery(uri, range),
      ),
      commands.registerCommand(
        "dbtPowerUser.runCteWithDependencies",
        (uri: Uri, cteIndex: number, ctes: CteInfo[]) =>
          this.runCteWithDependencies(uri, cteIndex, ctes),
      ),
      commands.registerCommand(
        "dbtPowerUser.createModelBasedonSourceConfig",
        (params) => {
          this.runModel.createModelBasedonSourceConfig(params);
        },
      ),
      commands.registerCommand("dbtPowerUser.buildCurrentModel", () =>
        this.runModel.buildModelOnActiveWindow(),
      ),
      commands.registerCommand("dbtPowerUser.buildCurrentProject", () => {
        if (!window.activeTextEditor) {
          return;
        }
        const activeFileUri = window.activeTextEditor.document.uri;
        if (!activeFileUri) {
          this.dbtTerminal.debug(
            "buildCurrentProject",
            "skipping buildCurrentProject without active file",
          );
          return;
        }

        const dbtProject =
          this.dbtProjectContainer.findDBTProject(activeFileUri);
        if (!dbtProject) {
          this.dbtTerminal.debug(
            "buildCurrentProject",
            `buildCurrentProject unable to find dbtproject by active file: ${activeFileUri.path}`,
          );
          return;
        }
        this.dbtTerminal.debug(
          "buildCurrentProject",
          `building current project: ${dbtProject.getProjectName()} with active file: ${
            activeFileUri.path
          }`,
        );

        dbtProject.buildProject();
      }),
      // Takes the project's root when the caller knows it (a lineage card's
      // "Try again"); otherwise the active editor's project, or asks.
      commands.registerCommand(
        "dbtPowerUser.reparseProject",
        async (projectRoot?: Uri) => {
          const project = projectRoot
            ? this.dbtProjectContainer.findDBTProject(projectRoot)
            : await this.queryManifestService.getOrPickProjectFromWorkspace();
          if (!project) {
            this.dbtTerminal.debug(
              "reparseProject",
              "No dbt project to re-parse",
              projectRoot?.fsPath,
            );
            return;
          }
          this.dbtTerminal.debug(
            "reparseProject",
            `Re-parsing the project at ${project.projectRoot.fsPath}`,
          );
          await window.withProgress(
            {
              location: ProgressLocation.Notification,
              title: `Re-parsing ${basename(project.projectRoot.fsPath)}`,
            },
            () => project.reparseProject(),
          );
        },
      ),
      commands.registerCommand("dbtPowerUser.cleanCurrentProject", () => {
        if (!window.activeTextEditor) {
          return;
        }
        const activeFileUri = window.activeTextEditor.document.uri;
        if (!activeFileUri) {
          this.dbtTerminal.debug(
            "cleanCurrentProject",
            "skipping cleanCurrentProject without active file",
          );
          return;
        }

        const dbtProject =
          this.dbtProjectContainer.findDBTProject(activeFileUri);
        if (!dbtProject) {
          this.dbtTerminal.debug(
            "cleanCurrentProject",
            `cleanCurrentProject unable to find dbtproject by active file: ${activeFileUri.path}`,
          );
          return;
        }
        this.dbtTerminal.debug(
          "cleanCurrentProject",
          `cleaning current project: ${dbtProject.getProjectName()} with active file: ${
            activeFileUri.path
          }`,
        );

        dbtProject.clean();
      }),
      commands.registerCommand("dbtPowerUser.buildChildrenModels", () =>
        this.runModel.buildModelOnActiveWindow(RunModelType.BUILD_CHILDREN),
      ),
      commands.registerCommand("dbtPowerUser.buildParentModels", () =>
        this.runModel.buildModelOnActiveWindow(RunModelType.BUILD_PARENTS),
      ),
      commands.registerCommand("dbtPowerUser.buildChildrenParentModels", () =>
        this.runModel.buildModelOnActiveWindow(
          RunModelType.BUILD_CHILDREN_PARENTS,
        ),
      ),
      commands.registerCommand("dbtPowerUser.sqlToModel", () =>
        this.sqlToModel.getModelFromSql(),
      ),
      commands.registerCommand("dbtPowerUser.validateSql", () =>
        this.validateSql.validateSql(),
      ),
      commands.registerCommand("dbtPowerUser.altimateScan", () =>
        this.altimateScan.getProblems(),
      ),
      commands.registerCommand("dbtPowerUser.clearAltimateScanResults", () =>
        this.altimateScan.clearProblems(),
      ),
      commands.registerCommand("dbtPowerUser.validateProject", () => {
        const pickedProject: ProjectQuickPickItem | undefined =
          this.dbtProjectContainer.getFromWorkspaceState(
            "dbtPowerUser.projectSelected",
          );

        this.walkthroughCommands.validateProjects(pickedProject);
      }),
      commands.registerCommand("dbtPowerUser.installDeps", () => {
        this.dbtProjectContainer.setToGlobalState(
          "showSetupWalkthrough",
          false,
        );

        const pickedProject: ProjectQuickPickItem | undefined =
          this.dbtProjectContainer.getFromWorkspaceState(
            "dbtPowerUser.projectSelected",
          );
        this.walkthroughCommands.installDeps(pickedProject);
      }),
      commands.registerCommand(
        "dbtPowerUser.openSetupWalkthrough",
        async () => {
          this.eventEmitterService.eventEmitter.fire({
            command: "onboarding:render",
            payload: {
              initialStep: "prerequisites",
              source: "setupWalkthrough",
            },
          });
        },
      ),
      commands.registerCommand(
        "dbtPowerUser.openTutorialWalkthrough",
        async () => {
          this.eventEmitterService.eventEmitter.fire({
            command: "onboarding:render",
            payload: { initialStep: "finish", source: "tutorials" },
          });
        },
      ),
      commands.registerCommand("dbtPowerUser.associateFileExts", async () => {
        commands.executeCommand(
          "workbench.action.openSettings",
          "@id:files.associations",
        );
      }),
      commands.registerCommand(
        "dbtPowerUser.createConversation",
        (reply: CommentReply) => {
          try {
            this.conversationController.createConversation(reply);
          } catch (err) {
            window.showErrorMessage(
              extendErrorWithSupportLinks((err as Error).message),
            );
          }
        },
      ),
      commands.registerCommand(
        "dbtPowerUser.replyToConversation",
        (reply: CommentReply) => {
          try {
            this.conversationController.replyToConversation(reply);
          } catch (err) {
            window.showErrorMessage(
              extendErrorWithSupportLinks((err as Error).message),
            );
          }
        },
      ),

      commands.registerCommand(
        "dbtPowerUser.resolveConversation",
        (thread: CommentThread) => {
          try {
            this.conversationController.resolveConversation(
              thread as ConversationCommentThread,
            );
          } catch (err) {
            window.showErrorMessage(
              extendErrorWithSupportLinks((err as Error).message),
            );
          }
        },
      ),
      commands.registerCommand(
        "dbtPowerUser.copyDbtDocsLink",
        (thread: CommentThread) => {
          try {
            this.conversationController.copyThreadLink(
              thread as ConversationCommentThread,
            );
          } catch (err) {
            window.showErrorMessage(
              extendErrorWithSupportLinks((err as Error).message),
            );
          }
        },
      ),
      commands.registerCommand(
        "dbtPowerUser.viewInDocEditor",
        (thread: CommentThread) => {
          try {
            this.conversationController.viewInDocEditor(
              thread as ConversationCommentThread,
            );
          } catch (err) {
            window.showErrorMessage(
              extendErrorWithSupportLinks((err as Error).message),
            );
          }
        },
      ),
      commands.registerCommand(
        "dbtPowerUser.viewInDbtDocs",
        (thread: CommentThread) => {
          try {
            this.conversationController.viewInDbtDocs(
              thread as ConversationCommentThread,
            );
          } catch (err) {
            window.showErrorMessage(
              extendErrorWithSupportLinks((err as Error).message),
            );
          }
        },
      ),
      commands.registerCommand("dbtPowerUser.printEnvVars", () => {
        const activeFolder = window.activeTextEditor
          ? workspace.getWorkspaceFolder(window.activeTextEditor.document.uri)
          : undefined;
        return this.pythonEnvironment
          .printEnvVars(activeFolder)
          .catch((err) => {
            window.showErrorMessage(
              extendErrorWithSupportLinks((err as Error).message),
            );
          });
      }),
      commands.registerCommand(
        "dbtPowerUser.detectPythonFromTerminal",
        async () => {
          // Check if there's a terminal open that we can detect from
          if (
            !window.activeTerminal &&
            !window.terminals.some((t) => t.shellIntegration)
          ) {
            const action = await window.showWarningMessage(
              "No terminal is open. Please open a terminal with your dbt environment activated, then try again.",
              "Open Terminal",
            );
            if (action === "Open Terminal") {
              await commands.executeCommand(
                "workbench.action.terminal.toggleTerminal",
              );
            }
            return;
          }

          const detectedPath =
            await this.pythonEnvironment.detectPythonFromShell();
          if (!detectedPath) {
            window.showWarningMessage(
              "Could not find a Python interpreter with dbt installed in your terminal. " +
                "Make sure dbt is installed and the correct environment is activated, then try again.",
            );
            return;
          }

          const currentOverride = workspace
            .getConfiguration("dbt")
            .get<string>("dbtPythonPathOverride", "");
          if (currentOverride === detectedPath) {
            window.showInformationMessage(
              `Python path is already set to: ${detectedPath}`,
            );
            return;
          }

          const action = await window.showInformationMessage(
            `Found Python with dbt at: ${detectedPath}. Use this as the Python interpreter?`,
            "Yes",
            "No",
          );
          if (action === "Yes") {
            await workspace
              .getConfiguration("dbt")
              .update("dbtPythonPathOverride", detectedPath);
            window.showInformationMessage(
              `Python path set to: ${detectedPath}. The extension will reload.`,
            );
            // Re-detect dbt with the new path
            await this.dbtProjectContainer.detectDBT();
            await this.dbtProjectContainer.initialize("detectedInterpreter");
          }
        },
      ),
      commands.registerCommand("dbtPowerUser.diagnostics", async () => {
        try {
          this.diagnosticsOutputChannel.show();
          this.diagnosticsOutputChannel.logLine("Diagnostics started...");
          this.diagnosticsOutputChannel.logNewLine();

          // Printing env vars per project
          const dbtProjects = this.dbtProjectContainer.getProjects();
          if (dbtProjects.length > 0) {
            for (const project of dbtProjects) {
              const projectFolder = workspace.getWorkspaceFolder(
                project.projectRoot,
              );
              this.diagnosticsOutputChannel.logBlockWithHeader(
                [
                  `Printing environment variables for project: ${project.getProjectName()}`,
                  `  (root: ${project.projectRoot.fsPath})`,
                  "* Please remove any sensitive information before sending it to us",
                ],
                Object.entries(
                  this.pythonEnvironment.getEnvironmentVariables(projectFolder),
                ).map(([key, value]) => `${key}=${value}`),
              );
              this.diagnosticsOutputChannel.logNewLine();
            }
          } else {
            const activeFolder = window.activeTextEditor
              ? workspace.getWorkspaceFolder(
                  window.activeTextEditor.document.uri,
                )
              : undefined;
            this.diagnosticsOutputChannel.logBlockWithHeader(
              [
                "Printing environment variables...",
                "* Please remove any sensitive information before sending it to us",
              ],
              Object.entries(
                this.pythonEnvironment.getEnvironmentVariables(activeFolder),
              ).map(([key, value]) => `${key}=${value}`),
            );
            this.diagnosticsOutputChannel.logNewLine();
          }

          // Printing python paths
          this.diagnosticsOutputChannel.logBlockWithHeader(
            [
              "Printing all python paths...",
              "* Please remove any sensitive information before sending it to us",
            ],
            this.pythonEnvironment.pythonExtensionAvailable
              ? this.pythonEnvironment.allPythonPaths.map(({ path }) => path)
              : ["The Python extension is not installed"],
          );
          this.diagnosticsOutputChannel.logNewLine();

          // Printing extension settings
          const dbtSettings = workspace.getConfiguration().inspect("dbt");
          const globalValue: any = dbtSettings?.globalValue || {};
          const defaultValue: any = dbtSettings?.defaultValue || {};
          const workspaceValue: any = dbtSettings?.workspaceValue || {};
          const settingKeys = [
            ...Object.keys(globalValue),
            ...Object.keys(defaultValue),
            ...Object.keys(workspaceValue),
          ];
          this.diagnosticsOutputChannel.logBlockWithHeader(
            [
              "Printing extension settings...",
              "* Please remove any sensitive information before sending it to us",
            ],
            settingKeys.map((key) => {
              const raw = workspace.getConfiguration("dbt").get(key);
              const value = diagnosticsValue(key, raw);
              let overridenText = "";
              if (!deepEqual(raw, defaultValue[key])) {
                if (deepEqual(raw, workspaceValue[key])) {
                  overridenText = `${key} is overridden in workspace settings`;
                } else if (deepEqual(raw, globalValue[key])) {
                  overridenText = `${key} is overridden in user settings`;
                }
              }

              const valueText =
                Array.isArray(value) || typeof value === "object"
                  ? JSON.stringify(value)
                  : value;
              return `${key}=${valueText}\t\t${overridenText}`;
            }),
          );
          this.diagnosticsOutputChannel.logNewLine();

          // In a multi-root workspace, per-project settings can also come from
          // each dbt project's folder (its .vscode/settings.json)
          if (workspace.workspaceFile) {
            for (const project of dbtProjects) {
              const folderValue: Record<string, unknown> =
                workspace
                  .getConfiguration(undefined, project.projectRoot)
                  .inspect<Record<string, unknown>>("dbt")
                  ?.workspaceFolderValue ?? {};
              const folderKeys = Object.keys(folderValue);
              if (!folderKeys.length) {
                continue;
              }
              this.diagnosticsOutputChannel.logBlockWithHeader(
                [
                  `Printing folder settings for project: ${project.getProjectName()}`,
                  "* Please remove any sensitive information before sending it to us",
                ],
                folderKeys.map(
                  (key) =>
                    `${key}=${JSON.stringify(
                      diagnosticsValue(key, folderValue[key]),
                    )}`,
                ),
              );
              this.diagnosticsOutputChannel.logNewLine();
            }
          }

          // Printing extension and setup info
          const dbtIntegrationMode = getDbtIntegrationMode();
          const allowListFolders = workspace
            .getConfiguration("dbt")
            .get<string[]>("allowListFolders", []);
          const apiConnectivity = await this.altimate.checkApiConnectivity();
          this.diagnosticsOutputChannel.logBlock([
            `Python Path=${this.pythonEnvironment.pythonPath || "none"}`,
            `VSCode version=${version}`,
            `Extension version=${
              extensions.getExtension("innoverio.vscode-dbt-power-user")
                ?.packageJSON?.version
            }`,
            `DBT integration mode=${dbtIntegrationMode}`,
            `First workspace path=${getFirstWorkspacePath()}`,
            `Altimate API connectivity=${apiConnectivity.status}`,
            apiConnectivity.errorMsg
              ? `Altimate API connectivity error=${apiConnectivity.errorMsg}`
              : "",
            `AllowList Folders=${allowListFolders}`,
          ]);
          this.diagnosticsOutputChannel.logNewLine();

          const setup = await dbtSetupDiagnostics({
            dbtIntegrationMode,
            pythonPath: this.pythonEnvironment.pythonPath,
            pythonExtensionAvailable:
              this.pythonEnvironment.pythonExtensionAvailable,
            pythonInstalled: this.dbtClient.pythonInstalled,
            dbtInstalled: this.dbtClient.dbtInstalled,
            env: this.pythonEnvironment.getEnvironmentVariables(),
            cwd: getFirstWorkspacePath(),
          });
          setup.lines.forEach((line) =>
            this.diagnosticsOutputChannel.logLine(line),
          );
          if (!setup.proceed) {
            return;
          }
          const dbtWorkspaces = this.dbtProjectContainer.dbtWorkspaceFolders;
          this.diagnosticsOutputChannel.logLine(
            `Number of workspaces=${dbtWorkspaces.length}`,
          );
          for (const w of dbtWorkspaces) {
            this.diagnosticsOutputChannel.logHorizontalRule();
            this.diagnosticsOutputChannel.logLine(
              `Workspace Path=${w.workspaceFolder.uri.fsPath}`,
            );
            this.diagnosticsOutputChannel.logLine(
              `Adapters=${w.getAdapters()}`,
            );
            this.diagnosticsOutputChannel.logLine(
              `AllowList Folders=${w.getAllowListFolders()}`,
            );
            w.projectDiscoveryDiagnostics.forEach((uri, diagnostics) => {
              this.diagnosticsOutputChannel.logLine(
                `Problems for ${uri.fsPath}`,
              );
              diagnostics.forEach((d) => {
                this.diagnosticsOutputChannel.logLine(
                  `source=${d.source}\tmessage=${d.message}`,
                );
              });
            });
            this.diagnosticsOutputChannel.logHorizontalRule();
          }

          const projects = this.dbtProjectContainer.getProjects();
          this.diagnosticsOutputChannel.logLine(
            `Number of projects=${projects.length}`,
          );
          if (projects.length === 0) {
            this.diagnosticsOutputChannel.logLine("No project detected");
            this.diagnosticsOutputChannel.logLine(
              "Can't proceed further without project",
            );
            return;
          }
          this.diagnosticsOutputChannel.logNewLine();

          for (const project of projects) {
            try {
              this.diagnosticsOutputChannel.logHorizontalRule();
              this.diagnosticsOutputChannel.logLine(
                `Printing information for ${project.getProjectName()}`,
              );
              this.diagnosticsOutputChannel.logHorizontalRule();
              await this.printProjectInfo(project);
            } catch (e) {
              this.diagnosticsOutputChannel.logNewLine();
              this.diagnosticsOutputChannel.logLine(
                "Failed to print all the info for the project...",
              );
              this.diagnosticsOutputChannel.logLine(`Error=${e}`);
            } finally {
              this.diagnosticsOutputChannel.logHorizontalRule();
            }
          }
          this.diagnosticsOutputChannel.logNewLine();
          this.diagnosticsOutputChannel.logLine(
            "Diagnostics completed successfully...",
          );
        } catch (e) {
          this.diagnosticsOutputChannel.logNewLine();
          this.diagnosticsOutputChannel.logLine(
            "Diagnostics ended with error...",
          );
          this.diagnosticsOutputChannel.logLine(`Error=${e}`);
        }
      }),
      commands.registerCommand(
        "dbtPowerUser.createAltimateNotebook",
        (args: OpenNotebookRequest | undefined) =>
          this.createAltimateNotebook(args),
      ),
      commands.registerCommand(
        "dbtPowerUser.openTargetSelector",
        async (
          targets,
          project: DBTProject,
          statusBar,
          currentTarget?: string,
        ) => {
          try {
            if (!targets) {
              return;
            }
            this.dbtTerminal.debug(
              "OpenTargetSelector",
              "Showing following targets",
              targets,
            );
            const sortedTargets = (targets as string[]).sort((a, b) => {
              if (a === currentTarget) {
                return -1;
              }
              if (b === currentTarget) {
                return 1;
              }
              return 0;
            });
            const items = sortedTargets.map((t) => ({
              label: t,
              description: t === currentTarget ? "(current)" : "",
            }));
            const selected = await window.showQuickPick(items, {
              title: "Select your target",
              canPickMany: false,
            });
            const target = selected?.label;
            if (target) {
              await project.setSelectedTarget(target);
              await statusBar.updateStatusBar();
              this.dbtTerminal.info(
                "OpenTargetSelector",
                "Selecting target",
                true,
                target,
              );
            }
          } catch (error) {
            this.dbtTerminal.error(
              "OpenTargetSelector",
              "An error occurred while changing target",
              error,
            );
            window.showErrorMessage(
              "An error occurred while changing target: " + error,
            );
          }
        },
      ),
      commands.registerCommand(
        "dbtPowerUser.createSqlFile",
        async (args: { code?: string; fileName?: string } | undefined) => {
          const { code, fileName } = args || {};
          try {
            const project =
              await this.queryManifestService.getOrPickProjectFromWorkspace();
            if (!project) {
              window.showErrorMessage("No dbt project selected.");
              return;
            }

            // Open a new untitled sql file by default
            let docOpenPromise = workspace.openTextDocument({
              language: "jinja-sql",
            });
            // If file name is provided, open the file in the project
            if (fileName) {
              const uri = Uri.parse(
                `${project.projectRoot}/${fileName}-${getFormattedDateTime()}.sql`,
              ).with({ scheme: "untitled" });
              docOpenPromise = workspace.openTextDocument(uri);
            }

            const annotationDecoration: TextEditorDecorationType =
              window.createTextEditorDecorationType({
                rangeBehavior: DecorationRangeBehavior.OpenOpen,
              });

            const contentText =
              "Enter your query here and execute it just like any dbt model file. This file is unsaved, you can either save it to your project or save it as a bookmark for later usage or share it with your team members.";

            const decorations = [
              {
                renderOptions: {
                  before: {
                    color: "#666666",
                    contentText,
                    // hacking to add more css properties
                    width: "90%;display: block;white-space: pre-line;",
                  },
                },
                range: new Range(2, 0, 2, 0),
              },
            ];

            docOpenPromise.then((doc) => {
              // Execute and the code lens use the project New query resolved.
              this.dbtProjectContainer.setProjectForUntitledDocument(
                doc.uri,
                project.projectRoot,
              );
              const closeListener = workspace.onDidCloseTextDocument(
                (closed) => {
                  if (closed.uri.toString() === doc.uri.toString()) {
                    this.dbtProjectContainer.forgetProjectForUntitledDocument(
                      doc.uri,
                    );
                    closeListener.dispose();
                  }
                },
              );
              // set this to sql language so we can bind codelens and other features
              languages.setTextDocumentLanguage(doc, "jinja-sql");
              window.showTextDocument(doc).then((editor) => {
                editor.edit((editBuilder) => {
                  const entireDocumentRange = new Range(
                    doc.positionAt(0),
                    doc.positionAt(doc.getText().length),
                  );
                  editBuilder.replace(entireDocumentRange, code || "\n");

                  editor.setDecorations(annotationDecoration, decorations);
                  setTimeout(() => {
                    commands.executeCommand("cursorMove", {
                      to: "up",
                      by: "line",
                      value: 1,
                    });
                  }, 0);
                  const disposable = workspace.onDidChangeTextDocument((e) => {
                    const activeEditor = window.activeTextEditor;
                    if (activeEditor && e.document === editor.document) {
                      if (activeEditor.document.getText().trim()) {
                        activeEditor.setDecorations(annotationDecoration, []);
                        disposable.dispose();
                      }
                    }
                  });
                });
              });
            });
          } catch (e) {
            const message = (e as Error).message;
            this.dbtTerminal.error("createSqlFile", message, e, true);
            window.showErrorMessage(message);
          }
        },
      ),
      commands.registerCommand("dbtPowerUser.sqlLineage", async () => {
        const activeUri = window.activeTextEditor?.document.uri;
        if (activeUri?.scheme === SqlPreviewContentProvider.SCHEME) {
          // The compiled-SQL preview is a read-only derived artifact served by
          // a TextDocumentContentProvider; workspace.fs has no provider for its
          // scheme, so reading it throws ENOPRO. Visualize SQL operates on the
          // source model, so there is nothing to visualize from the preview.
          window.showInformationMessage(
            "Visualize SQL runs on a dbt model file, not the compiled SQL preview.",
          );
          return;
        }
        window.withProgress(
          {
            title: "Retrieving SQL visualization",
            location: ProgressLocation.Notification,
            cancellable: false,
          },
          async (_, token) => {
            try {
              const modelName = this.sqlLineagePanel.getActiveEditorFilename();
              const lineage = await this.sqlLineagePanel.getSQLLineage(token);
              const panel = window.createWebviewPanel(
                SQLLineagePanel.viewType,
                `${modelName} - visualization`,
                ViewColumn.Two,
                { retainContextWhenHidden: true, enableScripts: true },
              );
              this.sqlLineagePanel.renderSqlVisualizer(panel, lineage);
            } catch (e) {
              // The central 402 handler already showed the out-of-credits popup.
              if (e instanceof ExecutionsExhaustedException) {
                return;
              }
              const errorMessage = (e as Error)?.message;
              this.dbtTerminal.error("sqlLineage", errorMessage, e, true);
              window.showErrorMessage(errorMessage);
            }
          },
        );
      }),
      commands.registerCommand(
        "dbtPowerUser.showDocumentation",
        async (modelName) => {
          const result = queryManifestService.getEventByCurrentProject();
          if (!result) {
            return;
          }
          const { event } = result;
          if (!event) {
            return;
          }
          const { nodeMetaMap } = event;
          const model = nodeMetaMap.lookupByBaseName(modelName);
          if (!model?.path) {
            return;
          }
          const doc = await workspace.openTextDocument(Uri.file(model.path));
          await window.showTextDocument(doc);
          await commands.executeCommand("dbtPowerUser.DocsEdit.focus");
        },
      ),
      commands.registerCommand(
        "dbtPowerUser.showAltimateNotebooksQuickPick",
        async () => {
          const notebookQuickPick = new NotebookQuickPick();
          await notebookQuickPick.showNotebookPicker();
        },
      ),
      commands.registerCommand(
        "dbtPowerUser.datapilotProfileYourQuery",
        (cell?: NotebookCell) =>
          profileNotebookCell(
            cell,
            () => this.queryManifestService.getOrPickProjectFromWorkspace(),
            this.notebookDependencies,
          ),
      ),
      commands.registerCommand(
        "dbtPowerUser.showNotebookProfileQuery",
        async () => {
          await commands.executeCommand("dbtPowerUser.createAltimateNotebook", {
            template: "Profile your query",
          });
        },
      ),
      commands.registerCommand(
        "dbtPowerUser.showNotebookTestSuggestions",
        async () => {
          await commands.executeCommand("dbtPowerUser.createAltimateNotebook", {
            template: "Get test suggestions",
          });
        },
      ),
      commands.registerCommand(
        "dbtPowerUser.showNotebookGenerateBaseModelSql",
        async () => {
          await commands.executeCommand("dbtPowerUser.createAltimateNotebook", {
            template: "Generate dbt base model sql",
          });
        },
      ),
      commands.registerCommand(
        "dbtPowerUser.showNotebookGenerateModelYaml",
        async () => {
          await commands.executeCommand("dbtPowerUser.createAltimateNotebook", {
            template: "Generate dbt model yaml",
          });
        },
      ),
      commands.registerCommand(
        "dbtPowerUser.showNotebookGenerateModelCTE",
        async () => {
          await commands.executeCommand("dbtPowerUser.createAltimateNotebook", {
            template: "Generate dbt model CTE",
          });
        },
      ),
      commands.registerCommand("dbtPowerUser.applyDeferConfig", async () => {
        const projects = this.dbtProjectContainer.getProjects();
        try {
          await Promise.all(
            projects.map((project) => project.applyDeferConfig()),
          );
          window.showInformationMessage("Applied defer configuration");
        } catch (error) {
          this.dbtTerminal.error(
            "applyDeferConfig",
            "Failed to apply defer configuration",
            error,
          );
          window.showErrorMessage(
            `Failed to apply defer configuration: ${error}`,
          );
        }
      }),
      commands.registerCommand(
        "dbtPowerUser.askAltimateAboutSelection",
        async () => {
          const context = this.altimateCodeChatService.getEditorContext();
          if (!context) {
            return;
          }
          await this.altimateCodeChatService.openChat({
            prefillMessage: `Regarding this code from \`@${context.relativePath}\`:\n\`\`\`\n${context.code}\n\`\`\`\n`,
            title: `Ask: ${context.fileName}`,
            beside: true,
          });
        },
      ),
      commands.registerCommand("dbtPowerUser.explainWithAltimate", async () => {
        const context = this.altimateCodeChatService.getEditorContext();
        if (!context) {
          return;
        }
        await this.altimateCodeChatService.openChat({
          initialMessage: `Explain the following code from \`@${context.relativePath}\`:\n\`\`\`sql\n${context.code}\n\`\`\``,
          title: `Explain: ${context.fileName}`,
          beside: true,
        });
      }),
      commands.registerCommand(
        "dbtPowerUser.optimizeWithAltimate",
        async () => {
          const context = this.altimateCodeChatService.getEditorContext();
          if (!context) {
            return;
          }
          await this.altimateCodeChatService.openChat({
            initialMessage: `Optimize the following SQL from \`@${context.relativePath}\` for performance and readability:\n\`\`\`sql\n${context.code}\n\`\`\``,
            title: `Optimize: ${context.fileName}`,
            beside: true,
          });
        },
      ),
      commands.registerCommand("dbtPowerUser.changeWithAltimate", async () => {
        const context = this.altimateCodeChatService.getEditorContext();
        if (!context) {
          return;
        }
        await this.altimateCodeChatService.openChat({
          initialMessage: `I want to make changes to the SQL in \`@${context.relativePath}\`:\n\`\`\`sql\n${context.code}\n\`\`\`\nWhat do you need to know from me to make the right changes?`,
          title: `Change: ${context.fileName}`,
          beside: true,
        });
      }),
      commands.registerCommand(
        "dbtPowerUser.translateWithAltimate",
        async () => {
          const context = this.altimateCodeChatService.getEditorContext();
          if (!context) {
            return;
          }

          const SQL_DIALECTS = [
            "bigquery",
            "clickhouse",
            "databricks",
            "doris",
            "duckdb",
            "hive",
            "mysql",
            "oracle",
            "postgres",
            "redshift",
            "snowflake",
            "spark",
            "sqlserver",
            "starrocks",
            "synapse",
            "teradata",
            "trino",
          ];

          const sourceDialect = await window.showQuickPick(SQL_DIALECTS, {
            title: "Translate SQL with Altimate Code — Step 1 of 2",
            placeHolder: "Select source dialect",
          });
          if (!sourceDialect) {
            return;
          }

          // Auto-detect target from project adapter type if available
          let defaultTarget: string | undefined;
          try {
            defaultTarget = this.queryManifestService
              .getProject()
              ?.getAdapterType();
          } catch {
            // ignore — optional
          }

          const targetItems: { label: string; description?: string }[] =
            SQL_DIALECTS.filter((d) => d !== sourceDialect).map((d) => ({
              label: d,
              description: d === defaultTarget ? "current project" : undefined,
            }));

          // Bubble project adapter to the top
          if (defaultTarget) {
            const idx = targetItems.findIndex((i) => i.label === defaultTarget);
            if (idx > 0) {
              const [item] = targetItems.splice(idx, 1);
              targetItems.unshift(item);
            }
          }

          const targetPick = await window.showQuickPick(targetItems, {
            title: "Translate SQL with Altimate Code — Step 2 of 2",
            placeHolder: "Select target dialect",
          });
          if (!targetPick) {
            return;
          }
          const targetDialect = targetPick.label;

          await this.altimateCodeChatService.openChat({
            initialMessage: `Translate the following SQL from \`@${context.relativePath}\` from **${sourceDialect}** to **${targetDialect}** dialect:\n\`\`\`sql\n${context.code}\n\`\`\``,
            title: `Translate: ${context.fileName}`,
            beside: true,
          });
        },
      ),
      commands.registerCommand(
        "dbtPowerUser.analyzeFileWithAltimate",
        async (uri?: Uri) => {
          const fileUri = uri ?? window.activeTextEditor?.document.uri;
          if (!fileUri) {
            return;
          }
          const ctx = this.altimateCodeChatService.getContextForUri(fileUri);
          if (!ctx) {
            return;
          }
          await this.altimateCodeChatService.openChat({
            initialMessage: `Analyze \`@${ctx.relativePath}\` for dbt best practices, performance, and documentation completeness.`,
            title: `Analyze: ${ctx.fileName}`,
            beside: true,
          });
        },
      ),
      // Feature 1: dbt run/build/test failure notification
      this.runHistoryService.onHistoryChanged(async (entry) => {
        if (!entry) {
          return;
        }
        const failed = entry.results.filter((r) => r.status === "error");
        if (failed.length === 0) {
          return;
        }
        const label =
          failed.length === 1
            ? `\`${failed[0].name}\` failed`
            : `${failed.length} failures in \`${entry.command}\``;
        const clicked = await window.showErrorMessage(
          `dbt: ${label}`,
          "Fix with Altimate Code",
        );
        if (clicked === "Fix with Altimate Code") {
          this.telemetry.sendTelemetryEvent(
            TelemetryEvents["AltimateCode/RunFailureClick"],
            {
              command: entry.command,
              modelName: failed.length === 1 ? failed[0].name : "",
            },
            { failedCount: failed.length },
          );
          await this.altimateCodeChatService.openChat({
            initialMessage: buildRunFailurePrompt(entry, failed),
            title: `Fix: ${entry.command}`,
            beside: true,
          });
        }
      }),
      // Feature 2: dbt compilation/parse error notification
      this.runHistoryService.onCommandFailed(
        async ({ command, error }: CommandFailedEvent) => {
          const clicked = await window.showErrorMessage(
            `dbt command failed: ${command}`,
            "Fix with Altimate Code",
          );
          if (clicked === "Fix with Altimate Code") {
            this.telemetry.sendTelemetryEvent(
              TelemetryEvents["AltimateCode/CommandFailureClick"],
              { command },
            );
            await this.altimateCodeChatService.openChat({
              initialMessage: buildCommandErrorPrompt(command, error),
              title: `Fix: ${command}`,
              beside: true,
            });
          }
        },
      ),
      // Feature 3: Explain why this test failed (run history tree)
      commands.registerCommand(
        "dbtPowerUser.explainTestFailure",
        async (item: ResultTreeItem) => {
          const prompt = buildTestFailurePrompt(
            item.result,
            item.parentCommand,
          );
          this.telemetry.sendTelemetryEvent(
            TelemetryEvents["AltimateCode/ExplainTestFailureClick"],
            {
              testName: item.result.name,
              command: item.parentCommand ?? "",
            },
          );
          await this.altimateCodeChatService.openChat({
            initialMessage: prompt,
            title: `Explain: ${item.result.name}`,
            beside: true,
          });
        },
      ),
      // Feature 4: Fix run failure from run history tree (model/seed/snapshot)
      commands.registerCommand(
        "dbtPowerUser.fixRunFailure",
        async (item: ResultTreeItem) => {
          const prompt = buildRunResultFailurePrompt(
            item.result,
            item.parentCommand,
          );
          this.telemetry.sendTelemetryEvent(
            TelemetryEvents["AltimateCode/RunHistoryFixClick"],
            {
              modelName: item.result.name,
              resourceType: item.result.resourceType,
              command: item.parentCommand ?? "",
            },
          );
          await this.altimateCodeChatService.openChat({
            initialMessage: prompt,
            title: `Fix: ${item.result.name}`,
            beside: true,
          });
        },
      ),
    );
  }

  private async printProjectInfo(project: DBTProject) {
    this.diagnosticsOutputChannel.logLine(
      `Project Name=${project.getProjectName()}`,
    );
    this.diagnosticsOutputChannel.logLine(
      `Adapter Type=${project.getAdapterType()}`,
    );

    const dbtVersion = project.getDBTVersion();
    if (!dbtVersion) {
      this.diagnosticsOutputChannel.logLine("DBT is not initialized properly");
    } else {
      this.diagnosticsOutputChannel.logLine(
        `DBT version=${dbtVersion.join(".")}`,
      );
    }

    const dbtIntegrationMode = getDbtIntegrationMode();
    if (dbtIntegrationMode === "fusion") {
      this.diagnosticsOutputChannel.logLine(
        "Python bridge is not used in fusion mode",
      );
    } else if (!project.getPythonBridgeStatus()) {
      this.diagnosticsOutputChannel.logLine("Python bridge is not connected");
    } else {
      this.diagnosticsOutputChannel.logLine("Python bridge is connected");
    }

    this.diagnosticsOutputChannel.logNewLine();

    const paths = [
      {
        pathType: "DBT Project File",
        path: project.getDBTProjectFilePath(),
      },
      { pathType: "Target", path: project.getTargetPath() },
      {
        pathType: "PackageInstall",
        path: project.getPackageInstallPath(),
      },
      { pathType: "Manifest", path: project.getManifestPath() },
      { pathType: "Catalog", path: project.getCatalogPath() },
      ...(project.getModelPaths() || []).map((path) => ({
        pathType: "Model",
        path,
      })),
      ...(project.getSeedPaths() || []).map((path) => ({
        pathType: "Seed",
        path,
      })),
      ...(project.getMacroPaths() || []).map((path) => ({
        pathType: "Macro",
        path,
      })),
    ];

    for (const p of paths) {
      if (!p.path) {
        this.diagnosticsOutputChannel.logLine(`${p.pathType} path not found`);
        continue;
      }
      let line = `${p.pathType} path=${p.path}\t\t`;
      if (!existsSync(p.path)) {
        line += "File doesn't exists at location";
      } else {
        line += "File exists at location";
      }
      this.diagnosticsOutputChannel.logLine(line);
    }

    const dbtProjectFilePath = project.getDBTProjectFilePath();
    if (existsSync(dbtProjectFilePath)) {
      this.diagnosticsOutputChannel.logNewLine();
      this.diagnosticsOutputChannel.logNewLine();
      this.diagnosticsOutputChannel.logLine("dbt_project.yml");
      this.diagnosticsOutputChannel.logHorizontalRule();
      const fileContent = readFileSync(dbtProjectFilePath, "utf8");
      this.diagnosticsOutputChannel.logLine(fileContent.replace(/\n/g, "\r\n"));
      this.diagnosticsOutputChannel.logHorizontalRule();
    }

    this.diagnosticsOutputChannel.logNewLine();
    const diagnostics = project.getAllDiagnostic();
    this.diagnosticsOutputChannel.logLine(
      `Number of diagnostics issues=${diagnostics.length}`,
    );
    for (const d of diagnostics) {
      this.diagnosticsOutputChannel.logLine(d.message);
    }
    await project.debug(false);
  }

  private runSelectedQuery(uri: Uri, range: Range): void {
    // Get the document and extract the selected text
    const document = workspace.textDocuments.find(
      (doc) => doc.uri.toString() === uri.toString(),
    );
    if (!document) {
      window.showErrorMessage("Document not found");
      return;
    }

    const selectedQuery = document.getText(range);
    if (!selectedQuery.trim()) {
      window.showErrorMessage("No query selected");
      return;
    }

    // Create a model name based on the selection - use "cte_query" as default
    const modelName = "cte_query";

    // Execute the selected query using the existing infrastructure
    this.dbtProjectContainer.executeSQL(uri, selectedQuery, modelName);
  }

  private async runCteWithDependencies(
    uri: Uri,
    cteIndex: number,
    ctes: CteInfo[],
  ): Promise<void> {
    this.dbtTerminal.debug(
      "CteExecution",
      `Starting CTE execution for index ${cteIndex} with ${ctes.length} total CTEs`,
    );

    try {
      // Get the document asynchronously
      let document = workspace.textDocuments.find(
        (doc) => doc.uri.toString() === uri.toString(),
      );

      if (!document) {
        // Try to open the document if not found in workspace
        try {
          document = await workspace.openTextDocument(uri);
        } catch (error) {
          this.dbtTerminal.error(
            "CteExecution",
            `Failed to open document: ${uri.toString()}`,
            error,
          );
          window.showErrorMessage("Document not found and could not be opened");
          return;
        }
      }

      const text = document.getText();

      // Find the target CTE and all its dependencies
      const targetCte = ctes[cteIndex];
      if (!targetCte) {
        this.dbtTerminal.warn(
          "CteExecution",
          `CTE not found at index ${cteIndex}, available CTEs: ${ctes.length}`,
        );
        window.showErrorMessage("CTE not found");
        return;
      }

      this.dbtTerminal.debug(
        "CteExecution",
        `Target CTE: ${targetCte.name} (index: ${targetCte.index})`,
      );

      // Get all CTEs from the same WITH clause that come before or at the target index
      const sameScopeCtesUpToTarget = ctes.filter(
        (cte) =>
          cte.withClauseStart === targetCte.withClauseStart &&
          cte.index <= targetCte.index,
      );

      this.dbtTerminal.debug(
        "CteExecution",
        `Found ${sameScopeCtesUpToTarget.length} CTEs in dependency chain: ${sameScopeCtesUpToTarget.map((c) => c.name).join(", ")}`,
      );

      // Build the complete query with dependencies
      const cteDefinitions: string[] = [];

      for (const cte of sameScopeCtesUpToTarget) {
        // Extract the full CTE definition (name + AS + query)
        const cteStart = cte.range.start;

        // Get from CTE name to end of its query
        const cteStartPos = document.offsetAt(cteStart);

        // Improved regex to handle quoted identifiers, dotted names, and complex column lists
        // Supports: identifier, "quoted identifier", schema.table, `backtick quoted`, [bracket quoted]
        const cteNameMatch = text
          .substring(cteStartPos)
          .match(
            /^((?:[a-zA-Z_][a-zA-Z0-9_]*|"[^"]+"|`[^`]+`|\[[^\]]+\])(?:\.(?:[a-zA-Z_][a-zA-Z0-9_]*|"[^"]+"|`[^`]+`|\[[^\]]+\]))*(?:\s*\([^)]*\))?)\s+as\s*\(/i,
          );

        if (cteNameMatch) {
          const cteQuery = document.getText(cte.queryRange);
          const fullCteDefinition = `${cteNameMatch[1]} AS (\n${cteQuery}\n)`;
          cteDefinitions.push(fullCteDefinition);

          this.dbtTerminal.debug(
            "CteExecution",
            `Added CTE to query: ${cteNameMatch[1]} (${cteQuery.length} chars)`,
          );
        } else {
          this.dbtTerminal.warn(
            "CteExecution",
            `Could not parse CTE definition for: ${cte.name}`,
          );
        }
      }

      // Check if we have any valid CTE definitions
      if (cteDefinitions.length === 0) {
        this.dbtTerminal.warn(
          "CteExecution",
          "No valid CTE definitions found, cannot build query",
        );
        window.showErrorMessage("Failed to extract CTE definitions");
        return;
      }

      // Build the complete query including preamble before WITH clause
      // Extract everything before the WITH clause (dbt configs, variables, etc.)
      const preamble = text.substring(0, targetCte.withClauseStart).trim();

      let query = "";
      if (preamble) {
        query += preamble + "\n\n";
        this.dbtTerminal.debug(
          "CteExecution",
          `Including preamble (${preamble.length} chars) before WITH clause`,
        );
      }

      query += "WITH ";
      query += cteDefinitions.join(",\n");

      // Add a simple SELECT to execute the target CTE with proper quoting
      const quotedTargetName = this.quoteSqlIdentifier(targetCte.name);
      query += `\nSELECT * FROM ${quotedTargetName}`;

      this.dbtTerminal.debug(
        "CteExecution",
        `Generated query length: ${query.length} characters`,
      );

      // Create a unique model name with timestamp to prevent collisions
      const timestamp = Date.now();
      const hash = this.generateShortHash(targetCte.name + timestamp);
      const modelName = `cte_${targetCte.name}_${hash}`;

      this.dbtTerminal.debug(
        "CteExecution",
        `Executing CTE query with model name: ${modelName}`,
      );

      // Execute the complete query with dependencies
      this.dbtProjectContainer.executeSQL(uri, query, modelName);
    } catch (error) {
      this.dbtTerminal.error(
        "CteExecution",
        "Unexpected error in runCteWithDependencies",
        error,
      );
      window.showErrorMessage(
        `Failed to execute CTE: ${error instanceof Error ? error.message : "Unknown error"}`,
      );
    }
  }

  private quoteSqlIdentifier(identifier: string): string {
    // If identifier is already quoted or contains dots, return as-is
    if (identifier.match(/^["'`\[]/) || identifier.includes(".")) {
      return identifier;
    }

    // If identifier contains special characters or spaces, quote it
    if (!identifier.match(/^[a-zA-Z_][a-zA-Z0-9_]*$/)) {
      return `"${identifier}"`;
    }

    return identifier;
  }

  private generateShortHash(input: string): string {
    // Simple hash function to generate a short unique suffix
    let hash = 0;
    for (let i = 0; i < input.length; i++) {
      const char = input.charCodeAt(i);
      hash = (hash << 5) - hash + char;
      hash = hash & hash; // Convert to 32-bit integer
    }
    return Math.abs(hash).toString(36).substring(0, 6);
  }

  // Every notebook entry point (commands, quick pick, editor menus, the
  // Actions and query panels) runs this command. Without Python it asks for
  // an interpreter before creating a notebook that could not run. Notebooks
  // opened another way are gated in `PythonGatedClientMapper`.
  async createAltimateNotebook(args: OpenNotebookRequest | undefined) {
    const missing = findMissingPython(this.pythonEnvironment);
    if (missing) {
      stampBlocked(this.telemetry, TelemetryEvents["Notebook/Launch"], missing);
      await promptForPython(NOTEBOOK_NEEDS, missing);
      return;
    }
    this.notebookController.createNotebook(args);
  }

  dispose() {
    while (this.disposables.length) {
      const x = this.disposables.pop();
      if (x) {
        x.dispose();
      }
    }
  }
}
