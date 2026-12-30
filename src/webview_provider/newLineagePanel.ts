import {
  DBTTerminal,
  ExposureMetaData,
  FunctionMetaData,
  NodeMetaData,
  PythonException,
  Ref,
  RelationshipParser,
  RESOURCE_TYPE_FUNCTION,
  RESOURCE_TYPE_SOURCE,
  SourceMetaMap,
  SourceTable,
  Table,
} from "@altimateai/dbt-integration";
import { existsSync, readdirSync, readFileSync, statSync } from "fs";
import { inject } from "inversify";
import { homedir } from "os";
import * as path from "path";
import {
  CancellationToken,
  CancellationTokenSource,
  ColorThemeKind,
  commands,
  env,
  ProgressLocation,
  Range,
  TextDocument,
  TextEditor,
  Uri,
  Webview,
  WebviewView,
  WebviewViewResolveContext,
  window,
  workspace,
} from "vscode";
import { isMap, isScalar, isSeq, parseDocument } from "yaml";
import { AltimateRequest } from "../altimate";
import { DBTProject } from "../dbt_client/dbtProject";
import { DBTProjectContainer } from "../dbt_client/dbtProjectContainer";
import { ManifestCacheProjectAddedEvent } from "../dbt_client/event/manifestCacheChangedEvent";
import { getDbtIntegrationMode } from "../dbt_client/integrationMode";
import { isPackageInstall } from "../dbt_client/packageInstallCommand";
import {
  PythonEnvironment,
  PythonWithDbt,
} from "../dbt_client/pythonEnvironment";
import { AltimateAuthService } from "../services/altimateAuthService";
import { AltimateCodeChatService } from "../services/altimateCodeChatService";
import { CllEvents, DbtLineageService } from "../services/dbtLineageService";
import { QueryManifestService } from "../services/queryManifestService";
import { SharedStateService } from "../services/sharedStateService";
import { UsersService } from "../services/usersService";
import { TelemetryService } from "../telemetry";
import { extendErrorWithSupportLinks } from "../utils";
import { ValidationProvider } from "../validation_provider";
import { AltimateWebviewProvider } from "./altimateWebviewProvider";
import { LineagePanelView } from "./lineagePanel";
import {
  droppedModelCard,
  PartialGraphBanner,
  partialGraphBanner,
  partialGraphKey,
} from "./lineagePartialGraph";
import {
  locateErrorFile,
  manifestAgeBucket,
  StaleGraphActionId,
  StaleGraphBanner,
  staleGraphBanner,
  StaleGraphInput,
} from "./lineageStaleGraph";
import {
  ENV_VAR_DOCS_URL,
  lineageCard,
  LineageCard,
  LineageCardActionId,
  lineageCardKind,
  needsSetupToast,
  resolveProfilesPath,
  setupToastMessage,
} from "./lineageStateCard";
import { classifyLineageError, nodeCountBucket } from "./lineageTelemetry";

// How long diagnostics changes must settle before the banner is rebuilt, and
// how often a shown banner is rebuilt to keep its age current, in ms.
const DIAGNOSTICS_SETTLE_MS = 250;
const AGE_REFRESH_MS = 60 * 1000;

// The notice over a drawn graph: out of date, or drawn from a partial manifest.
type LineageBanner = StaleGraphBanner | PartialGraphBanner;

type NeighbourCommand = "upstreamTables" | "downstreamTables";

// What the canvas draws of a neighbours answer: each table with the counts its
// node shows. A node the manifest no longer has answers no tables.
const servedTablesKey = (body: {
  tables?: { table: string; upstreamCount: number; downstreamCount: number }[];
}): string =>
  JSON.stringify(
    body.tables?.map(({ table, upstreamCount, downstreamCount }) => [
      table,
      upstreamCount,
      downstreamCount,
    ]) ?? null,
  );

// The banner's "Try again" runs this; the button is hidden while it isn't
// registered.
export const REPARSE_PROJECT_COMMAND = "dbtPowerUser.reparseProject";
const SHOW_LINEAGE = "Show lineage";

// A source table resolved to the dbt unique_id key the lineage should root at
// (`source.<pkg>.<source>.<table>`).
interface ResolvedSourceTable {
  key: string;
  sourceName: string;
  table: SourceTable;
}

// 0-based line of `offset` within `text`.
function lineAtOffset(text: string, offset: number): number {
  let line = 0;
  for (let i = 0; i < offset && i < text.length; i++) {
    if (text.charCodeAt(i) === 10) {
      line++;
    }
  }
  return line;
}

// A run of errors in one project, as the panel showed them.
interface ErrorEpisode {
  // The first error's.
  errorKind: string;
  diagnosticCategory: string;
  errorPhase: string;
  since: number;
  // A graph showed under the error at some point.
  graphShown: boolean;
  // The manifests the error showed with. A recovery is a graph from a later
  // parse, not one of these drawn while a parse runs.
  seen: WeakSet<ManifestCacheProjectAddedEvent>;
}

class DerivedCancellationTokenSource extends CancellationTokenSource {
  constructor(linkedToken: CancellationToken) {
    super();
    linkedToken.onCancellationRequested(() => {
      super.cancel();
    });
  }
}

export class NewLineagePanel
  extends AltimateWebviewProvider
  implements LineagePanelView
{
  protected viewPath = "/lineage";
  protected panelDescription = "Lineage panel";
  private cllProgressResolve: () => void = () => {};
  private cancellationTokenSource: CancellationTokenSource | undefined;
  // The source unique_id the panel last rooted at when a source YAML is the
  // active file. Used to avoid redundant re-renders on every cursor move; the
  // panel only re-roots when the cursor moves onto a different source table.
  private lastRenderedSourceKey: string | undefined;
  // Telemetry is per window session: one error event per error kind and phase,
  // and one lineageRendered for the first graph, with the kinds shown before it.
  private reportedErrors = new Set<string>();
  private reportedErrorKinds = new Set<string>();
  private firstErrorAt: number | undefined;
  private renderReported = false;
  // Each project's error episode, from the first error the panel shows for it
  // until a current graph of it is drawn: a recovery. One lineageRecovered per
  // error kind and phase, as for the error events.
  private errorEpisodes = new Map<string, ErrorEpisode>();
  private reportedRecoveries = new Set<string>();
  // The stale-graph banner as last sent, and whether a graph was drawn with
  // it, so a diagnostics change only posts when the banner changes.
  private graphDrawn = false;
  private postedBanner: string | undefined;
  private postedBannerKind: string | undefined;
  private reparseAvailable = false;
  // The error the last Try again ended on, when it was the one it started on,
  // its project's root, and when it ended. A card for that error of that
  // project says it was checked again.
  private checkedAgain:
    | { message: string; root?: string; at: Date }
    | undefined;
  // The project the shown card's error came from. Its buttons act on it after
  // its editor closes, which leaves the card up.
  private cardFrom: DBTProject | undefined;
  // The searches for a Python that imports dbt, by project and selected
  // interpreter: one each until an interpreter or an install changes.
  private pythonSearches = new Map<string, { found?: PythonWithDbt }>();
  // The Python the shown card or notice names. Its button stays after a search
  // is dropped, when the card's editor is closed.
  private offeredPython:
    | { project: DBTProject; python: PythonWithDbt }
    | undefined;
  // The card must be drawn again though its error is the same: a search found
  // a Python, or what one found may no longer hold.
  private pythonsChanged = false;
  // The files missing from the manifest the webview's canvas was last drawn
  // from (partialGraphKey), or undefined before a graph is drawn on it.
  private canvasPartialKey: string | undefined;
  // The neighbours the panel served the webview's canvas (upstreamTables and
  // downstreamTables), each as the manifest had them, by command and table.
  // The canvas draws them and keeps them while the starting node is on it, so
  // a manifest that changes any of them must be drawn afresh.
  private servedNeighbours = new Map<
    string,
    { command: NeighbourCommand; table: string; ids: string[]; served: string }
  >();
  // The project and manifest event the drawn graph came from. The banner
  // follows them, not the active editor, which can close or move to a file
  // outside the project while the graph stays drawn.
  private drawnFrom:
    | { project: DBTProject; event?: ManifestCacheProjectAddedEvent }
    | undefined;
  // Coalesces bursts of diagnostics changes into one banner update.
  private diagnosticsTimer: ReturnType<typeof setTimeout> | undefined;
  // While a banner shows, it's rebuilt every minute so its age stays current.
  private ageTimer: ReturnType<typeof setInterval> | undefined;
  // The last render had no graph, and the error behind it, so the panel only
  // renders again when that error changes.
  private noGraphShown = false;
  // Projects whose missing manifest was already logged, so an editor switch
  // does not repeat the same "No event found" log and telemetry event until
  // the project's manifest state changes.
  private noManifestReportedProjects = new Set<string>();
  private renderedBlocking: string | undefined;
  private rebuildInProgress = false;
  // One lineageStateShown per card kind (and packages variant), and one setup
  // toast, per window.
  private reportedCardKinds = new Set<string>();
  private setupToastShown = false;
  private setupToastTimer: ReturnType<typeof setTimeout> | undefined;

  public constructor(
    protected dbtProjectContainer: DBTProjectContainer,
    private altimate: AltimateRequest,
    protected telemetry: TelemetryService,
    @inject("DBTTerminal")
    private terminal: DBTTerminal,
    private dbtLineageService: DbtLineageService,
    eventEmitterService: SharedStateService,
    protected queryManifestService: QueryManifestService,
    protected usersService: UsersService,
    protected altimateAuthService: AltimateAuthService,
    altimateCodeChatService: AltimateCodeChatService,
    private validationProvider: ValidationProvider,
    private pythonEnvironment: PythonEnvironment,
  ) {
    super(
      dbtProjectContainer,
      altimate,
      telemetry,
      eventEmitterService,
      terminal,
      queryManifestService,
      usersService,
      altimateAuthService,
      altimateCodeChatService,
    );
    // dbt is detected again after a change of interpreter and after Power User
    // installs it.
    this._disposables.push(
      dbtProjectContainer.onDBTInstallationVerification(({ inProgress }) => {
        if (!inProgress) {
          this.searchPythonsAgain();
        }
      }),
    );
    // Not every editor has the event.
    if (typeof window.onDidEndTerminalShellExecution === "function") {
      this._disposables.push(
        window.onDidEndTerminalShellExecution(({ execution, exitCode }) => {
          if (!exitCode && isPackageInstall(execution.commandLine.value)) {
            this.searchPythonsAgain();
          }
        }),
      );
    }
  }

  public changedActiveTextEditor(event: TextEditor | undefined) {
    if (event === undefined) {
      return;
    }
    if (!this._panel) {
      return;
    }
    // A different file is now active; forget the previously rooted source so a
    // source YAML re-rooted later (or on return) is always re-rendered.
    this.lastRenderedSourceKey = undefined;
    this.renderStartingNode();
  }

  // Re-root the lineage when the cursor moves to a different source table
  // within an open source YAML. This is what makes opening a `sources:` file
  // and clicking on a `- name:` entry show that source's lineage, mirroring the
  // dbt Cloud IDE. Guarded so ordinary cursor movement (same table, or any
  // non-source file) never triggers a redundant re-render.
  public changedTextEditorSelection(editor: TextEditor) {
    if (!this._panel) {
      return;
    }
    if (editor !== window.activeTextEditor) {
      return;
    }
    const ext = path.extname(editor.document.fileName).toLowerCase();
    if (!NewLineagePanel.SOURCE_YAML_EXTENSIONS.includes(ext)) {
      return;
    }
    const event = this.queryManifestService.getEventByCurrentProject();
    if (!event?.event) {
      return;
    }
    const resolved = this.resolveSourceStartingNode(event.event, editor);
    const key = resolved?.key;
    if (key === this.lastRenderedSourceKey) {
      return;
    }
    // Thread the resolution into the render so getStartingNode doesn't have
    // to traverse sourceMetaMap a second time for the same cursor position.
    this.renderStartingNode(resolved);
  }

  eventMapChanged(eventMap: Map<string, ManifestCacheProjectAddedEvent>): void {
    this.eventMap = eventMap;
    for (const projectRoot of eventMap.keys()) {
      this.noManifestReportedProjects.delete(projectRoot);
    }
    this.renderStartingNode();
  }

  resolveWebviewView(
    panel: WebviewView,
    context: WebviewViewResolveContext<unknown>,
    token: CancellationToken,
  ): void | Thenable<void> {
    const resolved = super.resolveWebviewView(panel, context, token);
    // A view the user hides is disposed. Its banner timers stop, and nothing
    // is posted to it until a new view resolves and renders again.
    this._disposables.push(panel.onDidDispose(() => this.forgetDrawnGraph()));
    return resolved;
  }

  private neighbours(command: NeighbourCommand, table: string) {
    return command === "upstreamTables"
      ? this.dbtLineageService.getUpstreamTables({ table })
      : this.dbtLineageService.getDownstreamTables({ table });
  }

  // Whether the current manifest gives a different answer for any neighbours
  // the canvas was served. A failed read redraws nothing.
  private servedNeighboursChanged(): boolean {
    try {
      return [...this.servedNeighbours.values()].some(
        ({ command, table, served }) =>
          servedTablesKey(this.neighbours(command, table)) !== served,
      );
    } catch (error) {
      this.dbtTerminal.debug(
        "Lineage:servedNeighboursChanged",
        "Could not compare the drawn graph's neighbours with the manifest, so the graph is not redrawn",
        error,
      );
      return false;
    }
  }

  // Whether the canvas the neighbours were served to has this node: the
  // webview keeps that canvas for a node on it and draws a new one otherwise.
  private onServedCanvas(table: string | undefined): boolean {
    if (table === undefined) {
      return true;
    }
    return [...this.servedNeighbours.values()].some(
      ({ table: asked, ids }) => asked === table || ids.includes(table),
    );
  }

  private forgetDrawnGraph() {
    clearTimeout(this.diagnosticsTimer);
    this.diagnosticsTimer = undefined;
    clearInterval(this.ageTimer);
    this.ageTimer = undefined;
    this.graphDrawn = false;
    this.noGraphShown = false;
    this.drawnFrom = undefined;
    this.postedBanner = undefined;
    this.postedBannerKind = undefined;
    this.checkedAgain = undefined;
    this.cardFrom = undefined;
    this.canvasPartialKey = undefined;
    this.servedNeighbours.clear();
  }

  protected onWebviewReady() {
    super.onWebviewReady();
    // A webview that (re)loads starts with an empty canvas.
    this.canvasPartialKey = undefined;
    this.servedNeighbours.clear();
    this.renderStartingNode();
    this.checkReparseAvailable();
  }

  // The diagnostics behind the stale-graph banner changed. The graph stays as
  // it is (a render would rebuild it); only the banner is updated. Changes on
  // files outside the drawn project (another language's diagnostics as the
  // user types) are skipped, and a burst is handled once, after it settles.
  // With no graph drawn, the card follows the error instead.
  public changedDiagnostics(uris?: readonly Uri[]) {
    this.scheduleSetupToast();
    if (!this._panel || !(this.graphDrawn || this.noGraphShown)) {
      return;
    }
    if (uris !== undefined && !this.touchesProject(uris)) {
      return;
    }
    clearTimeout(this.diagnosticsTimer);
    this.diagnosticsTimer = setTimeout(() => {
      this.diagnosticsTimer = undefined;
      if (this.graphDrawn) {
        this.refreshBanner();
      } else {
        this.refreshNoGraphState();
      }
    }, DIAGNOSTICS_SETTLE_MS);
  }

  public changedRebuildStatus(inProgress: boolean) {
    this.rebuildInProgress = inProgress;
    this.scheduleSetupToast();
    this.refreshNoGraphState();
  }

  // A render with no graph logs and reports its error, so it only happens when
  // the error changes. While a parse runs the error clears before the outcome
  // is known; the card stays until the parse ends.
  private refreshNoGraphState() {
    if (!this._panel || !this.noGraphShown) {
      return;
    }
    const blocking = this.findBlockingDiagnostic()?.message;
    if (blocking === this.renderedBlocking && !this.pythonsChanged) {
      return;
    }
    if (blocking === undefined && this.rebuildInProgress) {
      return;
    }
    this.renderStartingNode();
  }

  private touchesProject(uris: readonly Uri[]): boolean {
    const root = (
      this.drawnFrom?.project ?? this.queryManifestService.getProject()
    )?.projectRoot.fsPath;
    if (root === undefined) {
      return false;
    }
    return uris.some((uri) => {
      const relative = path.relative(root, uri.fsPath);
      return !relative.startsWith("..") && !path.isAbsolute(relative);
    });
  }

  private refreshBanner() {
    if (!this._panel || !this.graphDrawn) {
      return;
    }
    // Either notice, the partial-graph one included, shows an error of the
    // drawn project.
    const banner = this.getLineageBanner();
    if (banner) {
      this.noteErrorShown(this.drawnFrom?.project, true, this.drawnFrom?.event);
    }
    this.postBanner(banner);
  }

  // Keeps a minute timer running exactly while a banner with an age shows.
  private syncAgeTimer(banner: LineageBanner | undefined) {
    const aging = banner !== undefined && banner.id !== "partial-graph";
    if (aging && this.ageTimer === undefined) {
      this.ageTimer = setInterval(() => this.refreshBanner(), AGE_REFRESH_MS);
      // The timer alone never keeps the extension host busy.
      this.ageTimer.unref?.();
    } else if (!aging && this.ageTimer !== undefined) {
      clearInterval(this.ageTimer);
      this.ageTimer = undefined;
    }
  }

  private checkReparseAvailable() {
    commands.getCommands(true).then(
      (ids) => {
        const available = ids.includes(REPARSE_PROJECT_COMMAND);
        if (available !== this.reparseAvailable) {
          this.reparseAvailable = available;
          this.refreshBanner();
          // The first render came before this answer; add the card's Try again.
          if (this.noGraphShown && this.renderedBlocking !== undefined) {
            this.renderStartingNode();
          }
        }
      },
      () => {},
    );
  }

  private postBanner(banner: LineageBanner | undefined) {
    this.syncAgeTimer(banner);
    const serialized = JSON.stringify(banner ?? null);
    if (serialized === this.postedBanner) {
      return;
    }
    this.postedBanner = serialized;
    this.postedBannerKind = banner?.id;
    this._panel?.webview.postMessage({
      command: "lineageBanner",
      args: { banner },
    });
  }

  changedActiveColorTheme() {
    if (!this._panel) {
      return;
    }
    const theme = [
      ColorThemeKind.Light,
      ColorThemeKind.HighContrastLight,
    ].includes(window.activeColorTheme.kind)
      ? "light"
      : "dark";
    this._panel.webview.postMessage({
      command: "setTheme",
      args: { theme },
    });
  }

  init() {
    this.terminal.debug("newLineagePanel:init", "init", this._panel);
    // The graph asks for its graph on an empty canvas: on load, after a
    // redraw and after its Reset.
    this.servedNeighbours.clear();
    this.changedActiveColorTheme();
    this.renderStartingNode();
  }

  private renderStartingNode(resolvedSource?: ResolvedSourceTable) {
    if (!this._panel) {
      return;
    }
    const startingNode = this.getStartingNode(resolvedSource);
    this.graphDrawn = startingNode?.node !== undefined;
    this.noGraphShown = !this.graphDrawn;
    if (this.graphDrawn) {
      this.checkedAgain = undefined;
      this.cardFrom = undefined;
    }
    const project = this.queryManifestService.getProject();
    this.drawnFrom =
      this.graphDrawn && project
        ? {
            project,
            event: this.queryManifestService.getEventByCurrentProject()?.event,
          }
        : undefined;
    const lineageBanner = this.graphDrawn ? this.getLineageBanner() : undefined;
    this.postedBanner = JSON.stringify(lineageBanner ?? null);
    this.postedBannerKind = lineageBanner?.id;
    this.syncAgeTimer(lineageBanner);
    // The webview keeps its canvas when the starting node is already on it,
    // and only highlights the node. A manifest that loses or regains what
    // failed to parse must be drawn afresh, or the canvas keeps the graph
    // from before and the notice describes a graph that isn't shown.
    const partialKey = this.graphDrawn
      ? partialGraphKey(this.drawnFrom?.event?.partialManifest)
      : undefined;
    // A starting node that isn't on the canvas gets a new one, which asks for
    // its neighbours again.
    if (!this.onServedCanvas(startingNode?.node?.table)) {
      this.servedNeighbours.clear();
    }
    // One that is must also be drawn afresh when the manifest changes a
    // neighbour the canvas was served: a clean parse that moves a drawn
    // model's refs leaves its old edges drawn.
    const redraw =
      (partialKey !== undefined &&
        this.canvasPartialKey !== undefined &&
        partialKey !== this.canvasPartialKey) ||
      (this.graphDrawn && this.servedNeighboursChanged());
    if (partialKey !== undefined) {
      this.canvasPartialKey = partialKey;
    }
    if (redraw) {
      this.servedNeighbours.clear();
    }
    this._panel.webview.postMessage({
      command: "render",
      args: { ...startingNode, lineageBanner, ...(redraw ? { redraw } : {}) },
    });
    if (startingNode?.node) {
      // An error still stands, so the graph comes from the last good parse.
      const blocking = this.findBlockingDiagnostic();
      // A graph from a partial manifest stands under dbt's parse errors: no
      // recovery until a parse with none.
      if (blocking || lineageBanner?.id === "partial-graph") {
        this.noteErrorShown(project, true, this.drawnFrom?.event, blocking);
      } else {
        this.reportRecovery(project, this.drawnFrom?.event);
      }
      this.reportLineageRendered(project, blocking);
    }
  }

  // The panel draws while hidden too (the webview is retained), so this counts
  // the first graph of the session whether or not the user was looking.
  private reportLineageRendered(
    project: DBTProject | undefined,
    blocking: { message: string; category: string } | undefined,
  ) {
    if (this.renderReported) {
      return;
    }
    this.renderReported = true;
    // The graph is already drawn; a failure here must not reach the caller.
    try {
      const event = this.queryManifestService.getEventByCurrentProject()?.event;
      const nodeCount = event ? [...event.nodeMetaMap.nodes()].length : 0;
      const stale = blocking !== undefined;
      const properties: { [key: string]: string } = {
        nodeCountBucket: nodeCountBucket(nodeCount),
        staleManifest: String(stale),
        partialManifest: String(event?.partialManifest !== undefined),
        manifestAgeBucket: stale
          ? manifestAgeBucket(this.getManifestInfo().writtenAt, Date.now())
          : "none",
        errorKindsBefore:
          [...this.reportedErrorKinds].sort().join(",") || "none",
        // The error the stale graph stands under.
        errorKind: blocking ? classifyLineageError(blocking.message) : "none",
        diagnosticCategory: blocking?.category ?? "none",
        errorPhase: blocking ? this.errorPhase(project) : "none",
      };
      const measurements =
        this.firstErrorAt !== undefined
          ? { msSinceFirstError: Date.now() - this.firstErrorAt }
          : undefined;
      this.telemetry.sendTelemetryEvent(
        "lineageRendered",
        properties,
        measurements,
      );
    } catch (error) {
      this.dbtTerminal.debug(
        "Lineage:reportLineageRendered",
        "Could not report the rendered graph",
        error,
      );
    }
  }

  async handleCommand(message: {
    command: string;
    args: any;
    syncRequestId?: string;
  }): Promise<void> {
    const { command, args = {}, syncRequestId } = message;
    const { id = syncRequestId, params } = args;

    if (command === "lineageBannerAction") {
      // The button runs whether or not its report goes out.
      try {
        this.telemetry.sendTelemetryEvent("lineageAction", {
          kind: this.postedBannerKind ?? "unknown",
          action: args.action,
          from: "banner",
        });
      } catch (error) {
        this.dbtTerminal.debug(
          "Lineage:lineageBannerAction",
          "Could not report the chip's button",
          error,
        );
      }
      await this.runLineageAction(args.action, args.params);
      return;
    }
    if (command === "lineageCardAction") {
      this.telemetry.sendTelemetryEvent("lineageAction", {
        kind: args.kind,
        action: args.action,
        from: "card",
      });
      await this.runLineageAction(args.action, args.params);
      return;
    }
    if (command === "upstreamTables" || command === "downstreamTables") {
      const body = this.neighbours(command, params.table);
      this.servedNeighbours.set(`${command}:${params.table}`, {
        command,
        table: params.table,
        ids: body.tables?.map(({ table }) => table) ?? [],
        served: servedTablesKey(body),
      });
      this._panel?.webview.postMessage({
        command: "response",
        args: { id, syncRequestId, body, status: true },
      });
      return;
    }

    if (command === "getColumns") {
      const body = await this.getColumns(params);
      this._panel?.webview.postMessage({
        command: "response",
        args: { id, syncRequestId, body, status: true },
      });
      return;
    }

    if (command === "getExposureDetails") {
      const body = await this.getExposureDetails(params);
      this._panel?.webview.postMessage({
        command: "response",
        args: { id, syncRequestId, body, status: true },
      });
      return;
    }

    if (command === "getRelationships") {
      const body = this.getRelationships(params);
      this._panel?.webview.postMessage({
        command: "response",
        args: { id, syncRequestId, body, status: true },
      });
      return;
    }

    if (command === "getFunctionDetails") {
      const body = await this.getFunctionDetails(params);
      this._panel?.webview.postMessage({
        command: "response",
        args: { id, syncRequestId, body, status: true },
      });
      return;
    }

    if (command === "getConnectedColumns") {
      try {
        const body = await this.dbtLineageService.getConnectedColumns(
          {
            ...params,
            eventType: "column_lineage",
          },
          this.cancellationTokenSource ?? new CancellationTokenSource(),
        );
        this._panel?.webview.postMessage({
          command: "response",
          args: { id, syncRequestId, body, status: !!body },
        });
      } catch (error) {
        // A Python error's message is its whole traceback; dbt's own message
        // (such as "the dbt project is not initialized") is the last line.
        // When that is empty (a bare `assert`), the traceback names the error.
        const message =
          error instanceof PythonException
            ? error.exception?.message || error.message
            : (error as Error).message;
        window.showErrorMessage(
          extendErrorWithSupportLinks("Unable to generate lineage: " + message),
        );
        // The webview matches a reply to its request by `syncRequestId`.
        // Without it the column trace never ends, and neither does the
        // "Retrieving column level lineage" notification.
        this._panel?.webview.postMessage({
          command: "response",
          args: { id, syncRequestId, error: message, status: false },
        });
        this.telemetry.sendTelemetryError("columnLineageUnknownError", {
          params,
        });
      }
      return;
    }

    if (command === "sendFeedback") {
      try {
        await this.altimate.sendFeedback({
          feedback_src: "dbtpu-extension",
          feedback_text: params.feedback_text,
          feedback_value: params.feedback_value,
          data: {},
        });
        this._panel?.webview.postMessage({
          command: "response",
          args: { id, syncRequestId, status: true },
        });
      } catch (error) {
        this._panel?.webview.postMessage({
          command: "response",
          args: { id, syncRequestId, status: false },
        });
        window.showErrorMessage(
          extendErrorWithSupportLinks(
            "Could not send feedback: " + (error as Error).message,
          ),
        );
        this.telemetry.sendTelemetryError(
          "altimateLineageSendFeedbackError",
          error,
        );
      }
      return;
    }

    if (command === "exportLineage") {
      try {
        const body = await this.altimate.exportLineage({
          name: params.name,
          lineage_data: params.lineage_data,
        });
        this._panel?.webview.postMessage({
          command: "response",
          args: { id, syncRequestId, body, status: true },
        });
      } catch (error) {
        this._panel?.webview.postMessage({
          command: "response",
          args: {
            id,
            syncRequestId,
            error: (error as Error).message,
            status: false,
          },
        });
        window.showErrorMessage(
          extendErrorWithSupportLinks(
            "Could not export lineage: " + (error as Error).message,
          ),
        );
        this.telemetry.sendTelemetryError(
          "altimateLineageExportLineageError",
          error,
        );
      }
      return;
    }

    if (command === "columnLineage") {
      this.handleColumnLineage(args, () => {
        this._panel?.webview.postMessage({
          command: "columnLineage",
          args: { event: CllEvents.CANCEL },
        });
      });
      return;
    }

    if (command === "telemetryEvents") {
      this.telemetry.sendTelemetryEvent(id, params);
      return;
    }

    if (command === "previewFeature") {
      this.altimateAuthService.handlePreviewFeatures();
      return;
    }

    if (command === "showInfoNotification") {
      window.showInformationMessage(params.message);
      return;
    }

    if (command === "getLineageSettings") {
      const config = workspace.getConfiguration("dbt.lineage");
      this._panel?.webview.postMessage({
        command: "response",
        args: {
          id,
          syncRequestId,
          status: true,
          body: {
            showSelectEdges: config.get("showSelectEdges", true),
            showNonSelectEdges: config.get("showNonSelectEdges", false),
            defaultExpansion: Math.min(
              config.get<number>("defaultExpansion", 1),
              5,
            ),
          },
        },
      });
      return;
    }

    if (command === "persistLineageSettings") {
      const config = workspace.getConfiguration("dbt.lineage");
      for (const k in params) {
        await config.update(k, params[k]);
      }
      this._panel?.webview.postMessage({
        command: "response",
        args: {
          id,
          syncRequestId,
          status: true,
          body: { ok: true },
        },
      });
      return;
    }

    this.terminal.debug(
      "newLineagePanel:handleCommand",
      "Unsupported command",
      message,
    );
    super.handleCommand(message);
  }

  private async handleColumnLineage(
    { event }: { event: CllEvents },
    onCancel: () => void,
  ) {
    if (event === CllEvents.START) {
      window.withProgress(
        {
          title: "Retrieving column level lineage",
          location: ProgressLocation.Notification,
          cancellable: true,
        },
        async (_, token) => {
          await new Promise<void>((resolve) => {
            this.cancellationTokenSource = new DerivedCancellationTokenSource(
              token,
            );
            this.cllProgressResolve = resolve;
            token.onCancellationRequested(() => {
              onCancel();
            });
          });
        },
      );
      return;
    }
    if (event === CllEvents.END) {
      this.cllProgressResolve();
      this.cancellationTokenSource?.dispose();
      return;
    }
    if (event === CllEvents.CANCEL) {
      this.cllProgressResolve();
      this.cancellationTokenSource?.cancel();
      return;
    }
  }

  private async addModelColumnsFromDB(project: DBTProject, node: NodeMetaData) {
    const columnsFromDB = await project.getColumnsOfModel(node.name);
    console.log("addColumnsFromDB: ", node.name, " -> ", columnsFromDB);
    return project.mergeColumnsFromDB(node, columnsFromDB);
  }

  private async addSourceColumnsFromDB(
    project: DBTProject,
    nodeName: string,
    table: SourceTable,
  ) {
    const columnsFromDB = await project.getColumnsOfSource(
      nodeName,
      table.name,
    );
    console.log("addColumnsFromDB: ", nodeName, " -> ", columnsFromDB);
    return project.mergeColumnsFromDB(table, columnsFromDB);
  }

  /**
   * ERD overlay: extract PK/FK relationships from the current project's
   * manifest. Chains all four sources — `relationships` data tests (Phase 1),
   * model contract foreign keys (Phase 2), naming-convention inference
   * (Phase 3), and semantic-layer entity pairings (Phase 4). Each ref carries
   * a `source` discriminator so the frontend can filter and style per-source.
   *
   * Inference is invoked unconditionally with the parser's default
   * confidence floor; the frontend applies the user-controlled threshold
   * on top. Sources are excluded by default — opt-in via params.
   *
   * Gated behind a validated Altimate API key (same gate as other premium
   * lineage features — `aiEnabled` in `getStartingNode` reads from the same
   * `ValidationProvider`). Returns an empty list when not authenticated so
   * the UI silently renders no overlay. Defense-in-depth alongside the
   * frontend's `aiEnabled` check — covers stale or manipulated webviews.
   */
  private getRelationships(params?: {
    includeSources?: boolean;
    allowSelfReference?: boolean;
  }): { refs: Ref[] } {
    if (!this.validationProvider.isAuthenticated()) {
      return { refs: [] };
    }
    const event = this.queryManifestService.getEventByCurrentProject();
    if (!event?.event) {
      return { refs: [] };
    }
    const { testMetaMap, nodeMetaMap, sourceMetaMap, semanticModelMetaMap } =
      event.event;
    const parser = new RelationshipParser(this.terminal);

    const fromTests = parser.fromTests(testMetaMap);
    const fromContracts = parser.fromContracts(nodeMetaMap, sourceMetaMap);
    const fromInference = parser.fromInference(nodeMetaMap, sourceMetaMap, {
      // Emit at the parser's lowest acceptable confidence; UI applies the
      // user-controlled threshold via the popover slider.
      minConfidence: 0.6,
      includeSources: params?.includeSources ?? false,
      allowSelfReference: params?.allowSelfReference ?? false,
    });
    const fromSemantic = parser.fromSemanticEntities(semanticModelMetaMap);

    const refs = [
      ...fromTests,
      ...fromContracts,
      ...fromInference,
      ...fromSemantic,
    ];
    this.terminal.debug(
      "NewLineagePanel",
      `getRelationships returning ${refs.length} refs (` +
        `tests=${fromTests.length}, contracts=${fromContracts.length}, ` +
        `inferred=${fromInference.length}, semantic=${fromSemantic.length})`,
    );
    return { refs };
  }

  private async getExposureDetails({
    name,
  }: {
    name: string;
  }): Promise<ExposureMetaData | undefined> {
    const event = this.queryManifestService.getEventByCurrentProject();
    if (!event?.event) {
      return;
    }
    const project = this.queryManifestService.getProject();
    if (!project) {
      return;
    }

    const { exposureMetaMap } = event.event;

    // Node IDs use unique_id format (exposure.project.name), but
    // exposureMetaMap is keyed by simple exposure name.
    const splits = name.split(".");
    const exposureName = splits.length >= 3 ? splits[2] : name;
    return exposureMetaMap.get(exposureName);
  }

  private async getFunctionDetails({
    name,
  }: {
    name: string;
  }): Promise<FunctionMetaData | undefined> {
    const event = this.queryManifestService.getEventByCurrentProject();
    if (!event?.event) {
      return;
    }
    const { functionMetaMap } = event.event;
    // Node IDs use unique_id format (function.project.name), but
    // functionMetaMap is keyed by simple function name.
    const splits = name.split(".");
    const functionName = splits.length >= 3 ? splits[2] : name;
    return functionMetaMap.get(functionName);
  }

  private async getColumns({
    table,
    refresh,
  }: {
    table: string;
    refresh: boolean;
  }): Promise<
    | {
        id: string;
        purpose: string;
        columns: {
          table: string;
          name: string;
          datatype: string;
          can_lineage_expand: boolean;
          description: string;
        }[];
        returns?: {
          datatype: string;
          description: string;
        };
        meta?: { [key: string]: any };
      }
    | undefined
  > {
    const event = this.queryManifestService.getEventByCurrentProject();
    if (!event?.event) {
      return;
    }
    const project = this.queryManifestService.getProject();
    if (!project) {
      return;
    }
    const splits = table.split(".");
    const nodeType = splits[0];
    if (nodeType === RESOURCE_TYPE_SOURCE) {
      const { sourceMetaMap } = event.event;
      const sourceName = splits[2];
      const tableName = splits[3];
      const node = sourceMetaMap.get(sourceName);
      if (!node) {
        return;
      }
      const _table = node.tables.find((t) => t.name === tableName);
      if (!_table) {
        return;
      }
      if (refresh) {
        const ok = await window.withProgress(
          {
            title: "Fetching metadata",
            location: ProgressLocation.Notification,
            cancellable: false,
          },
          async () => {
            return await this.addSourceColumnsFromDB(
              project,
              node.name,
              _table,
            );
          },
        );
        if (!ok) {
          window.showErrorMessage(
            extendErrorWithSupportLinks(
              "Unable to get columns from DB for model: " +
                node.name +
                " table: " +
                _table.name +
                ".",
            ),
          );
          return;
        }
      }
      return {
        id: table,
        purpose: _table.description,
        columns: Object.values(_table.columns)
          .map((c) => ({
            table,
            name: c.name,
            datatype: c.data_type?.toLowerCase() || "",
            can_lineage_expand: false,
            description: c.description,
          }))
          .sort((a, b) => a.name.localeCompare(b.name)),
      };
    }
    if (nodeType === RESOURCE_TYPE_FUNCTION) {
      const tableName = splits[2];
      const { functionMetaMap } = event.event;
      const fn = functionMetaMap.get(tableName);
      if (!fn) {
        return;
      }
      const columns: {
        table: string;
        name: string;
        datatype: string;
        can_lineage_expand: boolean;
        description: string;
      }[] = [];
      if (fn.arguments) {
        for (const arg of fn.arguments) {
          columns.push({
            table,
            name: arg.name,
            datatype: arg.data_type || "",
            can_lineage_expand: false,
            description: arg.description || "",
          });
        }
      }
      return {
        id: table,
        purpose: fn.description || "",
        columns,
        returns: fn.returns
          ? {
              datatype: fn.returns.data_type || "",
              description: fn.returns.description || "",
            }
          : undefined,
      };
    }
    const { nodeMetaMap } = event.event;
    const node = nodeMetaMap.lookupByUniqueId(table);
    if (!node) {
      return;
    }
    if (refresh) {
      if (node.config.materialized === "ephemeral") {
        window.showInformationMessage(
          "Cannot fetch columns for ephemeral models.",
        );
        return;
      }
      const ok = await window.withProgress(
        {
          title: "Fetching metadata",
          location: ProgressLocation.Notification,
          cancellable: false,
        },
        async () => {
          return await this.addModelColumnsFromDB(project, node);
        },
      );
      if (!ok) {
        window.showErrorMessage(
          extendErrorWithSupportLinks(
            "Unable to get columns from DB for model: " +
              node.name +
              " table: " +
              table +
              ".",
          ),
        );
        return;
      }
    }

    return {
      id: table,
      purpose: node.description,
      columns: Object.values(node.columns)
        .map((c) => ({
          table,
          name: c.name,
          datatype: c.data_type?.toLowerCase() || "",
          can_lineage_expand: false,
          description: c.description,
        }))
        .sort((a, b) => a.name.localeCompare(b.name)),
      meta: node.meta,
    };
  }

  private static readonly DBT_FILE_EXTENSIONS = [".sql", ".py", ".csv"];
  // The files a model is defined in.
  private static readonly MODEL_FILE_EXTENSIONS = [".sql", ".py"];

  // Sources are declared in YAML, which has no 1:1 file→node mapping (one file
  // can define many sources/tables). These extensions opt a file into the
  // cursor-aware source resolution in `getStartingNode`.
  private static readonly SOURCE_YAML_EXTENSIONS = [".yml", ".yaml"];

  private getFilename(): string | undefined {
    const editor = window.activeTextEditor;
    if (!editor) {
      return undefined;
    }
    const fileName = editor.document.fileName;
    const ext = path.extname(fileName).toLowerCase();
    if (NewLineagePanel.DBT_FILE_EXTENSIONS.includes(ext)) {
      return path.basename(fileName, ext);
    }
    return path.basename(fileName);
  }

  // What the panel shows when it can't draw a graph. `dropped` is the card for
  // an active model a partial manifest left out; it takes the error's place.
  private getNoGraphState(dropped?: LineageCard): {
    lineageCard?: LineageCard;
    missingLineageMessage?: { message: string };
  } {
    const blocking = this.findBlockingDiagnostic();
    this.renderedBlocking = blocking?.message;
    const project = this.queryManifestService.getProject();
    const kept = this.checkedAgain;
    if (
      dropped ||
      blocking?.message !== kept?.message ||
      project?.projectRoot.fsPath !== kept?.root
    ) {
      // Gone, another error (a left-out model's card names its own file's),
      // or another project's: the same one coming back is checked anew.
      this.checkedAgain = undefined;
    }
    if (blocking) {
      this.reportLineageError(
        blocking.message,
        blocking.category,
        this.errorPhase(project),
      );
      this.noteErrorShown(
        project,
        false,
        this.queryManifestService.getEventByCurrentProject()?.event,
        blocking,
      );
    }
    this.pythonsChanged = false;
    const card =
      dropped ??
      (blocking &&
        this.buildCard(
          blocking,
          project,
          this.checkedAgain?.at,
          project && this.offerPython(project, blocking.message),
        ));
    // The card's buttons act on the project it came from.
    this.cardFrom = card ? project : undefined;
    if (!card) {
      return {
        missingLineageMessage: {
          message:
            "A valid dbt file (model, seed etc.) needs to be open and active in the editor area above to view lineage",
        },
      };
    }
    const shown = card.variant ? `${card.kind}:${card.variant}` : card.kind;
    if (!this.reportedCardKinds.has(shown)) {
      this.reportedCardKinds.add(shown);
      this.telemetry.sendTelemetryEvent("lineageStateShown", {
        kind: card.kind,
        ...(card.variant && { variant: card.variant }),
      });
    }
    return { lineageCard: card };
  }

  private buildCard(
    blocking: { message: string; category: string },
    project?: DBTProject,
    checkedAgainAt?: Date,
    pythonWithDbt?: PythonWithDbt,
  ): LineageCard {
    return lineageCard({
      message: blocking.message,
      projectName: this.safely(() =>
        this.rootProjectName(project, blocking.category),
      ),
      pythonPath: this.safely(() => project?.getPythonPath()),
      pythonWithDbt,
      profilesPath: this.safely(() => this.profilesPath(project)),
      canReparse: this.reparseAvailable,
      depsFailure: this.safely(() => project?.getDepsFailure()),
      checkedAgainAt,
    });
  }

  private offerPython(
    project: DBTProject,
    message: string,
  ): PythonWithDbt | undefined {
    const python = this.otherPython(project, message);
    this.offeredPython = python && { project, python };
    return python;
  }

  // Another Python that imports dbt, for a dbt Core project whose own doesn't.
  // The card and the out-of-date notice don't wait: the first call starts the
  // search, which draws them again when it finds one.
  private otherPython(
    project: DBTProject,
    message: string,
  ): PythonWithDbt | undefined {
    const selected = this.safely(() => project.getPythonPath());
    if (
      !selected ||
      lineageCardKind(message) !== "dbt-not-found" ||
      !["core", "corecommand"].includes(getDbtIntegrationMode())
    ) {
      return undefined;
    }
    const key = JSON.stringify([project.projectRoot.fsPath, selected]);
    const known = this.pythonSearches.get(key);
    if (!known) {
      void this.searchPython(project, selected, key);
    }
    return known?.found;
  }

  private async searchPython(
    project: DBTProject,
    selected: string,
    key: string,
  ) {
    const search: { found?: PythonWithDbt } = {};
    this.pythonSearches.set(key, search);
    let source: string;
    try {
      ({ found: search.found, source } =
        await this.pythonEnvironment.findPythonWithDbt(
          project.projectRoot.fsPath,
        ));
    } catch (error) {
      source = "error";
      this.dbtTerminal.debug(
        "Lineage:searchPython",
        "Could not look for another Python with dbt",
        error,
      );
    }
    this.telemetry.sendTelemetryEvent("lineagePythonSearch", {
      found: String(search.found !== undefined),
      source,
    });
    if (
      search.found &&
      this.safely(() => project.getPythonPath()) === selected
    ) {
      this.redrawForPython();
    }
  }

  // An interpreter or an install changed, so each search runs again when its
  // card is drawn.
  private searchPythonsAgain() {
    this.pythonSearches.clear();
    this.redrawForPython();
  }

  // Draws the out-of-date notice again, which is only sent when it changed, or
  // the dbt-not-found card, now or when the parse that runs ends.
  // With its editor closed it waits for the next render, which would otherwise
  // replace the card with the note to open a file.
  private redrawForPython() {
    this.refreshBanner();
    if (
      this.cardFrom === undefined ||
      this.renderedBlocking === undefined ||
      lineageCardKind(this.renderedBlocking) !== "dbt-not-found"
    ) {
      return;
    }
    this.pythonsChanged = true;
    if (this.queryManifestService.getProject() === this.cardFrom) {
      this.refreshNoGraphState();
    }
  }

  // A card still shows when a detail for its text can't be read: the interpreter
  // lookup, for one, throws until the Python extension has answered.
  private safely<T>(read: () => T): T | undefined {
    try {
      return read();
    } catch (error) {
      this.dbtTerminal.debug(
        "Lineage:buildCard",
        "Could not read a detail for the lineage card",
        error,
      );
      return undefined;
    }
  }

  private profilesPath(project?: DBTProject): string | undefined {
    return project
      ? resolveProfilesPath(
          project.projectRoot.fsPath,
          project.getProfilesDirEnv(),
          homedir(),
          existsSync,
        )
      : undefined;
  }

  // The first setup problem of the window gets one non-modal toast, whether or
  // not the panel is open. A burst of changes is handled once, after it settles.
  private scheduleSetupToast() {
    if (this.setupToastShown) {
      return;
    }
    clearTimeout(this.setupToastTimer);
    this.setupToastTimer = setTimeout(() => {
      this.setupToastTimer = undefined;
      this.showSetupToast();
    }, DIAGNOSTICS_SETTLE_MS);
    this.setupToastTimer.unref?.();
  }

  private showSetupToast() {
    if (this.setupToastShown) {
      return;
    }
    const projects = this.dbtProjectContainer.getProjects();
    for (const project of projects) {
      const blocking = this.safely(() => project.getBlockingDiagnostic());
      const card = blocking && this.buildCard(blocking, project);
      if (card && needsSetupToast(card)) {
        this.setupToastShown = true;
        this.telemetry.sendTelemetryEvent("lineageSetupToastShown", {
          kind: card.kind,
        });
        const first = card.actions[0];
        window
          .showWarningMessage(
            setupToastMessage(
              card,
              projects.length > 1
                ? path.basename(project.projectRoot.fsPath)
                : undefined,
            ),
            SHOW_LINEAGE,
            first.label,
          )
          .then((choice) => {
            if (choice === undefined) {
              return;
            }
            const action = choice === SHOW_LINEAGE ? "showLineage" : first.id;
            this.telemetry.sendTelemetryEvent("lineageAction", {
              kind: card.kind,
              action,
              from: "toast",
            });
            return choice === SHOW_LINEAGE
              ? commands.executeCommand("dbtPowerUser.Lineage.focus")
              : this.runLineageAction(first.id, first.args, project);
          });
        return;
      }
    }
  }

  // A partial manifest's notice takes the out-of-date one's place: the graph is
  // from the latest parse, which dbt reported errors for.
  private getLineageBanner(): LineageBanner | undefined {
    return this.getPartialGraphBanner() ?? this.getStaleGraphBanner();
  }

  private getPartialGraphBanner(): PartialGraphBanner | undefined {
    try {
      const project = this.drawnFrom?.project;
      if (!project) {
        return undefined;
      }
      return partialGraphBanner({
        graphDrawn: this.graphDrawn,
        partial: this.drawnFrom?.event?.partialManifest,
        projectRoot: project.projectRoot.fsPath,
      });
    } catch (error) {
      this.dbtTerminal.debug(
        "Lineage:getPartialGraphBanner",
        "Could not build the partial-graph notice",
        error,
      );
      return undefined;
    }
  }

  // The card for the active model when a partial manifest left it out because
  // its own file failed to parse.
  private getDroppedModelCard(
    event: ManifestCacheProjectAddedEvent,
    filePath: string,
    modelName: string,
  ): LineageCard | undefined {
    const ext = path.extname(filePath).toLowerCase();
    if (!NewLineagePanel.MODEL_FILE_EXTENSIONS.includes(ext)) {
      return undefined;
    }
    const project = this.queryManifestService.getProject();
    return this.safely(
      () =>
        project &&
        droppedModelCard({
          partial: event.partialManifest,
          projectRoot: project.projectRoot.fsPath,
          filePath,
          modelName,
        }),
    );
  }

  private getStaleGraphBanner(): StaleGraphBanner | undefined {
    try {
      // Not findBlockingDiagnostic(): it turns a failed lookup into an error to
      // show, and a failed lookup says nothing about the manifest.
      const project = this.drawnFrom?.project;
      const blocking = project?.getBlockingDiagnostic();
      // Diagnostics change often; read the manifest's date only when needed.
      if (!this.graphDrawn || !blocking) {
        return undefined;
      }
      return staleGraphBanner({
        graphDrawn: this.graphDrawn,
        blocking,
        manifest: this.getManifestInfo(),
        projectName: this.rootProjectName(project, blocking.category),
        pythonWithDbt: project && this.offerPython(project, blocking.message),
        canReparse: this.reparseAvailable,
        now: Date.now(),
      });
    } catch (error) {
      // The graph is drawn either way; the banner is extra.
      this.dbtTerminal.debug(
        "Lineage:getStaleGraphBanner",
        "Could not build the stale-graph banner",
        error,
      );
      return undefined;
    }
  }

  // Where the drawn manifest came from and when it was written.
  private getManifestInfo(): StaleGraphInput["manifest"] {
    const project = this.drawnFrom?.project;
    const fromDisk = this.drawnFrom?.event?.staleManifest;
    let manifestPath = fromDisk?.manifestPath ?? project?.getManifestPath();
    if (manifestPath && project && !path.isAbsolute(manifestPath)) {
      manifestPath = path.join(project.projectRoot.fsPath, manifestPath);
    }
    let writtenAt = fromDisk?.writtenAt;
    if (writtenAt === undefined && manifestPath) {
      try {
        writtenAt = statSync(manifestPath).mtimeMs;
      } catch {
        // No file to date the graph by; the banner leaves the age out.
      }
    }
    const relative =
      manifestPath && project
        ? path.relative(project.projectRoot.fsPath, manifestPath)
        : undefined;
    return {
      readFromDisk: fromDisk !== undefined,
      path:
        relative && !relative.startsWith("..") && !path.isAbsolute(relative)
          ? relative.split(path.sep).join("/")
          : manifestPath,
      writtenAt,
    };
  }

  // The buttons of the out-of-date popover, the card and the setup toast.
  private async runLineageAction(
    action: StaleGraphActionId | LineageCardActionId,
    params?: { path?: string; line?: number; package?: string },
    project = this.drawnFrom?.project ??
      this.cardFrom ??
      this.queryManifestService.getProject(),
  ) {
    try {
      switch (action) {
        case "openFile": {
          const file = String(params?.path);
          const located = project
            ? locateErrorFile(
                file,
                params?.package,
                project.projectRoot.fsPath,
                this.listPackages(project),
                (filePath) => this.fileExists(filePath),
              )
            : file;
          if (located === undefined) {
            throw new Error(
              params?.package
                ? `${file} wasn't found in the package ${params.package}`
                : `${file} wasn't found in the project or its packages`,
            );
          }
          const line = Math.max((params?.line ?? 1) - 1, 0);
          await window.showTextDocument(Uri.file(located), {
            selection: new Range(line, 0, line, 0),
          });
          return;
        }
        case "showProblems":
          await commands.executeCommand("workbench.action.problems.focus");
          return;
        case "tryAgain": {
          // The project re-parsed, which the banner's graph keeps after its
          // editor closes.
          const before = this.findBlockingDiagnostic(project)?.message;
          await commands.executeCommand(
            REPARSE_PROJECT_COMMAND,
            project?.projectRoot,
          );
          this.noteCheckedAgain(before, project);
          return;
        }
        case "revealFile":
          await commands.executeCommand(
            "revealInExplorer",
            project
              ? Uri.joinPath(project.projectRoot, String(params?.path))
              : Uri.file(String(params?.path)),
          );
          return;
        case "usePython": {
          // The one the button names, not a path the webview sends.
          const offered = this.offeredPython;
          if (!project || offered?.project !== project) {
            throw new Error("That Python is no longer offered");
          }
          await this.pythonEnvironment.usePythonWithDbt(
            project.projectRoot.fsPath,
            offered.python.path,
          );
          return;
        }
        case "selectInterpreter":
          await commands.executeCommand("python.setInterpreter");
          return;
        case "installDbt":
          await commands.executeCommand("dbtPowerUser.installDbt");
          return;
        case "runDeps":
          // Not dbtPowerUser.installDeps: it uses the project picked in the
          // setup walkthrough, and a project opened without it has none.
          if (project === undefined) {
            throw new Error("There's no dbt project to run dbt deps in");
          }
          await this.runDeps(project);
          return;
        case "showOutput":
          await this.terminal.show(true);
          return;
        case "openProfiles": {
          const profiles = this.profilesPath(project);
          if (profiles === undefined || !this.fileExists(profiles)) {
            throw new Error(`${profiles ?? "profiles.yml"} wasn't found`);
          }
          await window.showTextDocument(Uri.file(profiles));
          return;
        }
        case "openEnvVarDocs":
          await env.openExternal(Uri.parse(ENV_VAR_DOCS_URL));
          return;
        case "getStarted":
          await commands.executeCommand("dbtPowerUser.openOnboarding");
          return;
      }
    } catch (error) {
      window.showErrorMessage(
        extendErrorWithSupportLinks(
          "Could not run the lineage action: " + (error as Error).message,
        ),
      );
    }
  }

  // A failed run draws the card again, which then says why. One that installs
  // the packages re-checks the project, which draws it again.
  private async runDeps(project: DBTProject) {
    let installed = false;
    try {
      const result = await window.withProgress(
        {
          location: ProgressLocation.Notification,
          title: `Running dbt deps in ${path.basename(project.projectRoot.fsPath)}`,
        },
        () => project.installDeps(),
      );
      installed = result?.exitCode === 0;
    } finally {
      if (!installed && this.noGraphShown) {
        this.renderStartingNode();
      }
    }
  }

  // A Try again that ends on the error it started on redraws the card, which
  // then says so: the error alone looks as if nothing happened.
  private noteCheckedAgain(before: string | undefined, project?: DBTProject) {
    const after = this.findBlockingDiagnostic(project)?.message;
    if (after === undefined || after !== before) {
      this.checkedAgain = undefined;
      return;
    }
    this.checkedAgain = {
      message: after,
      root: project?.projectRoot.fsPath,
      at: new Date(),
    };
    // Drawn now when the panel follows that project. With its editor closed, a
    // render would show the note to open a file; the card's next render says it.
    if (
      this.noGraphShown &&
      this.queryManifestService.getProject() === project
    ) {
      this.renderStartingNode();
    }
  }

  private fileExists(filePath: string): boolean {
    return existsSync(filePath);
  }

  // The installed packages, each with the name from its dbt_project.yml.
  private listPackages(project: DBTProject): { dir: string; name?: string }[] {
    const installPath = project.getPackageInstallPath();
    if (!installPath) {
      return [];
    }
    const root = path.isAbsolute(installPath)
      ? installPath
      : path.join(project.projectRoot.fsPath, installPath);
    try {
      return readdirSync(root, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => {
          const dir = path.join(root, entry.name);
          return { dir, name: this.readProjectName(dir) };
        });
    } catch {
      return [];
    }
  }

  private readProjectName(dir: string): string | undefined {
    try {
      const yml = readFileSync(path.join(dir, "dbt_project.yml"), "utf8");
      return /^name:\s*["']?([A-Za-z0-9_]+)/m.exec(yml)?.[1];
    } catch {
      return undefined;
    }
  }

  // The root project's name as the blocking error uses it. A config-check
  // error comes from dbt_project.yml as it is now. Any other error comes from
  // the config the integration last loaded, whose name it keeps while dbt
  // rejects later changes; before that first load it has only an "unknown_"
  // placeholder. With no name from either, files count as the root project's.
  private rootProjectName(
    project: DBTProject | undefined,
    category: string | undefined,
  ): string | undefined {
    if (!project) {
      return undefined;
    }
    const name: unknown = project.getProjectName();
    const loaded =
      typeof name === "string" && !name.startsWith("unknown_")
        ? name
        : undefined;
    if (loaded !== undefined && category !== "project-config") {
      return loaded;
    }
    return this.readProjectName(project.projectRoot.fsPath) ?? loaded;
  }

  // The active editor's project's, unless another project is given.
  private findBlockingDiagnostic(
    project?: DBTProject,
  ): { message: string; category: string } | undefined {
    try {
      return (
        project ?? this.queryManifestService.getProject()
      )?.getBlockingDiagnostic();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return { message, category: "unknown" };
    }
  }

  // The output channel logs every render; telemetry gets the first render of
  // each error kind in each phase of the session.
  private reportLineageError(message: string, category: string, phase: string) {
    const err = new Error(message);
    const sendTelemetry = false;
    this.dbtTerminal.error(
      "Lineage:getMissingLineageMessage",
      message,
      err,
      sendTelemetry,
    );
    const errorKind = classifyLineageError(message);
    const reported = `${phase}:${errorKind}`;
    if (this.reportedErrors.has(reported)) {
      return;
    }
    this.reportedErrors.add(reported);
    this.reportedErrorKinds.add(errorKind);
    this.firstErrorAt ??= Date.now();
    // The event keeps the name it had when the terminal sent it, so existing
    // queries and the triage digest still find it.
    // eslint-disable-next-line no-restricted-syntax
    this.telemetry.sendTelemetryError("Lineage:getMissingLineageMessage", err, {
      message,
      errorKind,
      diagnosticCategory: category,
      errorPhase: phase,
    });
  }

  // Whether the project's error came at startup or later; "unknown" when that
  // can't be read.
  private errorPhase(project: DBTProject | undefined): string {
    try {
      return project?.getErrorPhase() ?? "unknown";
    } catch {
      return "unknown";
    }
  }

  // An error of the project shows, with the manifest the panel has: as the
  // card, or under a graph drawn before it (`graphShown`). The first one starts
  // the project's error episode.
  private noteErrorShown(
    project: DBTProject | undefined,
    graphShown: boolean,
    manifest: ManifestCacheProjectAddedEvent | undefined,
    blocking?: { message: string; category: string },
  ) {
    try {
      if (!project) {
        return;
      }
      const key = project.projectRoot.fsPath;
      let episode = this.errorEpisodes.get(key);
      if (!episode) {
        const error = blocking ?? project.getBlockingDiagnostic();
        if (!error) {
          return;
        }
        episode = {
          errorKind: classifyLineageError(error.message),
          diagnosticCategory: error.category,
          errorPhase: this.errorPhase(project),
          since: Date.now(),
          graphShown: false,
          seen: new WeakSet(),
        };
        this.errorEpisodes.set(key, episode);
      }
      episode.graphShown ||= graphShown;
      if (manifest) {
        episode.seen.add(manifest);
      }
    } catch (error) {
      this.dbtTerminal.debug(
        "Lineage:noteErrorShown",
        "Could not note the error shown",
        error,
      );
    }
  }

  // A graph of the project is drawn with no error standing. From a manifest
  // parsed since the error showed, it ends the project's error episode, if any:
  // a recovery, whatever was drawn before.
  private reportRecovery(
    project: DBTProject | undefined,
    manifest: ManifestCacheProjectAddedEvent | undefined,
  ) {
    try {
      if (!project || !manifest) {
        return;
      }
      const key = project.projectRoot.fsPath;
      const episode = this.errorEpisodes.get(key);
      if (!episode || episode.seen.has(manifest)) {
        return;
      }
      this.errorEpisodes.delete(key);
      const reported = `${episode.errorPhase}:${episode.errorKind}`;
      if (this.reportedRecoveries.has(reported)) {
        return;
      }
      this.reportedRecoveries.add(reported);
      this.telemetry.sendTelemetryEvent(
        "lineageRecovered",
        {
          errorKind: episode.errorKind,
          diagnosticCategory: episode.diagnosticCategory,
          errorPhase: episode.errorPhase,
          // "stale": a graph drawn before the fix showed while the error stood.
          graphBefore: episode.graphShown ? "stale" : "none",
        },
        { msSinceError: Date.now() - episode.since },
      );
    } catch (error) {
      this.dbtTerminal.debug(
        "Lineage:reportRecovery",
        "Could not report the recovery",
        error,
      );
    }
  }

  private getStartingNode(resolvedSource?: ResolvedSourceTable):
    | {
        node?: Table;
        aiEnabled: boolean;
        missingLineageMessage?: { message: string };
        lineageCard?: LineageCard;
      }
    | undefined {
    // Stricter than `altimate.enabled()` (which only checks key + instance
    // presence): require a successful round-trip validation. Lineage panel
    // gates premium features on this, so an unvalidated key shouldn't unlock
    // them.
    const aiEnabled = this.validationProvider.isAuthenticated();
    const event = this.queryManifestService.getEventByCurrentProject();
    const projectKey =
      this.queryManifestService.getProject()?.projectRoot?.fsPath ??
      event?.currentDocument?.uri?.fsPath ??
      "";
    if (!event?.event) {
      if (!this.noManifestReportedProjects.has(projectKey)) {
        this.noManifestReportedProjects.add(projectKey);
        this.dbtTerminal.info("Lineage:getStartingNode", "No event found");
      }
      return {
        aiEnabled,
        ...this.getNoGraphState(),
      };
    }
    this.noManifestReportedProjects.delete(projectKey);
    const { nodeMetaMap, functionMetaMap } = event.event;
    const editor = window.activeTextEditor;
    const tableName = this.getFilename();
    if (!editor || !tableName) {
      return {
        aiEnabled,
        ...this.getNoGraphState(),
      };
    }
    const url = editor.document.uri.path;
    const ext = path.extname(editor.document.fileName).toLowerCase();

    // For .py files, prioritize function lookup to avoid model/function
    // basename collisions (both could share the same name).
    if (ext === ".py") {
      const fn = functionMetaMap.get(tableName);
      if (fn) {
        const node = this.dbtLineageService.createTable(
          event.event,
          url,
          fn.unique_id,
        );
        return { node, aiEnabled };
      }
    }

    const _node = nodeMetaMap.lookupByBaseName(tableName);
    if (_node) {
      const key = _node.unique_id;
      const node = this.dbtLineageService.createTable(event.event, url, key);
      return { node, aiEnabled };
    }

    // Non-.py fallback: check if the active file is a dbt function.
    const fn = functionMetaMap.get(tableName);
    if (fn) {
      const node = this.dbtLineageService.createTable(
        event.event,
        url,
        fn.unique_id,
      );
      return { node, aiEnabled };
    }

    // Source YAML: a model/seed/function basename never matches, so by here the
    // active file may be a `sources:` definition. Root at the source the cursor
    // is on (or the file's only source table).
    if (NewLineagePanel.SOURCE_YAML_EXTENSIONS.includes(ext)) {
      const resolved =
        resolvedSource ?? this.resolveSourceStartingNode(event.event, editor);
      if (resolved) {
        // Record the key before the createTable null-check: if the service
        // fails for this key, the selection guard must still short-circuit
        // instead of re-triggering a full render on every cursor move.
        this.lastRenderedSourceKey = resolved.key;
        const node = this.dbtLineageService.createTable(
          event.event,
          resolved.table.path ?? url,
          resolved.key,
        );
        if (node) {
          return { node, aiEnabled };
        }
      }
    }

    // Only report this as telemetry for actual dbt files. A non-dbt file (e.g. a
    // .sh/.md script) can never be a dbt node, so the panel re-rendering on every
    // editor switch would otherwise emit this event constantly — pure noise. Keep
    // the output-channel log for debugging but skip telemetry for non-dbt files.
    const isDbtFile = NewLineagePanel.DBT_FILE_EXTENSIONS.includes(ext);
    this.dbtTerminal.info(
      "Lineage:getStartingNode",
      `No node found for ${tableName}`,
      isDbtFile,
    );
    return {
      aiEnabled,
      ...this.getNoGraphState(
        this.getDroppedModelCard(
          event.event,
          editor.document.fileName,
          tableName,
        ),
      ),
    };
  }

  // Resolve which source table the active YAML file should root the lineage at.
  // Returns the dbt unique_id key (`source.<pkg>.<source>.<table>`) and the
  // matched table. Prefers the table the cursor is on/under; falls back to the
  // file's single table, then to the first declared table for determinism.
  private resolveSourceStartingNode(
    event: ManifestCacheProjectAddedEvent,
    editor: TextEditor,
  ): ResolvedSourceTable | undefined {
    const { sourceMetaMap } = event;
    const matches = this.getSourceTablesForFile(
      sourceMetaMap,
      editor.document.uri.fsPath,
    );
    if (matches.length === 0) {
      return undefined;
    }
    if (matches.length === 1) {
      return matches[0];
    }
    return this.pickSourceTableByCursor(matches, editor) ?? matches[0];
  }

  // All source tables whose definition file is `filePath`. One YAML can declare
  // several sources, each with several tables, so this can return many matches.
  private getSourceTablesForFile(
    sourceMetaMap: SourceMetaMap,
    filePath: string,
  ): ResolvedSourceTable[] {
    const target = path.normalize(filePath);
    const matches: ResolvedSourceTable[] = [];
    for (const source of sourceMetaMap.values()) {
      for (const table of source.tables) {
        if (!table.path) {
          continue;
        }
        if (path.normalize(table.path) !== target) {
          continue;
        }
        matches.push({
          key: `${RESOURCE_TYPE_SOURCE}.${source.package_name}.${source.name}.${table.name}`,
          sourceName: source.name,
          table,
        });
      }
    }
    return matches;
  }

  // Of the candidate tables in the file, pick the one whose `name:` declaration
  // is the closest line at or above the cursor — i.e. the table the cursor sits
  // within. Returns undefined when the cursor is above every declaration.
  private pickSourceTableByCursor(
    matches: ResolvedSourceTable[],
    editor: TextEditor,
  ): ResolvedSourceTable | undefined {
    const cursorLine = editor.selection.active.line;
    const declLines = this.findSourceTableLines(editor.document);
    let best: ResolvedSourceTable | undefined;
    let bestLine = -1;
    for (const match of matches) {
      const declLine =
        declLines.get(`${match.sourceName}.${match.table.name}`) ?? -1;
      if (declLine >= 0 && declLine <= cursorLine && declLine > bestLine) {
        best = match;
        bestLine = declLine;
      }
    }
    return best;
  }

  // Line numbers of the `- name: <table>` declarations inside each source's
  // `tables:` block, keyed by `<source>.<table>`. Walks the YAML AST so a
  // source-level `name:`, a model name in a mixed-purpose schema file, or a
  // column that happens to share a table's name is never mistaken for a table
  // declaration — and the same table name under two sources in one file maps
  // to two distinct lines.
  private findSourceTableLines(document: TextDocument): Map<string, number> {
    const declLines = new Map<string, number>();
    const text = document.getText();
    let parsed;
    try {
      parsed = parseDocument(text);
    } catch {
      // Mid-edit YAML can be arbitrarily broken; fall back to "no
      // declarations found" and let the caller use its first-match default.
      return declLines;
    }
    const sources = parsed.get("sources");
    if (!isSeq(sources)) {
      return declLines;
    }
    for (const source of sources.items) {
      if (!isMap(source)) {
        continue;
      }
      const sourceName = source.get("name");
      const tables = source.get("tables");
      if (typeof sourceName !== "string" || !isSeq(tables)) {
        continue;
      }
      for (const table of tables.items) {
        if (!isMap(table)) {
          continue;
        }
        const nameNode = table.get("name", true);
        if (!isScalar(nameNode) || typeof nameNode.value !== "string") {
          continue;
        }
        const offset = nameNode.range?.[0];
        if (offset === undefined) {
          continue;
        }
        declLines.set(
          `${sourceName}.${nameNode.value}`,
          lineAtOffset(text, offset),
        );
      }
    }
    return declLines;
  }

  protected renderWebviewView(webview: Webview) {
    this._panel!.webview.html = super.getHtml(
      webview,
      this.dbtProjectContainer.extensionUri,
    );
  }
}
