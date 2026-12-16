import type { RunResultsEventData } from "@altimateai/dbt-integration";
import {
  DataPilotHealtCheckParams,
  DBTTerminal,
  EnvironmentVariables,
  RunModelParams,
  RunModelType,
} from "@altimateai/dbt-integration";
import * as fs from "fs";
import { inject } from "inversify";
import { basename } from "path";
import { gte, valid } from "semver";
import {
  commands,
  Disposable,
  EventEmitter,
  ExtensionContext,
  Uri,
  window,
  workspace,
  WorkspaceFolder,
} from "vscode";
import { AltimateRequest } from "../altimate";
import { DBTClient } from "../dbt_client";
import { AltimateDatapilot } from "../dbt_client/datapilot";
import { extractDbtSubcommand } from "../utils";
import { DBTProject, PreviewMode, RecheckTrigger } from "./dbtProject";
import { DBTWorkspaceFolder } from "./dbtWorkspaceFolder";
import {
  ManifestCacheChangedEvent,
  RebuildManifestCombinedStatusChange,
  RebuildManifestStatusChange,
} from "./event/manifestCacheChangedEvent";

/**
 * Get Started progress for this workspace, kept so the page reopens where
 * the user left it. Whether it opens on first run at all is the global
 * `showSetupWalkthrough`.
 */
export const ONBOARDING_STATE_KEY = "onboarding.state";

export interface OnboardingState {
  screen?: string;
  projectRoot?: string;
  validation?: { models: number; seeds: number; tests: number } | null;
  workspaceSkipped?: boolean;
  /** Reopen the page on the next activation, after a window reload. */
  resume?: boolean;
  finished?: boolean;
}

export interface ProjectRegisteredUnregisteredEvent {
  root: Uri;
  name: string;
  registered: boolean;
}

export interface DBTProjectsInitializationEvent {}

export class DBTProjectContainer implements Disposable {
  public onDBTInstallationVerification =
    this.dbtClient.onDBTInstallationVerification;
  private _onDBTProjectsInitializationEvent =
    new EventEmitter<DBTProjectsInitializationEvent>();
  public readonly onDBTProjectsInitialization =
    this._onDBTProjectsInitializationEvent.event;
  dbtWorkspaceFolders: DBTWorkspaceFolder[] = [];
  private _onManifestChanged = new EventEmitter<ManifestCacheChangedEvent>();
  private _onProjectRegisteredUnregistered =
    new EventEmitter<ProjectRegisteredUnregisteredEvent>();
  public readonly onManifestChanged = this._onManifestChanged.event;
  public readonly onProjectRegisteredUnregistered =
    this._onProjectRegisteredUnregistered.event;
  private disposables: Disposable[] = [
    this._onManifestChanged,
    this._onProjectRegisteredUnregistered,
  ];
  private context?: ExtensionContext;
  private projects: Map<Uri, string> = new Map<Uri, string>();
  private _onRebuildManifestStatusChange =
    new EventEmitter<RebuildManifestCombinedStatusChange>();
  readonly onRebuildManifestStatusChange =
    this._onRebuildManifestStatusChange.event;
  private rebuildManifestStatusChangeMap = new Map<string, boolean>();
  // Project root chosen for an untitled query document, keyed by document URI.
  private untitledDocumentProjects = new Map<string, Uri>();
  private _onDidChangeUntitledDocumentProject = new EventEmitter<Uri>();
  readonly onDidChangeUntitledDocumentProject =
    this._onDidChangeUntitledDocumentProject.event;
  private _onProjectRebuildManifestStatusChange =
    new EventEmitter<RebuildManifestStatusChange>();
  /** Each project's manifest rebuild starting and ending. */
  readonly onProjectRebuildManifestStatusChange =
    this._onProjectRebuildManifestStatusChange.event;

  constructor(
    private dbtClient: DBTClient,
    @inject("Factory<DBTWorkspaceFolder>")
    private dbtWorkspaceFolderFactory: (
      workspaceFolder: WorkspaceFolder,
      _onManifestChanged: EventEmitter<ManifestCacheChangedEvent>,
      _onProjectRegisteredUnregistered: EventEmitter<ProjectRegisteredUnregisteredEvent>,
      pythonPath?: string,
      envVars?: EnvironmentVariables,
    ) => DBTWorkspaceFolder,
    @inject("DBTTerminal")
    private dbtTerminal: DBTTerminal,
    private altimateDatapilot: AltimateDatapilot,
    private altimate: AltimateRequest,
  ) {
    this.disposables.push(
      workspace.onDidChangeWorkspaceFolders(async (event) => {
        const { added, removed } = event;
        await Promise.all(
          added.map(
            async (folder) => await this.registerWorkspaceFolder(folder),
          ),
        );
        removed.forEach((removedWorkspaceFolder) =>
          this.unregisterWorkspaceFolder(removedWorkspaceFolder),
        );
      }),
      this.dbtClient,
      this.dbtTerminal,
    );
    this._onProjectRegisteredUnregistered.event((event) => {
      if (event.registered) {
        this.projects.set(event.root, event.name);
      } else {
        this.projects.delete(event.root);
      }
    });
  }

  setContext(context: ExtensionContext) {
    this.context = context;
  }

  showErrorIfDbtOrPythonNotInstalled() {
    return this.dbtClient.showErrorIfDbtOrPythonNotInstalled();
  }

  showErrorIfDbtIsNotInstalled() {
    return this.dbtClient.showErrorIfDbtIsNotInstalled();
  }

  async initializeDBTProjects(): Promise<void> {
    const folders = workspace.workspaceFolders;
    if (folders === undefined) {
      return;
    }
    await Promise.all(
      folders.map((folder) => this.registerWorkspaceFolder(folder)),
    );
    this._onDBTProjectsInitializationEvent.fire({});
  }

  async initializeWalkthrough() {
    const onboarding = this.getFromWorkspaceState(ONBOARDING_STATE_KEY) as
      | OnboardingState
      | undefined;
    // Changing the integration type reloads the window mid-flow.
    if (onboarding?.resume) {
      this.setToWorkspaceState(ONBOARDING_STATE_KEY, {
        ...onboarding,
        resume: false,
      });
      commands.executeCommand(
        "dbtPowerUser.openOnboarding",
        undefined,
        "resume",
      );
      return;
    }
    const isWalkthroughDisabledFromSettings = workspace
      .getConfiguration("dbt")
      .get("hideWalkthrough", false);
    const showSetupWalkthrough = this.getFromGlobalState(
      "showSetupWalkthrough",
    );
    if (
      isWalkthroughDisabledFromSettings ||
      showSetupWalkthrough === false ||
      onboarding?.finished
    ) {
      return;
    }
    // First run opens Get Started once a workspace with a dbt project is open.
    const projectFiles = await workspace.findFiles(
      "**/dbt_project.yml",
      "**/{node_modules,dbt_packages,dbt_modules}/**",
      1,
    );
    if (projectFiles.length === 0) {
      return;
    }
    this.dbtTerminal.debug(
      "dbtProjectContainer:setupWalkthroughDisplayed",
      "opening Get Started on first run",
    );
    commands.executeCommand(
      "setContext",
      "dbtPowerUser.showSetupWalkthrough",
      false,
    );
    this.setToGlobalState("showSetupWalkthrough", false);
    commands.executeCommand(
      "dbtPowerUser.openOnboarding",
      undefined,
      "firstRun",
    );
  }

  get extensionUri() {
    return this.context!.extensionUri;
  }

  get secrets() {
    return this.context!.secrets;
  }

  get extensionVersion() {
    return this.context!.extension.packageJSON.version;
  }

  setToWorkspaceState(key: string, value: any) {
    this.context!.workspaceState.update(key, value);
  }
  getFromWorkspaceState(key: string): any {
    return this.context!.workspaceState.get(key);
  }
  setToGlobalState(key: string, value: any) {
    this.context!.globalState.update(key, value);
  }

  getFromGlobalState(key: string): any {
    return this.context!.globalState.get(key);
  }

  get extensionId(): string {
    return this.context?.extension.id.toString() || "";
  }

  get pythonInstalled(): boolean {
    return this.dbtClient.pythonInstalled ?? false;
  }

  get dbtInstalled(): boolean {
    return this.dbtClient.dbtInstalled ?? false;
  }

  // TODO: bypasses events and could be inconsistent
  getPackageName = (uri: Uri): string | undefined => {
    return this.findDBTProject(uri)?.findPackageName(uri);
  };

  // TODO: bypasses events and could be inconsistent
  getProjectRootpath = (uri: Uri): Uri | undefined => {
    return this.findDBTProject(uri)?.projectRoot;
  };

  async detectDBT(): Promise<void> {
    await this.dbtClient.detectDBT();
  }

  async reinitialize(): Promise<void> {
    // Dispose all existing workspace folders
    this.dbtWorkspaceFolders.forEach((workspaceFolder) =>
      workspaceFolder.dispose(),
    );
    this.dbtWorkspaceFolders = [];

    // Clear projects map
    this.projects.clear();

    // Clear rebuild manifest status map
    this.rebuildManifestStatusChangeMap.clear();

    // Re-detect DBT with new integration type
    await this.detectDBT();

    // Re-initialize DBT projects
    await this.initializeDBTProjects();
  }

  /** Initializes every project on a new dbt process, after a change to dbt or
   * its interpreter that a running process doesn't see. */
  async initialize(trigger: RecheckTrigger) {
    this.getProjects().forEach((project) => project.restart(trigger));
  }

  executeSQL(
    uri: Uri,
    query: string,
    modelName: string,
    previewMode: PreviewMode = "inline",
  ): void {
    if (uri.scheme === "untitled") {
      this.executeUntitledSQL(uri, query, modelName, previewMode);
      return;
    }
    const project = this.findDBTProject(uri);
    if (project === undefined) {
      // Execute did nothing at all here: no panel, no message.
      window.showWarningMessage(
        `Can't execute the query: ${basename(uri.fsPath)} isn't in a dbt project Power User has loaded. If its project is still loading, try again once it's ready.`,
      );
      return;
    }
    project.executeSQLOnQueryPanel(query, modelName, previewMode, uri);
  }

  /** Remember the project an untitled query document runs in. */
  setProjectForUntitledDocument(documentUri: Uri, projectRoot: Uri): void {
    this.untitledDocumentProjects.set(documentUri.toString(), projectRoot);
    this._onDidChangeUntitledDocumentProject.fire(documentUri);
  }

  forgetProjectForUntitledDocument(documentUri: Uri): void {
    this.untitledDocumentProjects.delete(documentUri.toString());
    this._onDidChangeUntitledDocumentProject.fire(documentUri);
  }

  /**
   * The project an untitled query document runs in: the one remembered for
   * this document (New query or its code lens), else the project picked for
   * the workspace, else the project its path is in, else the only project.
   */
  findProjectForUntitledDocument(documentUri: Uri): DBTProject | undefined {
    const remembered = this.untitledDocumentProjects.get(
      documentUri.toString(),
    );
    const selected = this.getFromWorkspaceState("dbtPowerUser.projectSelected");
    // After a reload the stored Uri is plain JSON; the description holds the root path.
    const selectedRoot = selected?.uri?.fsPath ?? selected?.description;
    const projects = this.getProjects();
    const byRoot = (root?: string) =>
      root === undefined
        ? undefined
        : projects.find((project) => project.projectRoot.fsPath === root);
    return (
      byRoot(remembered?.fsPath) ??
      byRoot(selectedRoot) ??
      this.findDBTProject(documentUri) ??
      (projects.length === 1 ? projects[0] : undefined)
    );
  }

  private async executeUntitledSQL(
    uri: Uri,
    query: string,
    modelName: string,
    previewMode: PreviewMode,
  ): Promise<void> {
    let project = this.findProjectForUntitledDocument(uri);
    if (!project) {
      if (this.getProjects().length === 0) {
        window.showErrorMessage(
          "No dbt project found in this workspace to run the query in.",
        );
        return;
      }
      // Several projects and none chosen for this query yet: ask.
      await commands.executeCommand("dbtPowerUser.pickProject", uri);
      project = this.findProjectForUntitledDocument(uri);
      if (!project) {
        return;
      }
    }
    project.executeSQLOnQueryPanel(query, modelName, previewMode, uri);
  }

  runModel(modelPath: Uri, type?: RunModelType) {
    this.findDBTProject(modelPath)?.runModel(
      this.createModelParams(modelPath, type),
    );
  }

  buildModel(modelPath: Uri, type?: RunModelType) {
    this.findDBTProject(modelPath)?.buildModel(
      this.createModelParams(modelPath, type),
    );
  }

  buildProject(modelPath: Uri, type?: RunModelType) {
    this.findDBTProject(modelPath)?.buildProject();
  }

  runTest(modelPath: Uri, testName: string) {
    this.findDBTProject(modelPath)?.runTest(testName);
  }

  runModelTest(modelPath: Uri, modelName: string) {
    this.findDBTProject(modelPath)?.runModelTest(modelName);
  }

  runModelByName(projectUri: Uri, modelName: string) {
    this.findDBTProject(projectUri)?.runModel({
      plusOperatorLeft: "",
      modelName,
      plusOperatorRight: "",
    });
  }

  compileModel(modelPath: Uri, type?: RunModelType) {
    this.findDBTProject(modelPath)?.compileModel(
      this.createModelParams(modelPath, type),
    );
  }

  generateDocs(modelPath: Uri) {
    this.findDBTProject(modelPath)?.generateDocs();
  }

  compileQuery(modelPath: Uri, query: string) {
    return this.findDBTProject(modelPath)?.compileQuery(query);
  }

  showRunSQL(modelPath: Uri) {
    this.findDBTProject(modelPath)?.showRunSQL(modelPath);
  }

  showCompiledSQL(modelPath: Uri) {
    this.findDBTProject(modelPath)?.showCompiledSql(modelPath);
  }

  generateSchemaYML(modelPath: Uri, modelName: string) {
    this.findDBTProject(modelPath)?.generateSchemaYML(modelPath, modelName);
  }

  /**
   * The registered project with the deepest root that contains `uri`, across
   * every workspace folder that contains it. Workspace folders can nest (a repo
   * root plus the dbt project inside it), and the folder listed first may not
   * have registered the project, for example when its `files.exclude` hides it.
   * When two folders registered the same root, the innermost folder's copy wins.
   */
  findDBTProject(uri: Uri): DBTProject | undefined {
    const depth = (u: Uri) => u.fsPath.length;
    return this.dbtWorkspaceFolders
      .filter((folder) => folder.contains(uri))
      .sort(
        (a, b) => depth(b.workspaceFolder.uri) - depth(a.workspaceFolder.uri),
      )
      .map((folder) => folder.findDBTProject(uri))
      .filter((project): project is DBTProject => project !== undefined)
      .reduce<DBTProject | undefined>(
        (deepest, project) =>
          deepest === undefined ||
          depth(project.projectRoot) > depth(deepest.projectRoot)
            ? project
            : deepest,
        undefined,
      );
  }

  getProjects(): DBTProject[] {
    return this.dbtWorkspaceFolders.flatMap((workspaceFolder) =>
      workspaceFolder.getProjects(),
    );
  }

  findProjectByName(projectName: string): DBTProject | undefined {
    return this.getProjects().find(
      (project) => project.getProjectName() === projectName,
    );
  }

  rerunFromHistory(entry: RunResultsEventData): void {
    const project = this.findProjectByName(entry.projectName);
    if (!project) {
      window.showErrorMessage(
        `Project "${entry.projectName}" is not currently loaded.`,
      );
      return;
    }

    const runModelParams = this.parseHistoryArgs(entry.args);

    switch (extractDbtSubcommand(entry.command)) {
      case "run":
        if (runModelParams.modelName) {
          project.runModel(runModelParams);
        } else {
          window.showWarningMessage(
            "Re-running project-wide dbt run is not currently supported. Please run from the terminal.",
          );
        }
        break;
      case "build":
        if (runModelParams.modelName) {
          project.buildModel(runModelParams);
        } else {
          project.buildProject();
        }
        break;
      case "test":
        if (entry.args.length > 0) {
          project.runTest(entry.args[0]);
        } else {
          window.showWarningMessage(
            "Re-running project-wide dbt test is not currently supported. Please run tests from the terminal.",
          );
        }
        break;
      case "compile":
        if (runModelParams.modelName) {
          project.compileModel(runModelParams);
        } else {
          window.showWarningMessage(
            "Re-running project-wide dbt compile is not currently supported. Please run from the terminal.",
          );
        }
        break;
      default:
        window.showWarningMessage(
          `Re-run is not supported for command: ${entry.command}`,
        );
    }
  }

  private parseHistoryArgs(args: string[]): RunModelParams {
    if (args.length === 0) {
      return { plusOperatorLeft: "", modelName: "", plusOperatorRight: "" };
    }
    const selector = args[0];
    const plusOperatorLeft = selector.startsWith("+") ? "+" : "";
    const plusOperatorRight = selector.endsWith("+") ? "+" : "";
    const modelName = selector.replace(/^\+/, "").replace(/\+$/, "");
    return { plusOperatorLeft, modelName, plusOperatorRight };
  }

  getAdapters(): string[] {
    return Array.from(
      new Set<string>(
        this.dbtWorkspaceFolders.flatMap((workspaceFolder) =>
          workspaceFolder.getAdapters(),
        ),
      ),
    );
  }

  getPythonEnvironment() {
    return this.dbtClient.getPythonEnvironment();
  }

  dispose() {
    this.dbtWorkspaceFolders.forEach((workspaceFolder) =>
      workspaceFolder.dispose(),
    );
    while (this.disposables.length) {
      const x = this.disposables.pop();
      if (x) {
        x.dispose();
      }
    }
  }

  private createModelParams(modelPath: Uri, type?: RunModelType) {
    const modelName = basename(
      fs.realpathSync.native(modelPath.fsPath),
      ".sql",
    );
    const plusOperatorLeft =
      type === RunModelType.RUN_PARENTS ||
      type === RunModelType.BUILD_PARENTS ||
      type === RunModelType.BUILD_CHILDREN_PARENTS
        ? "+"
        : "";
    const plusOperatorRight =
      type === RunModelType.RUN_CHILDREN ||
      type === RunModelType.BUILD_CHILDREN ||
      type === RunModelType.BUILD_CHILDREN_PARENTS
        ? "+"
        : "";
    return { plusOperatorLeft, modelName, plusOperatorRight };
  }

  private async registerWorkspaceFolder(
    workspaceFolder: WorkspaceFolder,
  ): Promise<void> {
    const dbtProjectWorkspaceFolder = this.dbtWorkspaceFolderFactory(
      workspaceFolder,
      this._onManifestChanged,
      this._onProjectRegisteredUnregistered,
    );
    this.disposables.push(
      dbtProjectWorkspaceFolder.onRebuildManifestStatusChange((e) => {
        this._onProjectRebuildManifestStatusChange.fire(e);
        this.rebuildManifestStatusChangeMap.set(
          e.project.projectRoot.fsPath,
          e.inProgress,
        );
        const inProgressProjects: DBTProject[] = Array.from(
          this.rebuildManifestStatusChangeMap.entries(),
        )
          .filter(([_, inProgress]) => inProgress)
          .map(([root, _]) => root)
          .map((root) => this.findDBTProject(Uri.file(root)))
          .filter((project) => project !== undefined) as DBTProject[];

        this._onRebuildManifestStatusChange.fire({
          projects: inProgressProjects,
          inProgress: inProgressProjects.length > 0,
        });
      }),
    );
    this.dbtWorkspaceFolders.push(dbtProjectWorkspaceFolder);
    this.dbtTerminal.debug(
      "dbtProjectContainer:registerWorkspaceFolder",
      "dbtWorkspaceFolders",
      this.dbtWorkspaceFolders,
    );
    await dbtProjectWorkspaceFolder.discoverProjects();
  }

  private unregisterWorkspaceFolder(workspaceFolder: WorkspaceFolder): void {
    // Match the removed folder itself: a prefix match would pick an outer
    // folder that contains it.
    const folderToDelete = this.dbtWorkspaceFolders.find(
      (folder) =>
        folder.workspaceFolder.uri.fsPath === workspaceFolder.uri.fsPath,
    );
    if (folderToDelete === undefined) {
      return;
    }
    this.dbtWorkspaceFolders.splice(
      this.dbtWorkspaceFolders.indexOf(folderToDelete),
      1,
    );
    folderToDelete.dispose();
  }

  async checkIfAltimateDatapilotInstalled(): Promise<{
    isInstalled: boolean;
    installedVersion: string;
    requiredVersion?: string;
  }> {
    const installedVersion =
      await this.altimateDatapilot.checkIfAltimateDatapilotInstalled();
    if (!valid(installedVersion)) {
      return { isInstalled: false, installedVersion };
    }
    const { altimate_datapilot_version: requiredVersion } =
      await this.altimate.getDatapilotVersion(this.extensionVersion);
    // Accept newer installs: pinning to the exact version downgrades users and can
    // leave stale compiled deps (e.g. sqlglotc) behind that break datapilot imports
    return {
      isInstalled: gte(installedVersion, requiredVersion),
      installedVersion,
      requiredVersion,
    };
  }

  async installAltimateDatapilot() {
    const { altimate_datapilot_version } =
      await this.altimate.getDatapilotVersion(this.extensionVersion);
    await this.altimateDatapilot.installAltimateDatapilot(
      altimate_datapilot_version,
    );
  }

  executeAltimateDatapilotHealthcheck(args: DataPilotHealtCheckParams) {
    const project = this.getProjects().find(
      (p) => p.projectRoot.fsPath.toString() === args.projectRoot,
    );
    if (!project) {
      throw new Error(`Unable to find project ${args.projectRoot}`);
    }
    return project.performDatapilotHealthcheck(args);
  }
}
