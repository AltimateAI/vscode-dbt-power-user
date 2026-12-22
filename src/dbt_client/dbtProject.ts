import { accessSync, constants, existsSync, statSync, writeFileSync } from "fs";

import {
  Catalog,
  CATALOG_FILE,
  ColumnMetaData,
  DataPilotHealtCheckParams,
  DBColumn,
  DBT_PROJECT_FILE,
  DBTCommand,
  DBTCommandExecution,
  DBTCommandExecutionInfrastructure,
  DBTCommandFactory,
  DBTDiagnosticData,
  DBTFusionCommandProjectIntegration,
  DBTNode,
  DBTProjectIntegration,
  DBTProjectIntegrationAdapter,
  DBTProjectIntegrationAdapterEvents,
  DBTTerminal,
  DeferConfig,
  EnvironmentVariables,
  extractOutputColumns,
  getExternalProjectNamesFromDbtLoomConfig,
  HealthcheckArgs,
  isInlinePreviewError,
  isResourceHasDbColumns,
  isResourceNode,
  MANIFEST_FILE,
  ManifestPathType,
  NoCredentialsError,
  NodeMetaData,
  ParsedManifest,
  ProjectHealthcheck,
  PythonException,
  QueryExecution,
  QueryExecutionResult,
  RESOURCE_TYPE_MODEL,
  RESOURCE_TYPE_SOURCE,
  RunModelParams,
  RunResultsEventData,
  SourceNode,
  Table,
  validateSQL,
} from "@altimateai/dbt-integration";
import { inject } from "inversify";
import * as path from "path";
import { isDeepStrictEqual } from "util";
import {
  commands,
  Diagnostic,
  DiagnosticCollection,
  DiagnosticSeverity,
  Disposable,
  env,
  Event,
  EventEmitter,
  languages,
  ProgressLocation,
  Range,
  RelativePattern,
  TerminalShellExecutionEndEvent,
  Uri,
  ViewColumn,
  Webview,
  window,
  workspace,
} from "vscode";
import { awaitingPythonExtension } from ".";
import { AltimateRequest, ModelNode } from "../altimate";
import { AltimateAuthService } from "../services/altimateAuthService";
import { RunHistoryService } from "../services/runHistoryService";
import { SharedStateService } from "../services/sharedStateService";
import { TelemetryService } from "../telemetry";
import { dbtEnvironmentProperties } from "../telemetry/dbtEnvironment";
import { TelemetryEvents } from "../telemetry/events";
import {
  fusionParseResult,
  shouldReportFusionParse,
} from "../telemetry/fusionParse";
import {
  extendErrorWithSupportLinks,
  getColumnNameByCase,
  getProjectRelativePath,
  isPathInside,
  pathsIgnoreCase,
  resolveSettingsVariables,
} from "../utils";
import { ValidationProvider } from "../validation_provider";
import { classifyLineageError } from "../webview_provider/lineageTelemetry";
import { DBTProjectLog } from "./dbtProjectLog";
import {
  ManifestCacheChangedEvent,
  ManifestCacheProjectAddedEvent,
  RebuildManifestStatusChange,
  StaleManifest,
} from "./event/manifestCacheChangedEvent";
import { ProjectConfigChangedEvent } from "./event/projectConfigChangedEvent";
import { RunResultsEvent } from "./event/runResultsEvent";
import { getDbtIntegrationMode } from "./integrationMode";
import { isPackageInstall } from "./packageInstallCommand";
import { isInFolder, PythonEnvironment } from "./pythonEnvironment";
import { VSCodeDBTTerminal } from "./vscodeTerminal";

/** Telemetry attribute: a dbt-loom config is present, in dbt Fusion mode. */
const DBT_LOOM_CONFIGURED = "dbtLoomConfigured";

/**
 * What asked for a project check after a change outside the project: the
 * environment variables, a package install in a terminal, the extension's own
 * dbt install, the dbt installation check, or an interpreter detected from the
 * terminal.
 */
export type RecheckTrigger =
  | "envChange"
  | "terminalInstall"
  | "dbtInstall"
  | "dbtInstallationCheck"
  | "detectedInterpreter";

/**
 * How long a check after a change outside the project waits for more
 * requests to join it, counted from the first request.
 */
export const RECHECK_WINDOW_MS = 2000;

interface FileNameTemplateMap {
  [key: string]: string;
}

/**
 * How a preview should reach dbt.
 *
 * `as-model` runs the saved node so its identity resolves; `inline` sends the
 * editor contents as an anonymous query; `inline-then-offer` does the same but
 * raises the saved-node alternative if the run fails for lack of identity.
 */
export type PreviewMode = "inline" | "as-model" | "inline-then-offer";

// A failed dbt deps, as @altimateai/dbt-integration keeps it: dbt's reason with
// the credentials in URLs masked, and whether it was the automatic run.
export interface DepsFailure {
  reason: string;
  exitCode?: number | null;
  endedAt: number;
  automatic: boolean;
}

/**
 * A run of the saved node behind a previewed file: which node to select, the
 * SQL that node was built from, and the file it came from so the prompt can
 * save it.
 */
interface NodeRunRequest {
  modelName: string;
  limit: number;
  nodeSelector: string;
  modelSql: string;
  uri?: Uri;
  /** See `executeSQLWithLimitOnQueryPanel`'s `tab`. */
  tab?: Webview;
}

interface JsonObj {
  [key: string]: string | number | undefined;
}

/**
 * `NodeMetaData.path` is the project root joined with the node's relative
 * path, which makes it comparable to a document path once both are normalized
 * — case included, on the platforms where case does not distinguish files.
 */
const isSameFile = (left: string, right: string) => {
  const a = path.normalize(left);
  const b = path.normalize(right);
  return pathsIgnoreCase() ? a.toLowerCase() === b.toLowerCase() : a === b;
};

/**
 * When an error came: at `startup`, before the project loaded in this window, or
 * at a `recheck`, after it had loaded once.
 */
export type ProjectErrorPhase = "startup" | "recheck";

export class DBTProject implements Disposable {
  /** Time past the debounce for the source watcher to report a write the
   * extension made (see `parseUnlessWatcherReports`). */
  static readonly OWN_WRITE_GRACE_MS = 3000;
  private _manifestCacheEvent?: ManifestCacheProjectAddedEvent;
  /**
   * When the manifest currently in `_manifestCacheEvent` started being built.
   * A rebuild reads the project files as it starts, so a file written after
   * that moment is not described by it yet.
   */
  private manifestBuiltFromFilesAsOf?: number;
  /**
   * When each rebuild that has started and not yet ended started, oldest
   * first. Rebuilds overlap: the adapter announces a start before the parse
   * behind it waits for the project lock, so one field would hand a rebuild
   * the start time of a later one and call its manifest newer than it is.
   */
  private readonly manifestRebuildStartTimes: number[] = [];
  // The rebuild diagnostics already accounted for. A dbt Fusion parse that ran to
  // its end replaces the array; one that was aborted leaves it.
  private fusionDiagnosticsSeen?: DBTDiagnosticData[];
  readonly projectRoot: Uri;
  private dbtProjectIntegration: DBTProjectIntegrationAdapter;
  // The mode this project was created in. Read once: the window's mode can be
  // switched at runtime without the setting changing, and the integration this
  // project holds is the one created for that mode.
  private readonly dbtIntegrationMode: string;
  // Whether the project loaded in this window: a manifest was parsed, not read
  // from disk, with no error standing. Until then, an error is a startup error.
  private loaded = false;
  // While the project check stands failed: since when, and the error it failed on.
  private failedCheck?: {
    since: number;
    errorPhase: ProjectErrorPhase;
    errorKind: string;
    diagnosticCategory: string;
  };
  // The check recheckAfter scheduled and has not run yet: what first asked
  // for it and how many requests it covers.
  /** A file the extension wrote, waiting for the source watcher to report a
   * change (see `parseUnlessWatcherReports`). */
  private ownWrite?: {
    heard: boolean;
    subscription: Disposable;
    timer: NodeJS.Timeout;
  };
  private pendingRecheck?: {
    trigger: RecheckTrigger;
    requests: number;
    timer: ReturnType<typeof setTimeout>;
  };
  // The environment variables dbt's process last restarted with.
  private checkedEnvironment?: EnvironmentVariables;
  // What asked for the check that is running, while `recheck` runs one.
  private runningRecheck?: RecheckTrigger;
  // The failures `projectCheckFailed` was sent for: each is sent once.
  private readonly reportedCheckFailures = new Set<string>();

  private _onProjectConfigChanged =
    new EventEmitter<ProjectConfigChangedEvent>();
  public onProjectConfigChanged = this._onProjectConfigChanged.event;
  private _onRunResults = new EventEmitter<RunResultsEvent>();
  public onRunResults = this._onRunResults.event;
  private _onSourceFileChanged = new EventEmitter<void>();
  public onSourceFileChanged = this._onSourceFileChanged.event;
  private dbtProjectLog?: DBTProjectLog;
  public readonly projectHealth = languages.createDiagnosticCollection("dbt");
  public readonly pythonBridgeDiagnostics =
    languages.createDiagnosticCollection("dbt-python-bridge");
  public readonly rebuildManifestDiagnostics =
    languages.createDiagnosticCollection("dbt-rebuild-manifest");
  public readonly projectConfigDiagnostics =
    languages.createDiagnosticCollection("dbt-project-config");
  private disposables: Disposable[] = [
    this._onProjectConfigChanged,
    this._onSourceFileChanged,
    this.projectHealth,
    this.pythonBridgeDiagnostics,
    this.rebuildManifestDiagnostics,
    this.projectConfigDiagnostics,
  ];
  private _onRebuildManifestStatusChange =
    new EventEmitter<RebuildManifestStatusChange>();
  readonly onRebuildManifestStatusChange =
    this._onRebuildManifestStatusChange.event;

  private dbSchemaCache: Record<string, ModelNode> = {};
  private queues: Map<string, DBTCommandExecution[]> = new Map<
    string,
    DBTCommandExecution[]
  >();
  private queueStates: Map<string, boolean> = new Map<string, boolean>();
  /** The queued commands running now: closing "Tasks - dbt" aborts them. */
  private runningCommands = new Set<AbortController>();

  constructor(
    @inject(PythonEnvironment)
    private PythonEnvironment: PythonEnvironment,
    @inject("Factory<DBTProjectLog>")
    private dbtProjectLogFactory: (
      onProjectConfigChanged: Event<ProjectConfigChangedEvent>,
    ) => DBTProjectLog,
    private dbtCommandFactory: DBTCommandFactory,
    private terminal: DBTTerminal,
    private eventEmitterService: SharedStateService,
    private telemetry: TelemetryService,
    private executionInfrastructure: DBTCommandExecutionInfrastructure,
    private dbtIntegrationAdapterFactory: (
      projectRoot: string,
      deferConfig: DeferConfig | undefined,
    ) => DBTProjectIntegrationAdapter,
    private altimate: AltimateRequest,
    private validationProvider: ValidationProvider,
    private altimateAuthService: AltimateAuthService,
    private runHistoryService: RunHistoryService,
    path: Uri,
    _projectConfig: any,
    private _onManifestChanged: EventEmitter<ManifestCacheChangedEvent>,
  ) {
    this.projectRoot = path;
    try {
      this.validationProvider.validateCredentialsSilently();
    } catch (error) {
      this.terminal.error(
        "validateCredentialsSilently",
        "Credential validation failed",
        error,
        false,
      );
    }

    this.dbtProjectLog = this.dbtProjectLogFactory(this.onProjectConfigChanged);

    // Kill Terminal on "Tasks - dbt" stops the dbt commands it shows.
    if (this.terminal instanceof VSCodeDBTTerminal) {
      this.disposables.push(
        this.terminal.onDidClose(() => this.stopQueuedCommands()),
      );
    }

    // Check if dbt loom is installed for telemetry (only for core integration)
    const dbtIntegrationMode = getDbtIntegrationMode();
    this.dbtIntegrationMode = dbtIntegrationMode;

    if (dbtIntegrationMode === "core") {
      this.dbtLoomInstalled()
        .then((isInstalled) => {
          this.telemetry.setTelemetryCustomAttribute(
            "dbtLoomInstalled",
            `${isInstalled}`,
          );
        })
        .catch((error) => {
          // The probe answers "not installed" on any failure it can see;
          // anything that still escapes must not become an unhandled
          // rejection out of the constructor.
          this.terminal.debug(
            "dbtProject:isDbtLoomInstalled",
            "dbt-loom probe failed; recording it as not installed",
            error,
          );
          this.telemetry.setTelemetryCustomAttribute(
            "dbtLoomInstalled",
            "false",
          );
        });
    }

    // dbt Fusion doesn't load dbt-loom: a dbt-loom config here means its
    // cross-project refs fail in this mode.
    if (dbtIntegrationMode === "fusion") {
      this.recordDbtLoomConfigured();
    }

    // Create the integration adapter which will handle the integration selection internally
    this.dbtProjectIntegration = this.dbtIntegrationAdapterFactory(
      this.projectRoot.fsPath,
      this.retrieveDeferConfigFromSettings(),
    );

    // Set up Node.js watcher events to emit VSCode events directly
    this.dbtProjectIntegration.on(
      DBTProjectIntegrationAdapterEvents.SOURCE_FILE_CHANGED,
      () => {
        this.terminal.debug(
          "DBTProject",
          "Received sourceFileChanged event from Node.js file watchers",
        );
        this._onSourceFileChanged.fire();
      },
    );

    this.dbtProjectIntegration.on(
      DBTProjectIntegrationAdapterEvents.PROJECT_CONFIG_CHANGED,
      () => {
        this.terminal.debug(
          "DBTProject",
          "Received projectConfigChanged event from Node.js project config watcher",
        );
        const event = new ProjectConfigChangedEvent(this);
        this.stampCloudVariantOnTelemetry();
        this.stampDbtEnvironmentOnTelemetry();
        // A check that failed without a diagnostic is seen here.
        this.followProjectCheck();
        this._onProjectConfigChanged.fire(event);
      },
    );

    this.dbtProjectIntegration.on(
      DBTProjectIntegrationAdapterEvents.REBUILD_MANIFEST_STATUS_CHANGE,
      (status: { inProgress: boolean }) => {
        this.terminal.debug(
          "DBTProject",
          `Received rebuildManifestStatusChange event: inProgress=${status.inProgress}`,
        );
        const oldestRunning = this.manifestRebuildStartTimes[0];
        this.noteRebuildStatus(status.inProgress);
        if (!status.inProgress) {
          // A failed parse sends no manifest, and still says which parser ran.
          this.stampDbtEnvironmentOnTelemetry();
        }
        this.followFusionParse(status.inProgress, oldestRunning);
        const event: RebuildManifestStatusChange = {
          project: this,
          inProgress: status.inProgress,
        };
        this._onRebuildManifestStatusChange.fire(event);
      },
    );

    // Handle manifestCreated events from dbtIntegrationAdapter
    this.dbtProjectIntegration.on(
      DBTProjectIntegrationAdapterEvents.MANIFEST_PARSED,
      (parsedManifest: ParsedManifest) => {
        this.terminal.debug(
          "DBTProject",
          "Received manifestParsed event from dbtIntegrationAdapter",
        );
        const manifestCacheEvent: ManifestCacheProjectAddedEvent = {
          project: this,
          nodeMetaMap: parsedManifest.nodeMetaMap,
          macroMetaMap: parsedManifest.macroMetaMap,
          metricMetaMap: parsedManifest.metricMetaMap,
          sourceMetaMap: parsedManifest.sourceMetaMap,
          graphMetaMap: parsedManifest.graphMetaMap,
          testMetaMap: parsedManifest.testMetaMap,
          unitTestMetaMap: parsedManifest.unitTestMetaMap,
          docMetaMap: parsedManifest.docMetaMap,
          exposureMetaMap: parsedManifest.exposureMetaMap,
          functionMetaMap: parsedManifest.functionMetaMap,
          semanticModelMetaMap: parsedManifest.semanticModelMetaMap,
          modelDepthMap: parsedManifest.modelDepthMap,
          // `stale` is set by @altimateai/dbt-integration releases that read the
          // manifest on disk after a failed project check; older ones omit it.
          staleManifest: (
            parsedManifest as ParsedManifest & { stale?: StaleManifest }
          ).stale,
          partialManifest: parsedManifest.partial,
        };
        this._manifestCacheEvent = manifestCacheEvent;
        this.stampManifestFreshness();
        this.stampDbtEnvironmentOnTelemetry();
        this.noteLoaded(manifestCacheEvent.staleManifest);
        this._onManifestChanged.fire({ added: [manifestCacheEvent] });
      },
    );

    // Handle runResultsCreated events from dbtIntegrationAdapter
    this.dbtProjectIntegration.on(
      DBTProjectIntegrationAdapterEvents.RUN_RESULTS_PARSED,
      (eventData: RunResultsEventData) => {
        this.terminal.debug(
          "DBTProject",
          "Received runResultsParsed event from dbtIntegrationAdapter",
        );

        this.runHistoryService.addEntry(eventData);

        const uniqueIds = eventData.results.map((r) => r.uniqueId);
        const runResultsEvent = new RunResultsEvent(this, uniqueIds);
        this._onRunResults.fire(runResultsEvent);
      },
    );

    // Handle diagnosticsChanged events from dbtIntegrationAdapter
    this.dbtProjectIntegration.on(
      DBTProjectIntegrationAdapterEvents.DIAGNOSTICS_CHANGED,
      () => {
        this.terminal.debug(
          "DBTProject",
          "Received diagnosticsChanged event from dbtIntegrationAdapter",
        );
        this.updateDiagnosticsInProblemsPanel();
        this.followProjectCheck();
      },
    );

    this.disposables.push(
      this.dbtProjectIntegration,
      this._onManifestChanged.event((event) => {
        const addedEvent = event.added?.find(
          (e) => e.project.projectRoot === this.projectRoot,
        );
        if (addedEvent) {
          this._manifestCacheEvent = addedEvent;
        }
      }),
      this.onRunResults((event) => {
        this.invalidateCacheUsingUniqueIds(event.uniqueIds || []);
      }),
    );

    // Initialize Python environment and set up change listener
    this.initializePythonEnvironmentListener();
    // A package installed or removed from a terminal (shell integration):
    // dbt's process sees it only once it starts again. Not every editor has
    // the event.
    if (typeof window.onDidEndTerminalShellExecution === "function") {
      this.disposables.push(
        window.onDidEndTerminalShellExecution((event) =>
          this.shellCommandEnded(event),
        ),
      );
    }

    this.terminal.debug(
      "DbtProject",
      `Created ${dbtIntegrationMode} dbt project ${this.getProjectName()} at ${
        this.projectRoot
      }`,
    );
  }

  private initializePythonEnvironmentListener(): void {
    this.PythonEnvironment.initialize()
      .then(() => {
        this.disposables.push(
          this.PythonEnvironment.onPythonEnvironmentChanged((folder) => {
            // Another folder's interpreter changed; this project's did not.
            if (folder && !isInFolder(this.projectRoot.fsPath, folder.fsPath)) {
              return;
            }
            this.onPythonEnvironmentChanged();
          }),
          this.PythonEnvironment.onEnvironmentVariablesChanged((folder) =>
            this.recheckAfter("envChange", folder),
          ),
        );
      })
      .catch((err) => {
        this.terminal.error(
          "dbtProject:initializePythonEnvironmentListener",
          "Failed to initialize Python environment listener",
          err,
        );
      });
  }

  /**
   * The dbt-loom probe's answer for each interpreter path. It depends only on
   * the interpreter (the one selected for the project's workspace folder), so
   * projects that share one share a single probe.
   */
  private static dbtLoomProbes = new Map<string, Promise<boolean>>();

  // Async: reading the interpreter before it is resolved throws, and that
  // must reach the caller's catch as a rejection.
  private async dbtLoomInstalled(): Promise<boolean> {
    const interpreter = this.getPythonPath() ?? "";
    let probe = DBTProject.dbtLoomProbes.get(interpreter);
    if (probe === undefined) {
      probe = this.isDbtLoomInstalled();
      DBTProject.dbtLoomProbes.set(interpreter, probe);
    }
    return probe;
  }

  // A terminal command ended: one that installed or removed packages, and
  // didn't fail, checks the project again. Never throws.
  private shellCommandEnded(event: TerminalShellExecutionEndEvent): void {
    try {
      const failed = event.exitCode !== undefined && event.exitCode !== 0;
      if (!failed && isPackageInstall(event.execution.commandLine.value)) {
        this.recheckAfter("terminalInstall");
      }
    } catch (error) {
      this.terminal.debug(
        "dbtProject:shellCommandEnded",
        "Could not read the terminal command",
        error,
      );
    }
  }

  /**
   * Checks the project again, restarting dbt's process, after a change it reads
   * only as it starts (the environment variables, the installed packages) and
   * no watcher sees. Only while the project shows an error; a change for
   * another workspace folder is skipped. One change can arrive as a burst of
   * notifications, so requests within RECHECK_WINDOW_MS of the first one give
   * a single check at the end of that window. A change of the environment
   * variables that leaves them as the last restart had them is skipped: the
   * notification also comes for a file written again with the same values.
   * Never throws.
   */
  private recheckAfter(trigger: RecheckTrigger, folder?: Uri): void {
    try {
      if (!this.needsRecheck()) {
        return;
      }
      if (
        folder !== undefined &&
        workspace.getWorkspaceFolder(this.projectRoot)?.uri.fsPath !==
          folder.fsPath
      ) {
        return;
      }
      if (trigger === "envChange" && !this.environmentChanged()) {
        return;
      }
      if (this.pendingRecheck) {
        this.pendingRecheck.requests += 1;
        return;
      }
      this.pendingRecheck = {
        trigger,
        requests: 1,
        timer: setTimeout(() => this.recheckNow(), RECHECK_WINDOW_MS),
      };
    } catch (error) {
      this.terminal.debug(
        "dbtProject:recheckAfter",
        "Could not check the project again",
        error,
      );
    }
  }

  /** Runs the check that recheckAfter scheduled, if the project still shows an error. Never throws. */
  private recheckNow(): void {
    const pending = this.pendingRecheck;
    this.pendingRecheck = undefined;
    try {
      if (!pending || !this.needsRecheck()) {
        return;
      }
      this.telemetry.sendTelemetryEvent(
        "projectRecheckRequested",
        { trigger: pending.trigger },
        { requests: pending.requests },
      );
      this.recheck(pending.trigger, () => this.reparseProject()).catch(
        (error) =>
          this.terminal.debug(
            "dbtProject:recheckAfter",
            "The check after a change outside the project failed",
            error,
          ),
      );
    } catch (error) {
      this.terminal.debug(
        "dbtProject:recheckAfter",
        "Could not check the project again",
        error,
      );
    }
  }

  private needsRecheck(): boolean {
    return this.isProjectCheckFailed() || !!this.getBlockingDiagnostic();
  }

  /**
   * Whether the environment variables differ from those dbt's process last
   * restarted with; true before the first one, and when they can't be read.
   */
  private environmentChanged(): boolean {
    return (
      this.checkedEnvironment === undefined ||
      !isDeepStrictEqual(this.checkedEnvironment, this.currentEnvironment())
    );
  }

  private currentEnvironment(): EnvironmentVariables | undefined {
    try {
      return this.PythonEnvironment.getEnvironmentVariables(
        workspace.getWorkspaceFolder(this.projectRoot),
      );
    } catch {
      return undefined;
    }
  }

  /** Runs a project check that starts a new dbt process, for `trigger`. */
  private async recheck(
    trigger: RecheckTrigger,
    check: () => Promise<void>,
  ): Promise<void> {
    this.checkedEnvironment = this.currentEnvironment();
    this.runningRecheck = trigger;
    try {
      await check();
    } finally {
      this.runningRecheck = undefined;
    }
    this.reportFailedRecheck(trigger);
  }

  /**
   * Reports a project that still shows an error after the check `trigger` asked
   * for, once per trigger and kind of error: a check that keeps failing the same
   * way doesn't keep sending. Never throws.
   */
  private reportFailedRecheck(trigger: RecheckTrigger): void {
    try {
      if (!this.needsRecheck()) {
        return;
      }
      const properties = { trigger, ...this.describeCheckError() };
      const failure = JSON.stringify(properties);
      if (!this.reportedCheckFailures.has(failure)) {
        this.reportedCheckFailures.add(failure);
        this.telemetry.sendTelemetryEvent("projectCheckFailed", properties);
      }
    } catch (error) {
      this.terminal.debug(
        "dbtProject:reportFailedRecheck",
        "Could not report the failed project check",
        error,
      );
    }
  }

  /**
   * Stamps `dbtLoomConfigured` on the window's telemetry in dbt Fusion mode:
   * "true" once any of its projects has a dbt-loom config that names an
   * upstream project (as dbt-integration reads it, which never throws),
   * "false" while none has. `dbtLoomInstalled` is its dbt Core mode
   * counterpart: whether dbt-loom imports in the interpreter.
   */
  private recordDbtLoomConfigured(): void {
    const configured = (
      getExternalProjectNamesFromDbtLoomConfig(this.projectRoot.fsPath) ?? []
    ).some((name) => typeof name === "string" && name.length > 0);
    if (
      configured ||
      this.telemetry.getTelemetryCustomAttribute(DBT_LOOM_CONFIGURED) !== "true"
    ) {
      this.telemetry.setTelemetryCustomAttribute(
        DBT_LOOM_CONFIGURED,
        `${configured}`,
      );
    }
  }

  private async isDbtLoomInstalled(): Promise<boolean> {
    // Creating the bridge spawns the user's interpreter, and that spawn can
    // fail outside `ex` (EBADARCH on a wrong-architecture binary, EPERM,
    // ENOEXEC, a missing interpreter): keep it inside the probe's own try so
    // every failure reads as "not installed".
    let dbtLoomThread:
      | ReturnType<DBTCommandExecutionInfrastructure["createPythonBridge"]>
      | undefined;
    try {
      dbtLoomThread = this.executionInfrastructure.createPythonBridge(
        this.projectRoot.fsPath,
      );
      await dbtLoomThread.ex`from dbt_loom import *`;
      return true;
    } catch (error) {
      return false;
    } finally {
      if (dbtLoomThread !== undefined) {
        try {
          await this.executionInfrastructure.closePythonBridge(dbtLoomThread);
        } catch (error) {
          // A bridge whose process never started rejects its close with the
          // spawn error; the probe's answer is already decided.
          this.terminal.debug(
            "dbtProject:isDbtLoomInstalled",
            "Failed to close the dbt-loom probe bridge",
            error,
          );
        }
      }
    }
  }

  private stampCloudVariantOnTelemetry(): void {
    const info = this.dbtProjectIntegration.getCloudVariantInfo();
    this.telemetry.setTelemetryCustomAttribute(
      "dbtCloudVariant",
      info?.variant ?? "",
    );
    this.telemetry.setTelemetryCustomAttribute(
      "dbtCloudRawVersion",
      info?.rawDbtVersion ?? "",
    );
  }

  /**
   * Stamps the detected dbt version, its `major.minor`, the adapter, the
   * parser and, in fusion mode, the Fusion version on every later event. Runs
   * when the project config is read and after each parse, when the
   * integration has read the version. Never throws: a value it cannot read is
   * `unknown`.
   */
  private stampDbtEnvironmentOnTelemetry(): void {
    try {
      const mode = getDbtIntegrationMode();
      const properties = dbtEnvironmentProperties(
        mode,
        () => this.getDBTVersion(),
        () => this.dbtProjectIntegration.getAdapterType(),
        // `getParserStatus` is new after @altimateai/dbt-integration 0.3.22.
        () =>
          (
            this.dbtProjectIntegration as { getParserStatus?: () => unknown }
          ).getParserStatus?.(),
      );
      for (const [key, value] of Object.entries(properties)) {
        if (value === undefined) {
          this.telemetry.deleteTelemetryCustomAttribute(key);
        } else {
          this.telemetry.setTelemetryCustomAttribute(key, value);
        }
      }
    } catch (error) {
      this.terminal.debug(
        "dbtProject:stampDbtEnvironmentOnTelemetry",
        "Could not stamp the dbt setup on telemetry",
        error,
      );
    }
  }

  private invalidateCacheUsingUniqueIds(uniqueIds: string[]) {
    for (const uniqueId of uniqueIds) {
      if (uniqueId in this.dbSchemaCache) {
        delete this.dbSchemaCache[uniqueId];
      }
    }
  }

  getProjectName() {
    return this.dbtProjectIntegration.getProjectName();
  }

  getProjectRoot() {
    return this.projectRoot.fsPath;
  }

  getSelectedTarget() {
    return this.dbtProjectIntegration.getSelectedTarget();
  }

  getTargetNames() {
    return this.dbtProjectIntegration.getTargetNames();
  }

  async setSelectedTarget(targetName: string) {
    await window.withProgress(
      {
        location: ProgressLocation.Notification,
        title: "Changing target...",
        cancellable: false,
      },
      () => this.dbtProjectIntegration.setSelectedTarget(targetName),
    );
  }

  getDBTProjectFilePath() {
    return path.join(this.projectRoot.fsPath, DBT_PROJECT_FILE);
  }

  getTargetPath() {
    return this.dbtProjectIntegration.getTargetPath();
  }

  getPackageInstallPath() {
    return this.dbtProjectIntegration.getPackageInstallPath();
  }

  getModelPaths() {
    return this.dbtProjectIntegration.getModelPaths();
  }

  getSeedPaths() {
    return this.dbtProjectIntegration.getSeedPaths();
  }

  getMacroPaths() {
    return this.dbtProjectIntegration.getMacroPaths();
  }

  getManifestPath() {
    const targetPath = this.getTargetPath();
    if (!targetPath) {
      return;
    }
    return path.join(targetPath, MANIFEST_FILE);
  }

  getCatalogPath() {
    const targetPath = this.getTargetPath();
    if (!targetPath) {
      return;
    }
    return path.join(targetPath, CATALOG_FILE);
  }

  getPythonBridgeStatus() {
    return this.dbtProjectIntegration.getPythonBridgeStatus();
  }

  // Whether dbt Fusion runs this project, read from the integration the
  // adapter created rather than from the setting, which a runtime mode switch
  // does not write.
  isFusionIntegration(): boolean {
    return (
      this.getCurrentProjectIntegration() instanceof
      DBTFusionCommandProjectIntegration
    );
  }

  // Whether the integration finished initializing its execution state (for
  // dbt-core: the Python-side `project` binding exists on the current
  // bridge). Non-core integrations report ready.
  isBridgeInitialized(): boolean {
    return this.dbtProjectIntegration.isInitialized();
  }

  /** The error diagnostics the latest manifest rebuild left. */
  rebuildManifestErrorCount(): number {
    return this.getCurrentProjectIntegration()
      .getDiagnostics()
      .rebuildManifestDiagnostics.filter(({ severity }) => severity === "error")
      .length;
  }

  /**
   * The first error that kept this project from loading: the Python bridge,
   * the project configuration check, or the latest manifest rebuild. An error
   * without a message still counts; Problems has its details.
   */
  private getLoadError(): string | undefined {
    const diagnostics = this.getCurrentProjectIntegration().getDiagnostics();
    const error = [
      ...diagnostics.pythonBridgeDiagnostics,
      ...diagnostics.projectConfigDiagnostics,
      ...diagnostics.rebuildManifestDiagnostics,
    ].find(({ severity }) => severity === "error");
    if (!error) {
      return undefined;
    }
    return error.message.trim() || "see Problems for the error";
  }

  /**
   * Says why a command can't run on a project that didn't load, with Show
   * problems and Re-parse. `cannot` leads the message: "Can't generate the model".
   */
  private showProjectLoadError(cannot: string, loadError: string): void {
    const showProblems = "Show problems";
    const reparse = "Re-parse";
    window
      .showErrorMessage(
        `${cannot}: the dbt project didn't load: ${loadError}`,
        showProblems,
        reparse,
      )
      .then((choice) => {
        if (choice === showProblems) {
          return commands.executeCommand("workbench.actions.view.problems");
        }
        if (choice === reparse) {
          return commands.executeCommand(
            "dbtPowerUser.reparseProject",
            this.projectRoot,
          );
        }
      });
  }

  getAllDiagnostic(): Diagnostic[] {
    const projectURI = Uri.file(
      path.join(this.projectRoot.fsPath, DBT_PROJECT_FILE),
    );
    const integrationDiagnostics =
      this.getCurrentProjectIntegration().getDiagnostics();

    // Convert diagnostic data to VSCode Diagnostics
    const convertedDiagnostics = [
      ...integrationDiagnostics.pythonBridgeDiagnostics.map(
        (data) =>
          new Diagnostic(
            new Range(
              data.range?.startLine || 0,
              data.range?.startColumn || 0,
              data.range?.endLine || 999,
              data.range?.endColumn || 999,
            ),
            data.message,
            this.mapSeverityToVSCode(data.severity),
          ),
      ),
      ...integrationDiagnostics.rebuildManifestDiagnostics.map(
        (data) =>
          new Diagnostic(
            new Range(
              data.range?.startLine || 0,
              data.range?.startColumn || 0,
              data.range?.endLine || 999,
              data.range?.endColumn || 999,
            ),
            data.message,
            this.mapSeverityToVSCode(data.severity),
          ),
      ),
      ...(integrationDiagnostics.projectConfigDiagnostics || []).map(
        (data) =>
          new Diagnostic(
            new Range(
              data.range?.startLine || 0,
              data.range?.startColumn || 0,
              data.range?.endLine || 999,
              data.range?.endColumn || 999,
            ),
            data.message,
            this.mapSeverityToVSCode(data.severity),
          ),
      ),
    ];

    return [
      ...convertedDiagnostics,
      ...(this.projectHealth.get(projectURI) || []),
    ];
  }

  private mapSeverityToVSCode(severity: string): DiagnosticSeverity {
    switch (severity) {
      case "error":
        return DiagnosticSeverity.Error;
      case "warning":
        return DiagnosticSeverity.Warning;
      case "info":
        return DiagnosticSeverity.Information;
      case "hint":
        return DiagnosticSeverity.Hint;
      default:
        return DiagnosticSeverity.Error;
    }
  }

  private convertDiagnosticDataToVSCode(data: DBTDiagnosticData): Diagnostic {
    const diagnostic = new Diagnostic(
      new Range(
        data.range?.startLine || 0,
        data.range?.startColumn || 0,
        data.range?.endLine ?? 999,
        data.range?.endColumn ?? 999,
      ),
      data.message,
      this.mapSeverityToVSCode(data.severity),
    );
    diagnostic.source = "Power User for dbt";
    diagnostic.code = {
      value: "Fix with Altimate Code",
      target: Uri.parse(
        `${env.uriScheme}://innoverio.vscode-dbt-power-user/troubleshoot?source=dbt&error=${encodeURIComponent(data.message)}`,
      ),
    };
    return diagnostic;
  }

  /**
   * The file a diagnostic names, resolved against the project root, or
   * dbt_project.yml when it names none or the file doesn't exist.
   */
  private diagnosticFileUri(data: DBTDiagnosticData, projectURI: Uri): Uri {
    if (!data.filePath) {
      return projectURI;
    }
    const filePath = path.resolve(this.projectRoot.fsPath, data.filePath);
    return existsSync(filePath) ? Uri.file(filePath) : projectURI;
  }

  updateDiagnosticsInProblemsPanel(): void {
    const projectURI = Uri.file(
      path.join(this.projectRoot.fsPath, DBT_PROJECT_FILE),
    );
    const integrationDiagnostics =
      this.getCurrentProjectIntegration().getDiagnostics();

    // Update each diagnostic collection separately
    this.pythonBridgeDiagnostics.set(
      projectURI,
      integrationDiagnostics.pythonBridgeDiagnostics.map((data) =>
        this.convertDiagnosticDataToVSCode(data),
      ),
    );

    // dbt Fusion reports the file and line of each parse error and warning.
    const rebuildDiagnosticsByFile = new Map<string, [Uri, Diagnostic[]]>();
    for (const data of integrationDiagnostics.rebuildManifestDiagnostics) {
      const uri = this.diagnosticFileUri(data, projectURI);
      const entry = rebuildDiagnosticsByFile.get(uri.fsPath) ?? [uri, []];
      entry[1].push(this.convertDiagnosticDataToVSCode(data));
      rebuildDiagnosticsByFile.set(uri.fsPath, entry);
    }
    this.rebuildManifestDiagnostics.clear();
    this.rebuildManifestDiagnostics.set([...rebuildDiagnosticsByFile.values()]);

    this.projectConfigDiagnostics.set(
      projectURI,
      integrationDiagnostics.projectConfigDiagnostics.map((data) =>
        this.convertDiagnosticDataToVSCode(data),
      ),
    );
  }

  async performDatapilotHealthcheck(args: DataPilotHealtCheckParams) {
    const manifestPath = this.getManifestPath();
    if (!manifestPath) {
      throw new Error(
        `Unable to find manifest path for project ${this.getProjectName()}`,
      );
    }
    const healthcheckArgs: HealthcheckArgs = { manifestPath };
    if (args.configType === "Manual") {
      healthcheckArgs.configPath = args.configPath;
    } else {
      if (args.configType === "Saas") {
        healthcheckArgs.config = args.config;
      }
      if (
        args.configType === "All" ||
        args.config_schema.some((i) => i.files_required.includes("Catalog"))
      ) {
        const docsGenerateCommand =
          this.dbtCommandFactory.createDocsGenerateCommand();
        docsGenerateCommand.focus = false;
        docsGenerateCommand.logToTerminal = false;
        docsGenerateCommand.showProgress = false;
        await this.unsafeGenerateDocsImmediately();
        healthcheckArgs.catalogPath = this.getCatalogPath();
        if (!healthcheckArgs.catalogPath) {
          throw new Error(
            `Unable to find catalog path for project ${this.getProjectName()}`,
          );
        }
      }
    }
    this.terminal.debug(
      "performDatapilotHealthcheck",
      "Performing healthcheck",
      healthcheckArgs,
    );
    // Create isolated Python bridge for healthcheck
    const healthCheckThread = this.executionInfrastructure.createPythonBridge(
      this.projectRoot.fsPath,
    );

    let projectHealthcheck: ProjectHealthcheck;
    try {
      await healthCheckThread.ex`from dbt_utils import *`;
      projectHealthcheck = await healthCheckThread.lock<ProjectHealthcheck>(
        (python) =>
          python!`to_dict(project_healthcheck(${healthcheckArgs.manifestPath}, ${healthcheckArgs.catalogPath}, ${healthcheckArgs.configPath}, ${healthcheckArgs.config}, ${this.altimate.getAIKey()}, ${this.altimate.getInstanceName()}, ${this.altimate.getAltimateUrl()}))`,
      );
    } finally {
      await this.executionInfrastructure.closePythonBridge(healthCheckThread);
    }
    // temp fix: ideally datapilot should return absolute path
    for (const key in projectHealthcheck.model_insights) {
      for (const item of projectHealthcheck.model_insights[key]) {
        item.path = path.join(this.projectRoot.fsPath, item.original_file_path);
      }
    }
    return projectHealthcheck;
  }

  /**
   * Initializes the project on a new dbt process, after dbt was installed or
   * its interpreter changed: a running process keeps the interpreter it was
   * started with, and can miss packages installed since.
   */
  async restart(trigger: RecheckTrigger): Promise<void> {
    await this.recheck(trigger, () => this.initialize(true));
  }

  async initialize(restartProcess = false): Promise<void> {
    // Create command queue for this project
    this.createQueue("all");

    await this.initializeIntegration(restartProcess);

    // ensure all watchers are cleaned up
    if (this.dbtProjectLog) {
      this.disposables.push(this.dbtProjectLog);
    }

    this.terminal.debug(
      "DbtProject",
      `Initialized dbt project ${this.getProjectName()} at ${this.projectRoot}`,
    );
  }

  private async initializeIntegration(restartProcess: boolean): Promise<void> {
    const dbtIntegrationMode = getDbtIntegrationMode();
    // A project can be registered while the Python extension is still
    // activating; the check below reads the interpreter, which is not known
    // until then. `initialize` is idempotent.
    await this.PythonEnvironment.initialize();
    // The installation check is prompting for the Python extension; starting
    // the integration now only fails on the missing interpreter.
    if (awaitingPythonExtension(dbtIntegrationMode, this.PythonEnvironment)) {
      this.terminal.debug(
        "DbtProject",
        `Not initializing the ${dbtIntegrationMode} integration of the dbt project at ${this.projectRoot} until the Python extension is installed`,
      );
      return;
    }
    try {
      if (restartProcess) {
        // Right before `initialize`, which then initializes the new process.
        // Only the integrations that keep one running have this.
        this.getCurrentProjectIntegration().restartPythonBridge?.();
      }
      await this.dbtProjectIntegration.initialize();
    } catch (error) {
      // dbt-integration's `PythonInterpreterNotFound`: the interpreter doesn't exist.
      const interpreterPath = (
        error as { interpreterPath?: unknown } | undefined
      )?.interpreterPath;
      if (typeof interpreterPath === "string") {
        void this.PythonEnvironment.showInterpreterNotFound(interpreterPath);
      } else {
        window.showErrorMessage(
          extendErrorWithSupportLinks(
            "An unexpected error occured while initializing the dbt project at " +
              this.projectRoot +
              ": " +
              error +
              ".",
          ),
        );
      }
    }
  }

  async rebuildManifest(): Promise<void> {
    this.dbtProjectIntegration.rebuildManifest();
  }

  /** Whether a manifest has been parsed for the project. */
  hasParsedManifest(): boolean {
    return this._manifestCacheEvent !== undefined;
  }

  /** How long the source watcher waits after a change before it reports it. */
  getDebounceForRebuildManifest(): number {
    return this.dbtProjectIntegration.getDebounceForRebuildManifest();
  }

  /**
   * The extension wrote one of the project's files: rebuild the manifest,
   * unless the source watcher reports a change within its debounce plus
   * `OWN_WRITE_GRACE_MS`, which means it rebuilds on its own. Without file
   * change events (a folder mounted into a container from the Windows drive)
   * this is what makes the write show; with them the project parses once.
   * Another write while one waits restarts the wait.
   */
  parseUnlessWatcherReports(): void {
    if (this.ownWrite === undefined) {
      const ownWrite = {
        heard: false,
        subscription: this.onSourceFileChanged(() => {
          ownWrite.heard = true;
        }),
        timer: undefined as unknown as NodeJS.Timeout,
      };
      this.ownWrite = ownWrite;
    }
    const ownWrite = this.ownWrite;
    clearTimeout(ownWrite.timer);
    ownWrite.heard = false;
    ownWrite.timer = setTimeout(() => {
      this.ownWrite = undefined;
      ownWrite.subscription.dispose();
      if (ownWrite.heard) {
        return;
      }
      this.terminal.debug(
        "DBTProject",
        `No file change reported for the write in ${this.projectRoot.fsPath}; rebuilding the manifest`,
      );
      void this.rebuildManifest();
    }, this.getDebounceForRebuildManifest() + DBTProject.OWN_WRITE_GRACE_MS);
  }

  /** Re-parse now: restart dbt's Python process so it sees the current
   * environment, then initialize, refresh the config and rebuild the manifest.
   * Settles when done; failures land in diagnostics. */
  async reparseProject(): Promise<void> {
    this.checkedEnvironment = this.currentEnvironment();
    await this.dbtProjectIntegration.reparseProject();
  }

  private async onPythonEnvironmentChanged() {
    this.terminal.debug(
      "DbtProject",
      `Python environment for dbt project ${this.getProjectName()} at ${
        this.projectRoot
      } has changed`,
    );
    await this.initialize();
  }

  async refreshProjectConfig(): Promise<void> {
    this.dbtProjectIntegration.refreshProjectConfig();
  }

  async parseManifest(): Promise<ParsedManifest | undefined> {
    return await this.dbtProjectIntegration.parseManifest();
  }

  getAdapterType() {
    return this.dbtProjectIntegration.getAdapterType() || "unknown";
  }

  findPackageName(uri: Uri): string | undefined {
    const documentPath = uri.path;
    const pathSegments = documentPath
      .replace(new RegExp(this.projectRoot + "/", "g"), "")
      .split("/");
    const packagesInstallPath = this.getPackageInstallPath();
    if (packagesInstallPath && uri.fsPath.startsWith(packagesInstallPath)) {
      return pathSegments[1];
    }
    return undefined;
  }

  contains(uri: Uri) {
    return isPathInside(uri.fsPath, this.projectRoot.fsPath);
  }

  async runModel(runModelParams: RunModelParams) {
    if (!this.validateIntegrationPrerequisites()) {
      return undefined;
    }

    const runModelCommand =
      this.dbtCommandFactory.createRunModelCommand(runModelParams);

    try {
      const command =
        await this.getCurrentProjectIntegration().runModel(runModelCommand);
      this.telemetry.sendTelemetryEvent("runModel");
      if (command) {
        this.addCommandToQueue("all", command);
      }
    } catch (error) {
      this.handleNoCredentialsError(error);
    }
  }

  async unsafeRunModelImmediately(runModelParams: RunModelParams) {
    this.telemetry.sendTelemetryEvent("runModel");
    return this.dbtProjectIntegration.unsafeRunModelImmediately(runModelParams);
  }

  async buildModel(runModelParams: RunModelParams) {
    if (!this.validateIntegrationPrerequisites()) {
      return undefined;
    }

    const buildModelCommand =
      this.dbtCommandFactory.createBuildModelCommand(runModelParams);

    try {
      const command =
        await this.getCurrentProjectIntegration().buildModel(buildModelCommand);
      this.telemetry.sendTelemetryEvent("buildModel");
      if (command) {
        this.addCommandToQueue("all", command);
      }
    } catch (error) {
      this.handleNoCredentialsError(error);
    }
  }

  async unsafeBuildModelImmediately(runModelParams: RunModelParams) {
    this.telemetry.sendTelemetryEvent("buildModel");
    return this.dbtProjectIntegration.unsafeBuildModelImmediately(
      runModelParams,
    );
  }

  async buildProject() {
    if (!this.validateIntegrationPrerequisites()) {
      return;
    }

    const buildProjectCommand =
      this.dbtCommandFactory.createBuildProjectCommand();

    try {
      const command =
        await this.getCurrentProjectIntegration().buildProject(
          buildProjectCommand,
        );
      this.telemetry.sendTelemetryEvent("buildProject");
      if (command) {
        this.addCommandToQueue("all", command);
      }
    } catch (error) {
      this.handleNoCredentialsError(error);
    }
  }

  async unsafeBuildProjectImmediately() {
    this.telemetry.sendTelemetryEvent("buildProject");
    return this.dbtProjectIntegration.unsafeBuildProjectImmediately();
  }

  async runTest(testName: string) {
    if (!this.validateIntegrationPrerequisites()) {
      return undefined;
    }

    const testModelCommand =
      this.dbtCommandFactory.createTestModelCommand(testName);

    try {
      const command =
        await this.getCurrentProjectIntegration().runTest(testModelCommand);
      this.telemetry.sendTelemetryEvent("runTest");
      if (command) {
        this.addCommandToQueue("all", command);
      }
    } catch (error) {
      this.handleNoCredentialsError(error);
    }
  }

  async unsafeRunTestImmediately(testName: string) {
    this.telemetry.sendTelemetryEvent("runTest");
    return this.dbtProjectIntegration.unsafeRunTestImmediately(testName);
  }

  async runModelTest(modelName: string) {
    if (!this.validateIntegrationPrerequisites()) {
      return undefined;
    }

    const testModelCommand =
      this.dbtCommandFactory.createTestModelCommand(modelName);

    try {
      const command =
        await this.getCurrentProjectIntegration().runModelTest(
          testModelCommand,
        );
      this.telemetry.sendTelemetryEvent("runModelTest");
      if (command) {
        this.addCommandToQueue("all", command);
      }
    } catch (error) {
      this.handleNoCredentialsError(error);
    }
  }

  async unsafeRunModelTestImmediately(modelName: string) {
    this.telemetry.sendTelemetryEvent("runModelTest");
    return this.dbtProjectIntegration.unsafeRunModelTestImmediately(modelName);
  }

  private handleNoCredentialsError(error: unknown) {
    if (error instanceof NoCredentialsError) {
      this.altimateAuthService.handlePreviewFeatures();
      return;
    }
    window.showErrorMessage((error as Error).message);
  }

  private validateIntegrationPrerequisites(): boolean {
    // Validate different prerequisites based on integration type
    const dbtIntegrationMode = getDbtIntegrationMode();

    switch (dbtIntegrationMode) {
      case "cloud":
      case "fusion":
        // For cloud/fusion integrations, validate authentication
        try {
          this.validationProvider.validateCredentialsSilently();
          return true;
        } catch (e) {
          window.showErrorMessage((e as Error).message);
          return false;
        }
      case "core":
      case "corecommand":
      default:
        // For core integrations, check if we have a proper dbt installation
        // We'll validate through the integration's diagnostic system
        const diagnostics =
          this.getCurrentProjectIntegration().getDiagnostics();
        const hasErrors = [
          ...diagnostics.pythonBridgeDiagnostics,
          ...diagnostics.rebuildManifestDiagnostics,
        ].some((diagnostic) => diagnostic.severity === "error");

        if (hasErrors) {
          window.showErrorMessage(
            "dbt installation or Python environment is not properly configured",
          );
          return false;
        }
        return true;
    }
  }

  private requiresAuthentication(): boolean {
    // The mode this project was created in (see `dbtIntegrationMode`).
    return this.dbtIntegrationMode === "cloud";
  }

  throwIfNotAuthenticated() {
    if (this.requiresAuthentication()) {
      this.validationProvider.throwIfNotAuthenticated();
    }
  }

  async compileModel(runModelParams: RunModelParams) {
    if (!this.validateIntegrationPrerequisites()) {
      return;
    }

    const compileModelCommand =
      this.dbtCommandFactory.createCompileModelCommand(runModelParams);
    const command =
      await this.getCurrentProjectIntegration().compileModel(
        compileModelCommand,
      );
    this.telemetry.sendTelemetryEvent("compileModel");
    if (command) {
      this.addCommandToQueue("all", command);
    }
  }

  async unsafeCompileModelImmediately(runModelParams: RunModelParams) {
    this.telemetry.sendTelemetryEvent("compileModel");
    return this.dbtProjectIntegration.unsafeCompileModelImmediately(
      runModelParams,
    );
  }

  async unsafeGenerateDocsImmediately(args?: string[]) {
    return this.dbtProjectIntegration.unsafeGenerateDocsImmediately(args);
  }

  async generateDocs() {
    if (!this.validateIntegrationPrerequisites()) {
      return;
    }

    const docsGenerateCommand =
      this.dbtCommandFactory.createDocsGenerateCommand();
    let command;
    try {
      command =
        await this.getCurrentProjectIntegration().generateDocs(
          docsGenerateCommand,
        );
    } catch (error) {
      // The caller doesn't await this, so a rejection here would never be shown.
      const message = error instanceof Error ? error.message : String(error);
      const dbtIntegrationMode = getDbtIntegrationMode();
      if (dbtIntegrationMode === "fusion") {
        // The dbt Fusion integration rejects docs generation on binaries
        // older than dbt Fusion 2.0.9: a known limitation, not a failure.
        window.showErrorMessage(
          "Could not generate docs: " +
            message +
            ". To generate docs, update dbt Fusion to 2.0.9 or newer, or set dbt.dbtIntegration to core or cloud.",
        );
        this.telemetry.sendTelemetryEvent("generateDocsUnsupported");
        return;
      }
      window.showErrorMessage(
        extendErrorWithSupportLinks(
          "Could not generate docs: " + message + ".",
        ),
      );
      this.telemetry.sendTelemetryError("generateDocsError", error);
      return;
    }
    this.telemetry.sendTelemetryEvent("generateDocs");
    if (command) {
      this.addCommandToQueue("all", command);
    }
  }

  clean() {
    this.throwIfNotAuthenticated();
    this.telemetry.sendTelemetryEvent("clean");
    return this.dbtProjectIntegration.clean();
  }

  debug(focus: boolean = true) {
    this.telemetry.sendTelemetryEvent("debug");
    return this.dbtProjectIntegration.debug(focus);
  }

  async installDbtPackages(packages: string[]) {
    this.telemetry.sendTelemetryEvent("installDbtPackages");
    return this.dbtProjectIntegration.installDbtPackages(packages);
  }

  async installDeps(silent = false) {
    this.telemetry.sendTelemetryEvent("installDeps");
    return this.dbtProjectIntegration.installDeps(silent);
  }

  // How the last dbt deps Power User ran for this project failed, if it did.
  // Older @altimateai/dbt-integration releases don't keep it.
  getDepsFailure(): DepsFailure | undefined {
    const adapter = this.dbtProjectIntegration as {
      getDepsFailure?: () => DepsFailure | undefined;
    };
    return typeof adapter.getDepsFailure === "function"
      ? adapter.getDepsFailure()
      : undefined;
  }

  async compileNode(modelName: string): Promise<string | undefined> {
    this.telemetry.sendTelemetryEvent("compileNode");
    this.throwDiagnosticsErrorIfAvailable();
    try {
      return await this.dbtProjectIntegration.unsafeCompileNode(modelName);
    } catch (exc: any) {
      if (exc instanceof PythonException) {
        window.showErrorMessage(
          extendErrorWithSupportLinks(
            `An error occured while trying to compile your node: ${modelName}` +
              exc.exception.message +
              ".",
          ),
        );
        this.telemetry.sendTelemetryError("compileNodePythonError", exc);
        return (
          "Exception: " +
          exc.exception.message +
          "\n\n" +
          "Detailed error information:\n" +
          exc
        );
      }
      this.telemetry.sendTelemetryError("compileNodeUnknownError", exc);
      // Unknown error
      window.showErrorMessage(
        extendErrorWithSupportLinks(
          "Could not compile model " +
            modelName +
            ": " +
            (exc as Error).message +
            ".",
        ),
      );
      return "Detailed error information:\n" + exc;
    }
  }

  async unsafeCompileNode(modelName: string): Promise<string | undefined> {
    this.telemetry.sendTelemetryEvent("unsafeCompileNode");
    this.throwDiagnosticsErrorIfAvailable();
    this.throwIfNotAuthenticated();
    return this.dbtProjectIntegration.unsafeCompileNode(modelName);
  }

  async validateSql(request: {
    sql: string;
    dialect: string;
    models: any[];
  }): Promise<Awaited<ReturnType<typeof validateSQL>>> {
    const { sql, dialect, models } = request;
    this.throwDiagnosticsErrorIfAvailable();
    this.throwIfNotAuthenticated();
    if (this.dbtIntegrationMode === "fusion") {
      // altimate-core validates without Python, and a dbt Fusion setup may
      // have no Python with dbt at all: no bridge to start.
      return await validateSQL(sql, dialect, models);
    }
    const sqlValidationThread = this.executionInfrastructure.createPythonBridge(
      this.projectRoot.fsPath,
    );
    try {
      return await validateSQL(sql, dialect, models, sqlValidationThread);
    } finally {
      await this.executionInfrastructure.closePythonBridge(sqlValidationThread);
    }
  }

  async validateSQLDryRun(query: string) {
    this.throwIfNotAuthenticated();
    try {
      return this.dbtProjectIntegration.validateSQLDryRun(query);
    } catch (exc) {
      const exception = exc as { exception: { message: string } };
      window.showErrorMessage(
        exception.exception.message || "Could not validate sql with dry run.",
      );
      this.telemetry.sendTelemetryError("validateSQLDryRunError", {
        error: exc,
      });
    }
  }

  getDBTVersion(): number[] | undefined {
    return this.getCurrentProjectIntegration().getVersion();
  }

  async compileQuery(
    query: string,
    originalModelName: string | undefined = undefined,
  ): Promise<string | undefined> {
    this.telemetry.sendTelemetryEvent("compileQuery");
    try {
      return await this.dbtProjectIntegration.unsafeCompileQuery(
        query,
        originalModelName,
      );
    } catch (exc: any) {
      if (exc instanceof PythonException) {
        window.showErrorMessage(
          extendErrorWithSupportLinks(
            "An error occured while trying to compile your query: " +
              exc.exception.message +
              ".",
          ),
        );
        this.telemetry.sendTelemetryError("compileQueryPythonError", exc);
        return undefined;
      }
      this.telemetry.sendTelemetryError("compileQueryUnknownError", exc);
      // Unknown error
      window.showErrorMessage(
        extendErrorWithSupportLinks(
          "Could not compile query: " + (exc as Error).message,
        ),
      );
      return undefined;
    }
  }

  showCompiledSql(modelPath: Uri) {
    this.findModelInTargetfolder(modelPath, "compiled");
  }

  showRunSQL(modelPath: Uri) {
    this.findModelInTargetfolder(modelPath, "run");
  }

  createYMLContent(
    columnsInRelation: { [key: string]: string }[],
    modelName: string,
  ): string {
    let yamlString = "version: 2\n\nmodels:\n";
    yamlString += `  - name: ${modelName}\n    description: ""\n    columns:\n`;
    for (const item of columnsInRelation) {
      yamlString += `    - name: ${item.column}\n      description: ""\n`;
    }
    return yamlString;
  }

  async unsafeCompileQuery(
    query: string,
    originalModelName: string | undefined = undefined,
  ) {
    this.throwIfNotAuthenticated();
    return this.dbtProjectIntegration.unsafeCompileQuery(
      query,
      originalModelName,
    );
  }

  /**
   * The manifest node that this file is, or undefined for a file the manifest
   * does not describe.
   *
   * Matched on the node's own path rather than on the file name, because file
   * names collide: `models/orders.sql`, `analyses/orders.sql` and a package's
   * `models/orders.sql` are three nodes with one base name, and a lookup by
   * name can only hand back one of them.
   */
  private findNodeForFile(filePath: string): NodeMetaData | undefined {
    const nodes = this._manifestCacheEvent?.nodeMetaMap.nodes();
    if (nodes === undefined) {
      return undefined;
    }
    for (const node of nodes) {
      if (node.path !== undefined && isSameFile(node.path, filePath)) {
        return node;
      }
    }
    return undefined;
  }

  /**
   * Keeps the list of running rebuilds. The adapter emits the end status from
   * a `finally`, so every start it announces is followed by exactly one end,
   * and the list holds only rebuilds still running.
   */
  private noteRebuildStatus(inProgress: boolean): void {
    if (inProgress) {
      this.manifestRebuildStartTimes.push(Date.now());
    } else {
      this.manifestRebuildStartTimes.shift();
    }
  }

  /**
   * Records which version of the project files the manifest just parsed can
   * describe.
   *
   * A parse arrives either at the end of a rebuild or because something
   * rewrote `target/manifest.json`, and the event does not say which rebuild
   * it belongs to. The oldest rebuild still running is the one it cannot have
   * started before — and under the project lock, the one whose turn it is — so
   * that start time is the bound. A parse with no rebuild running is a
   * manifest rewritten in place, by a `dbt compile` among other things: it
   * read no version of the files that a rebuild has not already accounted
   * for, so it leaves the bound where it is rather than moving it to now.
   */
  private stampManifestFreshness(): void {
    const oldestRunning = this.manifestRebuildStartTimes[0];
    if (oldestRunning !== undefined) {
      this.manifestBuiltFromFilesAsOf = oldestRunning;
    }
  }

  /**
   * Whether the Compiled SQL preview for this file can come from the real node
   * rather than from the editor text.
   *
   * Compiling the node is what makes `model.name`, `model.primary_key`, `this`
   * and `model.config` resolve; the editor text compiles as an anonymous query
   * and leaves them on a placeholder. The node is not the text, though, so
   * three things have to hold, and each of them has a way of being false that
   * the editor text does not:
   *
   * - The buffer holds nothing the file does not. Otherwise the preview would
   *   answer a question about a version of the file nobody is looking at.
   * - The manifest was built after the file was written, `savedAt`. A node
   *   carries the code the last parse read, so between a save and the rebuild
   *   it sets off the node is the version before it: that would put the
   *   previous save's SQL on screen, or old SQL where the new version's parse
   *   error belongs.
   * - The name this file would be compiled under resolves back to this same
   *   node. `unsafeCompileNode` resolves a bare ref name in the root project
   *   with no version: `resolve_ref(name, version=None, package=None)` on the
   *   Python bridge, `--select <name>` on the command-line integrations. dbt
   *   composes a node's id as `<resource_type>.<package>.<name>`, appending
   *   `.v<version>` for a versioned model, so comparing the node's id with the
   *   id that name would carry is the whole test. A versioned model, an
   *   analysis, a seed, a snapshot, and a package model whose name the root
   *   project also uses each fail it — and each of them compiled correctly as
   *   editor text.
   *
   * `savedAt` is the caller's reading of when the file was written, rather
   * than one taken here, so that the version this answers for is the version
   * the caller can record having asked about.
   *
   * Public because a preview built from the editor text has to be re-requested
   * once this turns true for it.
   */
  previewCanUseNode(
    filePath: string,
    modelName: string,
    savedAt: number,
    hasUnsavedEdits: boolean,
  ): boolean {
    if (hasUnsavedEdits || this.manifestBuiltFromFilesAsOf === undefined) {
      return false;
    }
    const node = this.findNodeForFile(filePath);
    if (
      node?.unique_id !==
      `${RESOURCE_TYPE_MODEL}.${this.getProjectName()}.${modelName}`
    ) {
      return false;
    }
    return savedAt < this.manifestBuiltFromFilesAsOf;
  }

  /**
   * Compile for the Compiled SQL preview: from the real node when the caller's
   * `previewCanUseNode` said so, from the editor text otherwise.
   *
   * A node compile that throws falls back to the editor text too. That is what
   * the preview did before this routing existed, so a node the check accepts
   * but dbt still declines to resolve costs an extra compile rather than an
   * error that yesterday's preview did not produce.
   *
   * The caller decides rather than being told afterwards, because it has to
   * record what it asked for at the moment it asks: preview requests overlap,
   * and the one that comes back last is not the one that went out last.
   *
   * Guards match `unsafeCompileQuery`, which this replaces at the preview call
   * site, so routing is the only thing that changes.
   */
  async compileQueryForPreview(
    query: string,
    modelName: string,
    useNode: boolean,
  ): Promise<string> {
    this.throwIfNotAuthenticated();
    if (useNode) {
      try {
        return await this.dbtProjectIntegration.unsafeCompileNode(modelName);
      } catch (error) {
        this.terminal.debug(
          "DBTProject",
          `Compiling ${modelName} as a node failed, compiling the editor text instead`,
          error,
        );
      }
    }
    return this.dbtProjectIntegration.unsafeCompileQuery(query, modelName);
  }

  async getColumnsOfModel(modelName: string) {
    this.throwIfNotAuthenticated();
    const result =
      await this.dbtProjectIntegration.getColumnsOfModel(modelName);
    await this.getCurrentProjectIntegration().cleanupConnections();
    return result;
  }

  async getColumnsOfSource(sourceName: string, tableName: string) {
    this.throwIfNotAuthenticated();
    const result = await this.dbtProjectIntegration.getColumnsOfSource(
      sourceName,
      tableName,
    );
    await this.getCurrentProjectIntegration().cleanupConnections();
    return result;
  }

  async getColumnValues(model: string, column: string) {
    this.telemetry.startTelemetryEvent(
      TelemetryEvents["DocumentationEditor/GetDistinctColumnValues"],
      { column, model },
    );

    try {
      this.throwIfNotAuthenticated();
      this.terminal.debug(
        "getColumnValues",
        "finding distinct values for column",
        true,
        { model, column },
      );
      const result = await this.dbtProjectIntegration.getColumnValues(
        model,
        column,
      );
      this.telemetry.endTelemetryEvent(
        TelemetryEvents["DocumentationEditor/GetDistinctColumnValues"],
        undefined,
        { column, model },
      );
      return result;
    } catch (error) {
      this.telemetry.endTelemetryEvent(
        TelemetryEvents["DocumentationEditor/GetDistinctColumnValues"],
        error,
        { column, model },
      );
      throw error;
    } finally {
      await this.getCurrentProjectIntegration().cleanupConnections();
    }
  }

  async getBulkSchemaFromDB(req: DBTNode[], signal: AbortSignal) {
    this.throwIfNotAuthenticated();
    try {
      const result =
        await this.getCurrentProjectIntegration().getBulkSchemaFromDB(
          req,
          signal,
        );
      await this.getCurrentProjectIntegration().cleanupConnections();
      return result;
    } finally {
      await this.getCurrentProjectIntegration().cleanupConnections();
    }
  }

  async getCatalog(): Promise<Catalog> {
    this.throwIfNotAuthenticated();
    try {
      const result = await this.getCurrentProjectIntegration().getCatalog();
      return result;
    } catch (exc: any) {
      if (exc instanceof PythonException) {
        this.telemetry.sendTelemetryError("catalogPythonError", exc, {
          adapter: this.getAdapterType(),
        });
        window.showErrorMessage(
          "Some of the scans could not run as connectivity to database for the project " +
            this.getProjectName() +
            " is not available. ",
        );
        return [];
      }
      // Unknown error
      this.telemetry.sendTelemetryError("catalogUnknownError", exc, {
        adapter: this.getAdapterType(),
      });
      window.showErrorMessage(
        "Some of the scans could not run as connectivity to database for the project " +
          this.getProjectName() +
          " is not available. ",
      );
      return [];
    } finally {
      await this.getCurrentProjectIntegration().cleanupConnections();
    }
  }

  async generateSchemaYML(modelPath: Uri, modelName: string) {
    const loadError = this.getLoadError();
    if (loadError) {
      this.telemetry.sendTelemetryEvent("generateSchemaYMLProjectNotLoaded", {
        adapter: this.getAdapterType(),
      });
      this.showProjectLoadError(
        "Can't generate the documentation YML",
        loadError,
      );
      return;
    }
    try {
      // Create filePath based on model location
      const currentDir = path.dirname(modelPath.fsPath);
      const location = path.join(currentDir, modelName + "_schema.yml");
      if (!existsSync(location)) {
        this.telemetry.sendTelemetryEvent("generateSchemaYML", {
          adapter: this.getAdapterType(),
        });
        const columnsInRelation = await this.getColumnsOfModel(modelName);
        // Generate yml file content
        const fileContents = this.createYMLContent(
          columnsInRelation,
          modelName,
        );
        writeFileSync(location, fileContents);
        const doc = await workspace.openTextDocument(Uri.file(location));
        window.showTextDocument(doc);
      } else {
        window.showErrorMessage(
          `A file called ${modelName}_schema.yml already exists in ${currentDir}. If you want to generate the schema yml, please rename the other file or delete it if you want to generate the yml again.`,
        );
      }
    } catch (exc: any) {
      // The traceback goes to the log; the toast carries the message.
      this.terminal.error(
        "dbtProject:generateSchemaYML",
        "Could not generate the schema yml",
        exc,
        false,
      );
      if (exc instanceof PythonException) {
        this.telemetry.sendTelemetryError("generateSchemaYMLPythonError", exc, {
          adapter: this.getAdapterType(),
        });
        window.showErrorMessage(
          extendErrorWithSupportLinks(
            "An error occured while trying to generate the schema yml " +
              exc.exception.message +
              ".",
          ),
        );
        return;
      }
      // Unknown error
      this.telemetry.sendTelemetryError("generateSchemaYMLUnknownError", exc, {
        adapter: this.getAdapterType(),
      });
      window.showErrorMessage(
        extendErrorWithSupportLinks(
          "Could not generate schema yaml: " + (exc as Error).message,
        ),
      );
    }
  }

  async generateModel(
    sourceName: string,
    tableName: string,
    sourcePath: string,
  ) {
    const loadError = this.getLoadError();
    if (loadError) {
      this.telemetry.sendTelemetryEvent("generateModelProjectNotLoaded", {
        adapter: this.getAdapterType(),
      });
      this.showProjectLoadError("Can't generate the model", loadError);
      return;
    }
    await window.withProgress(
      {
        location: ProgressLocation.Notification,
        title: "Generating model...",
        cancellable: false,
      },
      async () => {
        try {
          const prefix = workspace
            .getConfiguration("dbt", this.projectRoot)
            .get<string>("prefixGenerateModel", "base");

          // Map setting to fileName
          const fileNameTemplateMap: FileNameTemplateMap = {
            "{prefix}_{sourceName}_{tableName}": `${prefix}_${sourceName}_${tableName}`,
            "{prefix}_{sourceName}__{tableName}": `${prefix}_${sourceName}__${tableName}`,
            "{prefix}_{tableName}": `${prefix}_${tableName}`,
            "{tableName}": `${tableName}`,
          };

          // Default filename template
          let fileName = `${prefix}_${sourceName}_${tableName}`;

          const fileNameTemplate = workspace
            .getConfiguration("dbt", this.projectRoot)
            .get<string>(
              "fileNameTemplateGenerateModel",
              "{prefix}_{sourceName}_{tableName}",
            );

          this.telemetry.sendTelemetryEvent("generateModel", {
            prefix: prefix,
            filenametemplate: fileNameTemplate,
            adapter: this.getAdapterType(),
          });

          // Parse setting to fileName
          if (fileNameTemplate in fileNameTemplateMap) {
            fileName = fileNameTemplateMap[fileNameTemplate];
          }
          // Create filePath based on source.yml location
          const location = path.join(sourcePath, fileName + ".sql");
          if (!existsSync(location)) {
            const columnsInRelation = await this.getColumnsOfSource(
              sourceName,
              tableName,
            );
            this.terminal.debug(
              "dbtProject:generateModel",
              `Generating columns for source ${sourceName} and table ${tableName}`,
              columnsInRelation,
            );

            const fileContents = `with source as (
        select * from {{ source('${sourceName}', '${tableName}') }}
  ),
  renamed as (
      select
          ${columnsInRelation
            .map((column) => `{{ adapter.quote("${column.column}") }}`)
            .join(",\n        ")}

      from source
  )
  select * from renamed
    `;
            writeFileSync(location, fileContents);
            const doc = await workspace.openTextDocument(Uri.file(location));
            window.showTextDocument(doc);
          } else {
            window.showErrorMessage(
              `A model called ${fileName} already exists in ${sourcePath}. If you want to generate the model, please rename the other model or delete it if you want to generate the model again.`,
            );
          }
        } catch (exc: any) {
          if (exc instanceof NoCredentialsError) {
            this.altimateAuthService.handlePreviewFeatures();
            return;
          }
          // The traceback goes to the log; the toast carries the message.
          this.terminal.error(
            "dbtProject:generateModel",
            "Could not generate the model",
            exc,
            false,
          );
          if (exc instanceof PythonException) {
            this.telemetry.sendTelemetryError("generateModelPythonError", exc, {
              adapter: this.getAdapterType(),
            });
            window.showErrorMessage(
              "An error occured while trying to generate the model " +
                exc.exception.message,
            );
            return;
          }
          // Unknown error
          this.telemetry.sendTelemetryError("generateModelUnknownError", exc, {
            adapter: this.getAdapterType(),
          });
          window.showErrorMessage(
            extendErrorWithSupportLinks(
              "An error occured while trying to generate the model:" +
                exc +
                ".",
            ),
          );
        }
      },
    );
  }

  async executeSQLOnQueryPanel(
    query: string,
    modelName: string,
    previewMode: PreviewMode = "inline",
    uri?: Uri,
    tab?: Webview,
  ) {
    const limit = workspace
      .getConfiguration("dbt", this.projectRoot)
      .get<number>("queryLimit", 500);
    return this.executeSQLWithLimitOnQueryPanel(
      query,
      modelName,
      limit,
      previewMode,
      uri,
      tab,
    );
  }

  /**
   * @param tab The webview of a Query Results tab opened for this run, which
   * shows the run instead of the bottom view.
   */
  async executeSQLWithLimitOnQueryPanel(
    query: string,
    modelName: string,
    limit: number,
    previewMode: PreviewMode = "inline",
    uri?: Uri,
    tab?: Webview,
  ) {
    if (limit <= 0) {
      window.showErrorMessage("Please enter a positive number for query limit");
      return;
    }

    // A saved, unedited model file can run as the node it actually is. The SQL
    // is identical to the buffer, so this only changes whether `model.name`,
    // `this` and `model.config` resolve. A plain inline preview never needs
    // the node, so it skips the manifest lookup.
    const nodeSelector =
      previewMode === "inline" ? undefined : this.nodeRunSelector(uri?.fsPath);
    if (previewMode === "as-model" && nodeSelector !== undefined) {
      return this.executeSqlWithNodeContextWithLimitOnQueryPanel({
        modelName,
        limit,
        nodeSelector,
        modelSql: query,
        uri,
        tab,
      });
    }

    this.terminal.info("executeSQL", "Executed query: " + query, true, {
      adapter: this.getAdapterType(),
      limit: limit.toString(),
    });
    const execution = this.dbtProjectIntegration.executeSQLWithLimit(
      query,
      modelName,
      limit,
    );
    this.eventEmitterService.fire({
      command: "executeQuery",
      payload: {
        query,
        fn:
          previewMode === "inline-then-offer" && nodeSelector !== undefined
            ? this.offerModelRunOnIdentityFailure(execution, {
                modelName,
                limit,
                nodeSelector,
                modelSql: query,
                uri,
              })
            : execution,
        projectName: this.getProjectName(),
        tab,
      },
    });
  }

  /**
   * What selects only the node this file is, or undefined when this preview
   * cannot run as a node at all.
   *
   * The file's own path decides which node it is — a base name does not, as the
   * preview routing already found (#2114): a package model and the root
   * project's can share one.
   *
   * The selector then has to name that node and nothing else. Measured on
   * `test-fixtures/preview-node-base-name-collisions` with dbt-core 1.11.15 and
   * dbt Fusion 2.0.9 / 2.0.11: a bare `orders` previews the root model, a
   * package's model, an analysis and the models under `models/orders/` on
   * dbt-core (it matches the fqn without the package, as a path prefix), and
   * nothing on Fusion; a model named after its project selects every model in
   * it. `package:<package>,resource_type:model,path:<file>,<name>[.v<version>]`
   * previews exactly one node on both: `package:` separates a package's model
   * from the root project's, `resource_type:model` drops an analysis or
   * snapshot of the same name, `path:` keeps a folder or project of the same
   * name out, and the name carries the version because dbt composes a node's
   * id as `<resource type>.<package>.<name>` with `.v<version>` appended. The
   * commas are dbt's intersection operator. A package's node gets no `path:`
   * term (see `nodeFilePathForSelection`): `package:` and the name identify it.
   *
   * Ask the integration whether it can supply node context rather than testing
   * the configured mode — which modes qualify is the library's concern.
   */
  private nodeRunSelector(filePath: string | undefined): string | undefined {
    if (
      filePath === undefined ||
      !this.dbtProjectIntegration.canInjectNodeContextInSqlSnippetExecution()
    ) {
      return undefined;
    }
    const node = this.findNodeForFile(filePath);
    if (node === undefined) {
      return undefined;
    }
    const idPrefix = `${RESOURCE_TYPE_MODEL}.${node.package_name}.`;
    if (!node.unique_id.startsWith(idPrefix)) {
      // An analysis, a seed, a snapshot: `dbt show --select` will not run it as
      // a model, so the editor text is the only preview there is.
      return undefined;
    }
    const nameWithVersion = node.unique_id.slice(idPrefix.length);
    // dbt-core matches a bare name against the fqn without the package too,
    // as a path prefix: `orders` also selects the models in a `models/orders/`
    // folder, and a model named after its project selects every model in it.
    // The node's own file path narrows the intersection to the one node.
    const pathTerm = this.nodeFilePathForSelection(node);
    return [
      `package:${node.package_name}`,
      `resource_type:${RESOURCE_TYPE_MODEL}`,
      ...(pathTerm ? [`path:${pathTerm}`] : []),
      nameWithVersion,
    ].join(",");
  }

  /**
   * The `path:` term for a node of the root project: its file relative to the
   * project root, with forward slashes. Undefined for a package's node: dbt-core
   * globs `path:` from the root project and compares the result with the node's
   * package-relative `original_file_path`, so no form of the path selects a
   * package node unless the root project happens to have a file at the same
   * relative path (`test-fixtures/preview-node-base-name-collisions`, dbt-core
   * 1.11.15; Fusion 2.0.9 and 2.0.11 take the root-relative form, but one
   * selector serves both engines). Inside a package, `package:` and the name
   * are left to identify the node.
   */
  private nodeFilePathForSelection(node: NodeMetaData): string | undefined {
    if (!node.path) {
      return undefined;
    }
    const under = (base: string) => {
      const relative = path.relative(base, node.path!);
      return relative &&
        !relative.startsWith("..") &&
        !path.isAbsolute(relative)
        ? relative
        : undefined;
    };
    const packagesInstallPath = this.getPackageInstallPath();
    if (packagesInstallPath && under(packagesInstallPath)) {
      return undefined;
    }
    const fromRoot = under(this.projectRoot.fsPath);
    return fromRoot?.split(path.sep).join("/");
  }

  /**
   * With unsaved edits we run what is on screen, because that is nearly always
   * what was meant. Only when the run fails for lack of node identity is the
   * alternative worth raising — that failure is the one reliable signal that
   * running the saved node would have behaved differently.
   */
  private async offerModelRunOnIdentityFailure(
    execution: Promise<QueryExecution>,
    nodeRun: NodeRunRequest,
  ): Promise<QueryExecution> {
    const queryExecution = await execution;
    return new QueryExecution(
      () => queryExecution.cancel(),
      async () => {
        try {
          return await queryExecution.executeQuery();
        } catch (error) {
          if (isInlinePreviewError(error)) {
            // Not awaited: the inline failure is reported below either way.
            this.promptToRunAsModel(nodeRun).catch((promptError: unknown) => {
              window.showErrorMessage(
                `Could not run ${nodeRun.modelName} as a model: ${
                  promptError instanceof Error
                    ? promptError.message
                    : String(promptError)
                }`,
              );
            });
          }
          throw error;
        }
      },
    );
  }

  private async promptToRunAsModel(nodeRun: NodeRunRequest) {
    const { modelName, uri } = nodeRun;
    const runAsModel = "Save and run as model";
    // Offer the alternative; do not diagnose the failure. The marker says the
    // failed run was an inline preview, not why it failed, so a preview that
    // died on an unreachable warehouse reaches here too.
    const choice = await window.showWarningMessage(
      `Previewing '${modelName}' failed. Unsaved SQL is previewed as an anonymous query, so model.name, this and model.config do not resolve — saving lets it run as the real model.`,
      runAsModel,
    );
    if (choice !== runAsModel) {
      return;
    }
    if (uri) {
      const document = workspace.textDocuments.find(
        (candidate) => candidate.uri.toString() === uri.toString(),
      );
      // The warning is not modal: the editor can be closed, its edits
      // discarded, before the choice is made. Running the saved file then
      // would run SQL the user never saw saved.
      if (!document) {
        window.showErrorMessage(
          `${modelName} is no longer open, so nothing was saved or run. Open it, save, and run it again.`,
        );
        return;
      }
      if (!(await document.save())) {
        window.showErrorMessage(`Could not save ${modelName}.`);
        return;
      }
      // The buffer may have changed again while the offer was pending; what
      // was just saved is what the node runs, so that is the SQL to show.
      nodeRun = { ...nodeRun, modelSql: document.getText() };
    }
    await this.executeSqlWithNodeContextWithLimitOnQueryPanel(nodeRun);
  }

  /**
   * Run the saved node and show its result.
   *
   * `modelSql` is not what dbt runs — it reads the node from disk — but it is
   * the SQL the node was built from, so the library reports it as the run's SQL
   * and the panel has something to show when the CLI logs no compiled SQL, or
   * when the run fails.
   */
  async executeSqlWithNodeContextWithLimitOnQueryPanel(
    nodeRun: NodeRunRequest,
  ) {
    const { modelName, limit, nodeSelector, modelSql } = nodeRun;
    if (limit <= 0) {
      window.showErrorMessage("Please enter a positive number for query limit");
      return;
    }
    this.terminal.info(
      "executeSqlWithNodeContext",
      `Executed model: ${modelName} as ${nodeSelector} (limit ${limit})`,
      true,
      { adapter: this.getAdapterType(), limit: limit.toString() },
    );
    this.eventEmitterService.fire({
      command: "executeQuery",
      payload: {
        // The panel stores this as the history entry's SQL and replays it
        // inline; the model's SQL is what a replay, and the entry, should show.
        query: modelSql,
        fn: this.dbtProjectIntegration.executeSQLWithLimit(
          modelSql,
          modelName,
          limit,
          {
            useNodeContext: true,
            nodeSelector,
          },
        ),
        projectName: this.getProjectName(),
        tab: nodeRun.tab,
      },
    });
  }

  async immediatelyExecuteSQLWithLimit(
    query: string,
    modelName: string,
    limit: number,
  ): Promise<QueryExecutionResult> {
    this.throwDiagnosticsErrorIfAvailable();
    this.throwIfNotAuthenticated();
    this.terminal.info("executeSQL", "Executed query: " + query, true, {
      adapter: this.getAdapterType(),
      limit: limit.toString(),
    });
    return this.dbtProjectIntegration.immediatelyExecuteSQLWithLimit(
      query,
      modelName,
      limit,
    );
  }

  async executeSQLWithLimit(query: string, modelName: string, limit: number) {
    this.throwDiagnosticsErrorIfAvailable();
    this.throwIfNotAuthenticated();
    this.terminal.info("executeSQL", "Executed query: " + query, true, {
      adapter: this.getAdapterType(),
      limit: limit.toString(),
    });
    return this.dbtProjectIntegration.executeSQLWithLimit(
      query,
      modelName,
      limit,
    );
  }

  async immediatelyExecuteSQL(
    query: string,
    modelName: string,
  ): Promise<QueryExecutionResult> {
    this.throwDiagnosticsErrorIfAvailable();
    this.throwIfNotAuthenticated();
    const limit = workspace
      .getConfiguration("dbt", this.projectRoot)
      .get<number>("queryLimit", 500);
    this.terminal.info("executeSQL", "Executed query: " + query, true, {
      adapter: this.getAdapterType(),
      limit: limit.toString(),
    });
    return this.dbtProjectIntegration.immediatelyExecuteSQL(query, modelName);
  }

  executeSQL(query: string, modelName: string): Promise<QueryExecution> {
    const limit = workspace
      .getConfiguration("dbt", this.projectRoot)
      .get<number>("queryLimit", 500);
    this.terminal.info("executeSQL", "Executed query: " + query, true, {
      adapter: this.getAdapterType(),
      limit: limit.toString(),
    });
    return this.dbtProjectIntegration.executeSQL(query, modelName);
  }

  async dispose() {
    if (this.ownWrite) {
      clearTimeout(this.ownWrite.timer);
      this.ownWrite.subscription.dispose();
      this.ownWrite = undefined;
    }
    if (this.pendingRecheck) {
      clearTimeout(this.pendingRecheck.timer);
      this.pendingRecheck = undefined;
    }
    while (this.disposables.length) {
      const x = this.disposables.pop();
      if (x) {
        x.dispose();
      }
    }
  }

  private async findModelInTargetfolder(modelPath: Uri, type: string) {
    const targetPath = this.getTargetPath();
    if (!targetPath) {
      return;
    }
    const relativePath = path.relative(
      this.projectRoot.fsPath,
      modelPath.fsPath,
    );

    const targetModels = await workspace.findFiles(
      new RelativePattern(targetPath, path.join(type, "**", relativePath)),
    );
    if (targetModels.length > 0) {
      commands.executeCommand("vscode.open", targetModels[0], {
        preview: false,
        preserveFocus: true,
        viewColumn: ViewColumn.Beside,
      });
    }
  }

  static isResourceNode(resourceType: string): boolean {
    return isResourceNode(resourceType);
  }

  static isResourceHasDbColumns(resourceType: string): boolean {
    return isResourceHasDbColumns(resourceType);
  }

  getNonEphemeralParents(keys: string[]): string[] {
    return this.dbtProjectIntegration.getNonEphemeralParents(keys);
  }

  getChildrenModels({ table }: { table: string }): Table[] {
    return this.dbtProjectIntegration.getChildrenModels({ table });
  }

  getParentModels({ table }: { table: string }): Table[] {
    return this.dbtProjectIntegration.getParentModels({ table });
  }

  mergeColumnsFromDB(
    node: Pick<ModelNode, "columns">,
    columnsFromDB: DBColumn[],
  ) {
    if (!columnsFromDB || columnsFromDB.length === 0) {
      return false;
    }
    if (columnsFromDB.length > 100) {
      // Flagging events where more than 100 columns are fetched from db to get a sense of how many of these happen
      this.telemetry.sendTelemetryEvent("excessiveColumnsFetchedFromDB");
    }
    const columnsFromManifest: Record<string, ColumnMetaData> = {};
    Object.entries(node.columns).forEach(([k, v]) => {
      columnsFromManifest[
        getColumnNameByCase(k, this.getAdapterType(), this.projectRoot)
      ] = v;
    });

    for (const c of columnsFromDB) {
      const columnNameFromDB = getColumnNameByCase(
        c.column,
        this.getAdapterType(),
        this.projectRoot,
      );
      const existing_column = columnsFromManifest[columnNameFromDB];
      if (existing_column) {
        existing_column.data_type = (
          existing_column.data_type || c.dtype
        )?.toLowerCase();
        continue;
      }
      node.columns[columnNameFromDB] = {
        name: columnNameFromDB,
        data_type: c.dtype?.toLowerCase(),
        description: "",
        meta: {},
      };
    }
    if (Object.keys(node.columns).length > columnsFromDB.length) {
      // Flagging events where columns fetched from db are less than the number of columns in the manifest
      this.telemetry.sendTelemetryEvent("possibleStaleSchema");
    }
    return true;
  }

  public findPackageVersion(packageName: string) {
    const version =
      this.getCurrentProjectIntegration().findPackageVersion(packageName);
    this.terminal.debug(
      "dbtProject:findPackageVersion",
      `found ${packageName} version: ${version}`,
    );
    return version;
  }

  async getBulkCompiledSql(models: string[]) {
    if (models.length === 0) {
      return {};
    }
    if (!this._manifestCacheEvent) {
      throw new Error("The dbt manifest is not available");
    }
    const { nodeMetaMap } = this._manifestCacheEvent;
    return this.getCurrentProjectIntegration().getBulkCompiledSQL(
      models
        .map((m) => nodeMetaMap.lookupByUniqueId(m))
        .filter(Boolean) as NodeMetaData[],
    );
  }

  async getNodesWithDBColumns(modelsToFetch: string[], signal: AbortSignal) {
    const mappedNode: Record<string, ModelNode> = {};
    const relationsWithoutColumns: string[] = [];
    if (modelsToFetch.length === 0) {
      return { mappedNode, relationsWithoutColumns, mappedCompiledSql: {} };
    }
    if (!this._manifestCacheEvent) {
      throw new Error("The dbt manifest is not available");
    }
    const { nodeMetaMap, sourceMetaMap } = this._manifestCacheEvent;
    const bulkSchemaRequest: DBTNode[] = [];

    for (const key of modelsToFetch) {
      if (this.dbSchemaCache[key]) {
        this.telemetry.sendTelemetryEvent("dbSchemaCacheHit", { model: key });
        mappedNode[key] = this.dbSchemaCache[key];
        continue;
      }
      const splits = key.split(".");
      const resource_type = splits[0];
      if (resource_type === RESOURCE_TYPE_SOURCE) {
        const source = sourceMetaMap.get(splits[2]);
        const tableName = splits[3];
        if (!source) {
          continue;
        }
        const table = source?.tables.find((t) => t.name === tableName);
        if (!table) {
          continue;
        }
        bulkSchemaRequest.push({
          unique_id: key,
          name: source.name,
          resource_type,
          table: table.name,
        } as SourceNode);
        const node = {
          database: source.database,
          schema: source.schema,
          name: table.name,
          alias: table.identifier,
          uniqueId: key,
          columns: table.columns,
          path: table.path,
        };
        mappedNode[key] = node;
      } else if (DBTProject.isResourceNode(resource_type)) {
        const node = nodeMetaMap.lookupByUniqueId(key);
        if (!node) {
          continue;
        }
        if (DBTProject.isResourceHasDbColumns(resource_type)) {
          bulkSchemaRequest.push({
            unique_id: key,
            name: node.name,
            resource_type,
          });
        }
        mappedNode[key] = {
          uniqueId: key,
          ...node,
        };
      }
    }

    const dbSchemaRequest = bulkSchemaRequest.filter(
      (r) => r.resource_type !== RESOURCE_TYPE_MODEL,
    );

    const sqlglotSchemaRequest = bulkSchemaRequest.filter(
      (r) => r.resource_type === RESOURCE_TYPE_MODEL,
    );
    let startTime = Date.now();
    const sqlglotSchemaResponse = await this.getBulkCompiledSql(
      sqlglotSchemaRequest.map((r) => r.unique_id),
    );
    const compiledSqlTime = Date.now() - startTime;

    if (signal.aborted) {
      return {
        mappedNode,
        relationsWithoutColumns,
        mappedCompiledSql: sqlglotSchemaResponse,
      };
    }

    const sqlglotSchemas: Record<string, DBColumn[]> = {};
    const dialect = this.getAdapterType();

    startTime = Date.now();
    for (const r of sqlglotSchemaRequest) {
      if (!sqlglotSchemaResponse[r.unique_id]) {
        dbSchemaRequest.push(r);
        continue;
      }

      try {
        const columns = await extractOutputColumns(
          sqlglotSchemaResponse[r.unique_id],
          dialect,
        );
        sqlglotSchemas[r.unique_id] = columns.map((c) => ({
          column: c,
          dtype: "string",
        }));
      } catch (e) {
        this.terminal.warn(
          "sqlglotSchemaFetchingFailed",
          `Error while schema fetching for ${r.unique_id}`,
          true,
          e,
        );
        dbSchemaRequest.push(r);
      }
    }
    const sqlglotSchemaTime = Date.now() - startTime;

    if (signal.aborted) {
      return {
        mappedNode,
        relationsWithoutColumns,
        mappedCompiledSql: sqlglotSchemaResponse,
      };
    }

    startTime = Date.now();
    const dbSchemaResponse =
      await this.getCurrentProjectIntegration().getBulkSchemaFromDB(
        dbSchemaRequest,
        signal,
      );
    const dbFetchTime = Date.now() - startTime;

    const bulkSchemaResponse = { ...dbSchemaResponse, ...sqlglotSchemas };

    for (const key of modelsToFetch) {
      if (!bulkSchemaRequest.find((r) => r.unique_id === key)) {
        continue;
      }
      const node = mappedNode[key];
      if (!node) {
        continue;
      }
      const dbColumnAdded = this.mergeColumnsFromDB(
        node,
        bulkSchemaResponse[key],
      );
      if (!dbColumnAdded) {
        relationsWithoutColumns.push(key);
      } else {
        // only adding to cache when successfully fetched columns from db
        this.dbSchemaCache[key] = mappedNode[key];
      }
    }

    console.log("getNodesWithDBColumnsTimings", {
      compiledSqlTime,
      sqlglotSchemaTime,
      dbFetchTime,
      modelInfosLength: modelsToFetch.length,
    });
    this.telemetry.sendTelemetryEvent("getNodesWithDBColumnsTimings", {
      compiledSqlTime: compiledSqlTime.toString(),
      sqlglotSchemaTime: sqlglotSchemaTime.toString(),
      dbFetchTime: dbFetchTime.toString(),
      modelInfosLength: modelsToFetch.length.toString(),
    });

    return {
      mappedNode,
      relationsWithoutColumns,
      mappedCompiledSql: sqlglotSchemaResponse,
    };
  }

  async applyDeferConfig(): Promise<void> {
    const deferConfig = this.retrieveDeferConfigFromSettings();
    await this.dbtProjectIntegration.applyDeferConfig(deferConfig);
  }

  throwDiagnosticsErrorIfAvailable() {
    const diagnostic = this.getBlockingDiagnostic();
    if (diagnostic) {
      throw new Error(diagnostic.message);
    }
  }

  /** The interpreter dbt runs in for this project (its workspace folder's),
   * when there is one. */
  getPythonPath(): string | undefined {
    return this.PythonEnvironment.getPythonPath(this.projectRoot.fsPath);
  }

  /** DBT_PROFILES_DIR as dbt's Python process for this project sees it. */
  getProfilesDirEnv(): string | undefined {
    return this.PythonEnvironment.getEnvironmentVariables(
      workspace.getWorkspaceFolder(this.projectRoot),
    ).DBT_PROFILES_DIR;
  }

  /** Whether an error standing now is a startup error or a later one. */
  getErrorPhase(): ProjectErrorPhase {
    return this.loaded ? "recheck" : "startup";
  }

  // A manifest parsed with no error standing is the project's first load; one
  // read from disk after a failed check, or parsed beside a parse error, is not.
  private noteLoaded(stale: StaleManifest | undefined): void {
    if (this.loaded || stale !== undefined) {
      return;
    }
    try {
      this.loaded =
        !this.isProjectCheckFailed() &&
        this.getBlockingDiagnostic() === undefined;
    } catch (error) {
      this.terminal.debug(
        "dbtProject:noteLoaded",
        "Could not tell whether the project loaded",
        error,
      );
    }
  }

  // Whether the last project check failed. Older @altimateai/dbt-integration
  // releases don't say; there a project-config error stands for a failed check.
  private isProjectCheckFailed(): boolean {
    const adapter = this.dbtProjectIntegration as {
      isProjectCheckFailed?: () => boolean;
    };
    if (typeof adapter.isProjectCheckFailed === "function") {
      return adapter.isProjectCheckFailed();
    }
    return this.getCurrentProjectIntegration()
      .getDiagnostics()
      .projectConfigDiagnostics.some(({ severity }) => severity === "error");
  }

  /** The error the failed project check shows, in telemetry's terms. */
  private describeCheckError(): {
    errorPhase: ProjectErrorPhase;
    errorKind: string;
    diagnosticCategory: string;
  } {
    // The check's own error first: an older parse error can still stand.
    const error =
      this.getCurrentProjectIntegration()
        .getDiagnostics()
        .projectConfigDiagnostics.find(
          ({ severity }) => severity === "error",
        ) ?? this.getBlockingDiagnostic();
    return {
      errorPhase: this.getErrorPhase(),
      errorKind: error ? classifyLineageError(error.message) : "unknown",
      diagnosticCategory: error?.category ?? "unknown",
    };
  }

  /**
   * Notes when the project check fails, and sends `projectCheckPassed` when a
   * failed check passes, whether or not a graph follows. Runs on every
   * diagnostics change and after every config refresh; never throws.
   */
  private followProjectCheck(): void {
    try {
      const failed = this.isProjectCheckFailed();
      if (failed && this.failedCheck === undefined) {
        this.failedCheck = { since: Date.now(), ...this.describeCheckError() };
      } else if (!failed && this.failedCheck !== undefined) {
        const { since, ...properties } = this.failedCheck;
        this.failedCheck = undefined;
        this.telemetry.sendTelemetryEvent(
          "projectCheckPassed",
          this.runningRecheck
            ? { ...properties, trigger: this.runningRecheck }
            : properties,
          { msSinceCheckFailed: Date.now() - since },
        );
      }
    } catch (error) {
      this.terminal.debug(
        "dbtProject:followProjectCheck",
        "Could not follow the project check",
        error,
      );
    }
  }

  /**
   * Sends `dbtFusionParsed` when a dbt Fusion parse ends with a result to
   * report (`shouldReportFusionParse`). A rebuild that was aborted, or ended
   * before dbt ran, has no result; after a failed project check none is
   * read. `startedAt` is when the oldest rebuild then running started. Never
   * throws.
   */
  private followFusionParse(inProgress: boolean, startedAt?: number): void {
    if (this.dbtIntegrationMode !== "fusion") {
      return;
    }
    try {
      const { rebuildManifestDiagnostics } =
        this.getCurrentProjectIntegration().getDiagnostics();
      if (inProgress) {
        this.fusionDiagnosticsSeen ??= rebuildManifestDiagnostics;
        return;
      }
      if (
        startedAt === undefined ||
        rebuildManifestDiagnostics === this.fusionDiagnosticsSeen
      ) {
        return;
      }
      this.fusionDiagnosticsSeen = rebuildManifestDiagnostics;
      if (this.isProjectCheckFailed()) {
        return;
      }
      const { outcome, errorCount, warningCount } = fusionParseResult(
        rebuildManifestDiagnostics,
        () => this.manifestWrittenSince(startedAt),
      );
      if (shouldReportFusionParse(this.projectRoot.fsPath, outcome)) {
        this.telemetry.sendTelemetryEvent(
          "dbtFusionParsed",
          { outcome },
          { errorCount, warningCount },
        );
      }
    } catch (error) {
      this.terminal.debug(
        "dbtProject:followFusionParse",
        "Could not report the dbt Fusion parse",
        error,
      );
    }
  }

  private manifestWrittenSince(time: number): boolean {
    const manifestPath = this.getManifestPath();
    try {
      return (
        manifestPath !== undefined && statSync(manifestPath).mtimeMs >= time
      );
    } catch {
      // No manifest.
      return false;
    }
  }

  /**
   * The first error that stops this project from working, with the category of
   * diagnostics it came from (`project-config` for the configuration check,
   * `manifest-rebuild` for a parse, `python-bridge` for the bridge, ...).
   */
  getBlockingDiagnostic(): { message: string; category: string } | undefined {
    // Check integration diagnostics
    const integrationDiagnostics =
      this.getCurrentProjectIntegration().getDiagnostics();
    const allIntegrationDiagnostics = [
      ...integrationDiagnostics.pythonBridgeDiagnostics,
      ...integrationDiagnostics.rebuildManifestDiagnostics,
    ];

    for (const diagnostic of allIntegrationDiagnostics) {
      if (diagnostic.severity === "error") {
        return { message: diagnostic.message, category: diagnostic.category };
      }
    }

    // Check VSCode diagnostic collections
    const vscodeCollections: [DiagnosticCollection, string][] = [
      [this.projectHealth, "project-health"],
      [this.pythonBridgeDiagnostics, "python-bridge"],
      [this.rebuildManifestDiagnostics, "manifest-rebuild"],
      [this.projectConfigDiagnostics, "project-config"],
    ];

    for (const [diagnosticCollection, category] of vscodeCollections) {
      for (const [_, diagnostics] of diagnosticCollection) {
        const error = diagnostics.find(
          (diagnostic) => diagnostic.severity === DiagnosticSeverity.Error,
        );
        if (error) {
          return { message: error.message, category };
        }
      }
    }
    return undefined;
  }

  private static readonly invalidDeferPaths = new Map<string, string>();

  // Core resolves local paths even when applying a disabled config. Keep
  // invalid settings available to Insights without passing them to Core.
  private invalidDeferConfig?: DeferConfig;

  private retrieveDeferConfigFromSettings(): DeferConfig | undefined {
    this.invalidDeferConfig = undefined;
    const relativePath = getProjectRelativePath(this.projectRoot);
    const currentConfig: Record<string, DeferConfig> = workspace
      .getConfiguration("dbt", this.projectRoot)
      .get("deferConfigPerProject", {});
    const config = currentConfig[relativePath];
    const root = this.projectRoot.fsPath;
    const warnings = DBTProject.invalidDeferPaths;
    if (!config) {
      warnings.delete(root);
      return;
    }
    const deferConfig = new DeferConfig(
      config.deferToProduction,
      config.favorState,
      config.manifestPathForDeferral &&
        resolveSettingsVariables(
          config.manifestPathForDeferral,
          this.projectRoot,
        ),
      config.manifestPathType,
      config.dbtCoreIntegrationId,
    );
    if (
      config.deferToProduction &&
      config.manifestPathType !== ManifestPathType.REMOTE &&
      ["core", "corecommand", "fusion"].includes(this.dbtIntegrationMode)
    ) {
      deferConfig.manifestPathType = ManifestPathType.LOCAL;
      const resolved = deferConfig.manifestPathForDeferral;
      const target = resolved && path.resolve(root, resolved);
      const name = target && path.basename(target);
      let manifest = target;
      try {
        const normalizedName = pathsIgnoreCase() ? name?.toLowerCase() : name;
        const directory =
          target &&
          normalizedName === MANIFEST_FILE &&
          !statSync(target, { throwIfNoEntry: false })?.isDirectory()
            ? path.dirname(target)
            : target;
        manifest = directory && path.join(directory, MANIFEST_FILE);
        if (manifest && statSync(manifest).isFile()) {
          accessSync(manifest, constants.R_OK);
          warnings.delete(root);
          deferConfig.manifestPathForDeferral = directory;
          return deferConfig;
        }
      } catch {
        // Missing and inaccessible manifests both disable deferral.
      }
      deferConfig.deferToProduction = false;
      this.invalidDeferConfig = deferConfig;
      const relative = resolved && !path.isAbsolute(resolved);
      const reason = manifest
        ? `Cannot read ${manifest}${relative ? " (resolved from the project root)" : ""}`
        : `No manifest path configured for ${root}`;
      if (warnings.get(root) !== reason) {
        warnings.set(root, reason);
        this.terminal.warn(
          "deferralDisabledInvalidConfig",
          "Defer to production is off: invalid local manifest path",
        );
        window.showWarningMessage(`Defer to production is off. ${reason}.`);
      }
      return;
    }
    warnings.delete(root);
    return deferConfig;
  }

  getDeferConfig(): DeferConfig {
    if (!this.dbtProjectIntegration) {
      throw new Error("DBT Project Integration is not initialized.");
    }
    return (
      this.invalidDeferConfig ?? this.dbtProjectIntegration.getDeferConfig()
    );
  }

  private createQueue(queueName: string) {
    this.queues.set(queueName, []);
  }

  private addCommandToQueue(queueName: string, command: DBTCommand): void {
    this.queues.get(queueName)!.push({
      command: async (signal) => {
        const result = await command.execute(signal);
        // dbt CLI resolves normally even on failure (CommandProcessExecution.complete()
        // never rejects for non-zero exit). Detect pre-execution failures (compilation
        // errors, config errors) by checking stdout. Runtime model failures generate
        // run_results.json and are already handled via onHistoryChanged.
        if (result?.stdout?.includes("Encountered an error:")) {
          throw new Error(result.stdout.trim());
        }
      },
      statusMessage: command
        .getCommandAsString()
        .replace(/\s*--project-dir\s+\S+/g, "")
        .replace(/\s*--profiles-dir\s+\S+/g, "")
        .replace(/\s+/g, " ")
        .trim(),
      focus: command.focus,
      signal: command.signal,
      showProgress: command.showProgress,
    });
    this.pickCommandToRun(queueName);
  }

  private async pickCommandToRun(queueName: string): Promise<void> {
    const queue = this.queues.get(queueName)!;
    const running = this.queueStates.get(queueName);
    if (!running && queue.length > 0) {
      this.queueStates.set(queueName, true);
      const { command, statusMessage, focus, showProgress } = queue.shift()!;
      const commandExecution = async (signal?: AbortSignal) => {
        try {
          await command(signal);
        } catch (error) {
          if (error instanceof NoCredentialsError) {
            this.altimateAuthService.handlePreviewFeatures();
            return;
          }
          this.runHistoryService.notifyCommandFailed(
            statusMessage,
            String(error),
          );
          this.telemetry.sendTelemetryError("queueRunCommandError", error, {
            command: statusMessage,
          });
        }
      };

      // Aborted by Cancel on the progress notification, or by closing
      // "Tasks - dbt".
      const abortController = new AbortController();
      this.runningCommands.add(abortController);
      try {
        if (showProgress) {
          await window.withProgress(
            {
              location: focus
                ? ProgressLocation.Notification
                : ProgressLocation.Window,
              cancellable: true,
              title: statusMessage,
            },
            async (_, token) => {
              token.onCancellationRequested(() => abortController.abort());
              await commandExecution(abortController.signal);
            },
          );
        } else {
          await commandExecution(abortController.signal);
        }
      } finally {
        this.runningCommands.delete(abortController);
        // Even when showing the progress throws, the queue moves on to the
        // commands already waiting in it.
        this.queueStates.set(queueName, false);
        this.pickCommandToRun(queueName);
      }
    }
  }

  /**
   * The user closed "Tasks - dbt": stop the running commands, as Cancel does,
   * and drop the ones queued behind them.
   */
  private stopQueuedCommands(): void {
    const running = [...this.runningCommands].filter(
      (controller) => !controller.signal.aborted,
    );
    let queued = 0;
    for (const queue of this.queues.values()) {
      queued += queue.length;
      queue.length = 0;
    }
    if (running.length === 0 && queued === 0) {
      return;
    }
    running.forEach((controller) => controller.abort());
    this.telemetry.sendTelemetryEvent(
      "dbtCommandsStoppedByTerminalClose",
      {},
      { running: running.length, queued },
    );
  }

  private getCurrentProjectIntegration(): DBTProjectIntegration {
    return this.dbtProjectIntegration.getCurrentProjectIntegration();
  }
}
