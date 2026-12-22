import { DBTTerminal, EnvironmentVariables } from "@altimateai/dbt-integration";
import { execFile } from "child_process";
import { existsSync, realpathSync, statSync } from "fs";
import { inject } from "inversify";
import { homedir } from "os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "path";
import {
  commands,
  ConfigurationTarget,
  Disposable,
  Event,
  EventEmitter,
  extensions,
  Terminal,
  Uri,
  window,
  workspace,
  WorkspaceFolder,
} from "vscode";

/**
 * What a Python error adds in a window held in dbt Core mode with a dbt
 * Fusion binary found. Where nothing speaks against dbt Fusion, it offers
 * dbt Fusion, which runs without the Python that is missing. Otherwise it
 * gives the hold's reason: dbt Fusion would fail on the window as well, or
 * dbt Core worked here recently.
 */
export interface HeldNote {
  /** Offered with Use dbt Fusion: "dbt Fusion 2.0.12 (~/.local/bin/dbt)". */
  fusion?: string;
  /** Why the window was held, when dbt Fusion is not offered. */
  reason?: string;
  /** Records the answer to the error that carried it, and uses dbt Fusion when chosen. */
  answered(answer: "useFusion" | "fixPython" | "dismissed"): Promise<void>;
}

export const USE_DBT_FUSION = "Use dbt Fusion";

/**
 * A Python error's message with what `note` adds: "…, or use dbt Fusion
 * 2.0.12 (…), which …", or the hold's reason after it.
 */
export function withHeldNote(message: string, note?: HeldNote): string {
  if (note?.fusion) {
    return `${message.replace(/\.$/, "")}, or use ${note.fusion}, which is on your path and runs without Python.`;
  }
  return note?.reason ? `${message} ${note.reason}` : message;
}

/** The Use dbt Fusion button, where `note` offers dbt Fusion. */
export function fusionButton(note?: HeldNote): string[] {
  return note?.fusion ? [USE_DBT_FUSION] : [];
}

/** The button the user chose, as `HeldNote.answered` takes it. */
export function heldNoteAnswer(
  answer: string | undefined,
): "useFusion" | "fixPython" | "dismissed" {
  return answer === USE_DBT_FUSION
    ? "useFusion"
    : answer !== undefined
      ? "fixPython"
      : "dismissed";
}

export enum PythonInterpreterPromptAnswer {
  SELECT = "Select Python interpreter",
  DETECT = "Detect from terminal",
  OPEN_SETTING = "Open setting",
  INSTALL = "Install Python extension",
  RELOAD = "Reload window",
  KEEP_FALLBACK = "Keep using it",
  SELECT_ANOTHER = "Select another",
}

/**
 * Normalize a user-supplied `dbt.dbtPythonPathOverride`: trim whitespace, strip
 * one matching pair of surrounding quotes, and expand a leading `~` to the
 * home directory. Invalid values are still rejected by the caller.
 */
export function normalizeInterpreterOverride(value: string): string {
  let normalized = String(value ?? "").trim();
  if (normalized.length >= 2) {
    const quote = normalized[0];
    if ((quote === '"' || quote === "'") && normalized.endsWith(quote)) {
      normalized = normalized.slice(1, -1);
    }
  }
  if (normalized === "~") {
    return homedir();
  }
  if (normalized.startsWith("~/") || normalized.startsWith("~\\")) {
    return join(homedir(), normalized.slice(2));
  }
  return normalized;
}

/** Where a Python that imports dbt was found, in the order the places are tried. */
type FallbackSource =
  | "remembered"
  | "defaultInterpreterPath"
  | "projectVenv"
  | "workspaceVenv"
  | "known"
  | "path";

/** An interpreter used in place of a selected one that doesn't exist. */
interface InterpreterFallback {
  missing: string;
  path: string;
  source: FallbackSource;
  dbtVersion: string;
}

/** A Python that imports dbt, to use in place of a selected one that doesn't. */
export interface PythonWithDbt {
  path: string;
  /** The folder of the virtual or conda environment it is in. */
  environment?: string;
  /** "3.12" */
  pythonVersion?: string;
  dbtVersion: string;
}

/** What `findPythonWithDbt` found. */
export interface PythonWithDbtSearch {
  found?: PythonWithDbt;
  /** Where; "selected" when the selected interpreter imports dbt by now. */
  source: FallbackSource | "selected" | "none";
}

const VENV_DIRECTORIES = [".venv", "venv", "env"];
const FALLBACK_PROBE_TIMEOUT_MS = 10_000;
// Fails unless dbt imports; prints Python's version, the interpreter's own path
// and dbt's version.
const FALLBACK_PROBE =
  "import sys, dbt.version; print('%d.%d' % sys.version_info[:2]); print(sys.executable); print(dbt.version.__version__)";

/** A path rather than a command the PATH resolves (`python3`). */
export function isInterpreterPath(value: string): boolean {
  return isAbsolute(value) || /[\\/]/.test(value);
}

function venvInterpreters(directory: string): string[] {
  return VENV_DIRECTORIES.map((venv) =>
    process.platform === "win32"
      ? join(directory, venv, "Scripts", "python.exe")
      : join(directory, venv, "bin", "python"),
  ).filter((interpreter) => existsSync(interpreter));
}

function isInside(path: string, directory: string): boolean {
  const rest = relative(directory, path);
  // A leading `..` segment, not a name that starts with `..` (`..tools`).
  return rest !== "" && !/^\.\.(?:[\\/]|$)/.test(rest) && !isAbsolute(rest);
}

/** `value` with either separator as `/`, no trailing separator, and case
 * folded on Windows and macOS, whose default filesystems ignore it. */
export function comparablePath(value: string): string {
  const normalized = value.replace(/[\\/]+/g, "/");
  const trimmed =
    normalized.length > 1 && normalized.endsWith("/")
      ? normalized.slice(0, -1)
      : normalized;
  return process.platform === "win32" || process.platform === "darwin"
    ? trimmed.toLowerCase()
    : trimmed;
}

/**
 * Whether `path` is `folder` or inside it, on a separator boundary. Compared
 * as dbt-integration compares a project root with the folder an environment
 * change is for, so both restart the same projects.
 */
export function isInFolder(path: string, folder: string): boolean {
  const root = comparablePath(path);
  const scope = comparablePath(folder);
  return (
    root === scope || root.startsWith(scope.endsWith("/") ? scope : `${scope}/`)
  );
}

function realPath(path: string): string {
  try {
    return comparablePath(realpathSync.native(path));
  } catch {
    return comparablePath(resolve(path));
  }
}

/**
 * Whether two paths name one interpreter: the same file in the same folder,
 * links resolved (`python` and `python3` of one environment). The file alone
 * doesn't tell: a virtual environment links to the Python that made it.
 */
function isSameInterpreter(a: string, b: string): boolean {
  return (
    realPath(dirname(a)) === realPath(dirname(b)) && realPath(a) === realPath(b)
  );
}

/** The folder name of the virtual or conda environment `interpreter` is in. */
function environmentName(interpreter: string): string | undefined {
  const directory = dirname(interpreter);
  const root = /^(?:bin|scripts)$/i.test(basename(directory))
    ? dirname(directory)
    : directory;
  return ["pyvenv.cfg", "conda-meta"].some((marker) =>
    existsSync(join(root, marker)),
  )
    ? basename(root)
    : undefined;
}

type EnvFrom = "process" | "integrated" | "dotenv";
interface EnvVarsResult {
  vars: EnvironmentVariables;
  sources: Record<string, EnvFrom>;
}
interface PythonExecutionDetails {
  /** The interpreter selected for `resource` (a workspace folder), or for the
   * window without one. */
  getPythonPath: (resource?: Uri) => string;
  onDidChangeExecutionDetails: Event<Uri | undefined>;
  getEnvVars: (workspaceFolder?: WorkspaceFolder) => EnvVarsResult;
}

export class PythonEnvironment {
  private executionDetails?: PythonExecutionDetails;
  // The activation in progress, shared by everyone who waits for it.
  private initialization?: Promise<void>;
  private disposables: Disposable[] = [];
  public allPythonPaths: { path: string; pathType: string }[] = [];
  public isPython3: boolean = true;
  private _pythonVersion?: string;
  // The interpreter `_pythonVersion` was read for.
  private pythonVersionInterpreter?: string;
  private _pythonExtensionAvailable = false;
  // Interpreters already reported missing this session: every dbt project in the
  // workspace fails on the same one, and the user should see one prompt.
  private reportedMissingInterpreters = new Set<string>();
  /**
   * What a held window's missing-interpreter error adds (`HeldNote`), asked
   * when the error is shown: by the installation check or by a project that
   * failed to start on the same interpreter, whichever reports it first.
   */
  heldNotes?: () => HeldNote | undefined;
  /** Told when the missing-interpreter error is shown, once per interpreter. */
  interpreterNotFoundShown?: (interpreterPath: string) => void;
  // Used while the selected interpreter doesn't exist, for this window only.
  private fallback?: InterpreterFallback;
  private fallbackOutcomeReported = false;
  private fallbackNoticesShown = new Set<string>();
  private ignoredOverridesReported = new Set<string>();
  /** The interpreter dbt Core last worked with, in any window. */
  rememberedInterpreter?: () => string | undefined;
  // Fires once a change of interpreter has been resolved, fallback included.
  private readonly interpreterChanges = new EventEmitter<Uri | undefined>();
  // Changes are resolved in order, and only the latest is announced.
  private interpreterChangeResolved: Promise<void> = Promise.resolve();
  private interpreterChangeCount = 0;
  // Fires when a source of the environment variables changed: a `.env` file the
  // Python extension reads (with its workspace folder), or the
  // `terminal.integrated.env` settings.
  private readonly envVarChanges = new EventEmitter<Uri | undefined>();
  // The folder of each change listeners have not heard of yet (undefined: the
  // window's, or a resource in no folder).
  private pendingChangeFolders: (Uri | undefined)[] = [];

  constructor(
    @inject("DBTTerminal")
    private dbtTerminal: DBTTerminal,
  ) {
    this.disposables.push(
      this.interpreterChanges,
      this.envVarChanges,
      workspace.onDidChangeConfiguration((event) => {
        if (event.affectsConfiguration("terminal.integrated.env")) {
          this.envVarChanges.fire(undefined);
        }
      }),
    );
  }

  async dispose(): Promise<void> {
    while (this.disposables.length) {
      const x = this.disposables.pop();
      if (x) {
        x.dispose();
      }
    }
  }

  async printEnvVars(workspaceFolder?: WorkspaceFolder) {
    await this.dbtTerminal.show(true);
    if (!this.executionDetails) {
      throw new Error(
        "executionDetails is undefined, cannot retrieve environment variables",
      );
    }
    const { vars, sources } = this.executionDetails.getEnvVars(workspaceFolder);
    this.dbtTerminal.log("Printing environment variables...\r\n");
    for (const key in vars) {
      this.dbtTerminal.log(`${key}=${vars[key]}\t\tsource:${sources[key]}\r\n`);
    }
  }

  /** The window's interpreter: what runs for no particular project (dbt's
   * installation check, project discovery, the Get Started wizard). */
  public get pythonPath(): string {
    return this.interpreterFor(undefined);
  }

  /**
   * The interpreter for the dbt project at `projectRoot`: in a multi-root
   * workspace each folder selects its own. Resolved on every call, so a
   * change of selection applies at once. A project in no workspace folder
   * gets the window's.
   */
  public getPythonPath(projectRoot: string): string {
    return this.interpreterFor(
      workspace.getWorkspaceFolder(Uri.file(projectRoot)),
    );
  }

  /** `dbt.dbtPythonPathOverride` set for `folder` when it names a usable
   * interpreter, else the Python extension's interpreter for that folder. */
  private interpreterFor(folder: WorkspaceFolder | undefined): string {
    const configuredOverride = this.getResolvedConfigValue(
      "dbtPythonPathOverride",
      folder,
    );
    const override = configuredOverride
      ? normalizeInterpreterOverride(configuredOverride)
      : "";
    if (override && this.isUsableInterpreterOverride(override)) {
      return override;
    }
    const selected = this.executionDetails!.getPythonPath(folder?.uri);
    const fallback =
      this.fallback?.missing === selected ? this.fallback.path : selected;
    if (override) {
      // Self-heal already-poisoned configs: a value persisted by an earlier
      // buggy terminal probe (e.g. a leaked command-echo fragment) would
      // otherwise poison every dbt/pip invocation as "Command not found".
      // Ignore it and fall back to normal detection. sendTelemetry=true so we
      // can watch recovery across the affected machines, once per value: this
      // runs on every read of the interpreter.
      if (!this.ignoredOverridesReported.has(override)) {
        this.ignoredOverridesReported.add(override);
        this.dbtTerminal.warn(
          "pythonEnvironment:pythonPath",
          `Ignoring invalid dbtPythonPathOverride (not a usable interpreter): ${override}`,
          true,
        );
        this.notifyInvalidOverride(override, fallback);
      }
    }
    return fallback;
  }

  private notifyInvalidOverride(override: string, fallback: string): void {
    const message = `dbt.dbtPythonPathOverride points to ${override}, which isn't a usable interpreter`;
    void window
      .showWarningMessage(
        fallback
          ? `${message}; using ${fallback} instead.`
          : `${message}. No fallback interpreter is available.`,
        PythonInterpreterPromptAnswer.OPEN_SETTING,
        ...(fallback ? [PythonInterpreterPromptAnswer.SELECT] : []),
      )
      .then((answer) => {
        if (answer === PythonInterpreterPromptAnswer.OPEN_SETTING) {
          commands.executeCommand(
            "workbench.action.openSettings",
            "dbt.dbtPythonPathOverride",
          );
        } else if (answer === PythonInterpreterPromptAnswer.SELECT) {
          commands.executeCommand("python.setInterpreter");
        }
      });
  }

  /** Whether `pythonPath` is `dbt.dbtPythonPathOverride` rather than the
   * Python extension's interpreter. */
  public get pythonPathFromOverride(): boolean {
    const configured = this.getResolvedConfigValue("dbtPythonPathOverride");
    const override = configured ? normalizeInterpreterOverride(configured) : "";
    return Boolean(override) && this.isUsableInterpreterOverride(override);
  }

  /**
   * Whether a user-supplied dbtPythonPathOverride is something we can actually
   * invoke. Two valid shapes:
   *  - a bare command resolved via PATH ("python", "python3", "python3.11")
   *  - a filesystem path that resolves to a regular file
   * Anything else (shell noise, a leaked probe fragment) is rejected so it can
   * never be used as the interpreter.
   */
  private isUsableInterpreterOverride(value: string): boolean {
    if (!isAbsolute(value) && !/[\\/]/.test(value)) {
      return value !== "." && value !== ".." && /^[\w.+-]+$/.test(value);
    }
    try {
      return statSync(value).isFile();
    } catch {
      return false;
    }
  }

  /**
   * Tells the user the interpreter doesn't exist (a deleted or moved virtual
   * environment, or a command that isn't on the PATH) and offers a way to pick
   * another, once per interpreter, with what `heldNotes` adds in a held
   * window. Picking one fires `onPythonEnvironmentChanged`, which
   * re-initializes the projects.
   */
  async showInterpreterNotFound(interpreterPath: string): Promise<void> {
    if (this.reportedMissingInterpreters.has(interpreterPath)) {
      return;
    }
    this.reportedMissingInterpreters.add(interpreterPath);
    this.interpreterNotFoundShown?.(interpreterPath);
    const held = this.heldNotes?.();
    // An override wins over the Python extension's selection, so only editing
    // the setting helps. A folder of a multi-root workspace can set its own.
    if (
      this.executionDetails !== undefined &&
      [undefined, ...(workspace.workspaceFolders ?? [])].some((folder) => {
        const configured = this.getResolvedConfigValue(
          "dbtPythonPathOverride",
          folder,
        );
        return (
          Boolean(configured) &&
          normalizeInterpreterOverride(configured) === interpreterPath
        );
      })
    ) {
      const answer = await window.showErrorMessage(
        withHeldNote(
          `The Python interpreter ${interpreterPath} set in dbt.dbtPythonPathOverride was not found. Change the setting to an interpreter that exists.`,
          held,
        ),
        PythonInterpreterPromptAnswer.OPEN_SETTING,
        ...fusionButton(held),
      );
      await held?.answered(heldNoteAnswer(answer));
      if (answer === PythonInterpreterPromptAnswer.OPEN_SETTING) {
        commands.executeCommand(
          "workbench.action.openSettings",
          "dbt.dbtPythonPathOverride",
        );
      }
      return;
    }
    await this.promptForInterpreter(
      this._pythonExtensionAvailable
        ? `The selected Python interpreter ${interpreterPath} was not found. It may have been moved or deleted. Select another interpreter to use dbt.`
        : `The Python interpreter ${interpreterPath} was not found, and the Python extension, which selects interpreters, is not installed. Install it, or set dbt.dbtPythonPathOverride to an interpreter that exists.`,
      held,
    );
  }

  /**
   * Shows `message` with the ways to get an interpreter. With the Python
   * extension: its picker, or detection from the terminal. Without it the
   * picker (`python.setInterpreter`) does not exist, so: install the
   * extension, or open `dbt.dbtPythonPathOverride`. And what `held` adds in
   * a held window.
   */
  async promptForInterpreter(message: string, held?: HeldNote): Promise<void> {
    const text = withHeldNote(message, held);
    const useFusion = fusionButton(held);
    if (!this._pythonExtensionAvailable) {
      const answer = await window.showErrorMessage(
        text,
        PythonInterpreterPromptAnswer.INSTALL,
        PythonInterpreterPromptAnswer.OPEN_SETTING,
        ...useFusion,
      );
      await held?.answered(heldNoteAnswer(answer));
      if (answer === PythonInterpreterPromptAnswer.INSTALL) {
        await this.installPythonExtension();
      } else if (answer === PythonInterpreterPromptAnswer.OPEN_SETTING) {
        commands.executeCommand(
          "workbench.action.openSettings",
          "dbt.dbtPythonPathOverride",
        );
      }
      return;
    }
    const answer = await window.showErrorMessage(
      text,
      PythonInterpreterPromptAnswer.SELECT,
      PythonInterpreterPromptAnswer.DETECT,
      ...useFusion,
    );
    await held?.answered(heldNoteAnswer(answer));
    if (answer === PythonInterpreterPromptAnswer.SELECT) {
      commands.executeCommand("python.setInterpreter");
    } else if (answer === PythonInterpreterPromptAnswer.DETECT) {
      commands.executeCommand("dbtPowerUser.detectPythonFromTerminal");
    }
  }

  /**
   * Installs the Python extension, then offers to reload the window: the
   * extension is only picked up on activation.
   */
  async installPythonExtension(): Promise<void> {
    await commands.executeCommand(
      "workbench.extensions.installExtension",
      "ms-python.python",
    );
    const reload = await window.showInformationMessage(
      "The Python extension is installed. Reload the window to select an interpreter.",
      PythonInterpreterPromptAnswer.RELOAD,
    );
    if (reload === PythonInterpreterPromptAnswer.RELOAD) {
      commands.executeCommand("workbench.action.reloadWindow");
    }
  }

  public get pythonVersion(): string | undefined {
    return this._pythonVersion;
  }

  /** The cached Python version when it was read for `interpreter`, else undefined. */
  public pythonVersionOf(interpreter: string): string | undefined {
    return interpreter === this.pythonVersionInterpreter
      ? this._pythonVersion
      : undefined;
  }

  /**
   * Whether the Python extension is installed and active. Without it there
   * is no interpreter unless `dbt.dbtPythonPathOverride` names one; dbt
   * Fusion and the dbt Cloud CLI don't need one.
   */
  public get pythonExtensionAvailable(): boolean {
    return this._pythonExtensionAvailable;
  }

  /** Re-fetch the Python version from the Python extension (call after interpreter change) */
  public async refreshPythonVersion(): Promise<void> {
    try {
      const extension = extensions.getExtension("ms-python.python");
      if (!extension?.isActive) {
        return;
      }
      const api = extension.exports;
      const pythonPath = this.pythonPath;
      const envDetails =
        await api.environment.getEnvironmentDetails(pythonPath);
      this._pythonVersion = envDetails?.version?.join(".");
      this.pythonVersionInterpreter = pythonPath;
      this.isPython3 = envDetails?.version?.[0] === "3";
    } catch (e) {
      this.dbtTerminal.debug(
        "pythonEnvironment:refreshPythonVersion",
        "Failed to refresh Python version; keeping previous values",
        e,
      );
    }
  }

  public get environmentVariables(): EnvironmentVariables {
    return this.getEnvironmentVariables();
  }

  public getEnvironmentVariables(
    workspaceFolder?: WorkspaceFolder,
  ): EnvironmentVariables {
    if (!this.executionDetails) {
      throw new Error(
        "executionDetails is undefined, cannot retrieve environment variables",
      );
    }
    return this.executionDetails.getEnvVars(workspaceFolder).vars;
  }

  /** Fires after a change of interpreter has been resolved, so a listener
   * reading `pythonPath` gets the interpreter now in use, fallback included.
   * Carries the workspace folder whose interpreter changed, or undefined when
   * the change is the window's or concerns every folder. */
  public get onPythonEnvironmentChanged(): Event<Uri | undefined> {
    return this.interpreterChanges.event;
  }

  /** Fires when the environment variables dbt gets may have changed: a `.env`
   * file, with its workspace folder, or the `terminal.integrated.env` settings,
   * with none. */
  public get onEnvironmentVariablesChanged(): Event<Uri | undefined> {
    return this.envVarChanges.event;
  }

  /**
   * Activates the Python extension and reads the interpreter from it, once,
   * finding a fallback when that interpreter doesn't exist. Callers that
   * arrive while that is running (the dbt installation check and the Get
   * Started wizard both start during activation) wait for the same
   * activation instead of starting another one.
   */
  async initialize(): Promise<void> {
    if (
      this.initialization === undefined &&
      this.executionDetails === undefined
    ) {
      this.initialization = this.activatePythonExtension()
        .then(async (details) => {
          this.executionDetails = details;
          this.disposables.push(
            details.onDidChangeExecutionDetails((resource) =>
              this.interpreterChanged(resource),
            ),
          );
          await this.resolveInterpreter();
          // A change that arrived while resolving is part of the start: wait
          // for it too, so callers never read an unresolved selection.
          await this.interpreterChangeResolved;
        })
        .finally(() => {
          this.initialization = undefined;
        });
    }
    await this.initialization;
  }

  /** A change that arrives while an earlier one is still resolving supersedes
   * it: listeners hear once, after the latest selection is resolved, for the
   * folder every change since they last heard was for, else for all. */
  private interpreterChanged(resource: Uri | undefined): void {
    const change = ++this.interpreterChangeCount;
    this.pendingChangeFolders.push(
      resource ? workspace.getWorkspaceFolder(resource)?.uri : undefined,
    );
    this.interpreterChangeResolved = this.interpreterChangeResolved
      .then(() => this.resolveInterpreter())
      .then(() => {
        if (change === this.interpreterChangeCount) {
          this.interpreterChanges.fire(this.takeChangedFolder());
        }
      })
      .catch((error) =>
        this.dbtTerminal.debug(
          "pythonEnvironment:interpreterChanged",
          "A listener failed on a change of interpreter",
          error,
        ),
      );
  }

  /** The one folder every pending change was for, else undefined: a
   * superseded change for another folder must not go unheard. */
  private takeChangedFolder(): Uri | undefined {
    const [first, ...rest] = this.pendingChangeFolders.splice(0);
    return first && rest.every((folder) => folder?.fsPath === first.fsPath)
      ? first
      : undefined;
  }

  /**
   * When the selected interpreter is a file that doesn't exist (a deleted or
   * moved virtual environment), uses one that can import dbt for this window
   * and says which. dbt Core runs from the interpreter; the other
   * integrations are left alone. Never rejects.
   */
  private async resolveInterpreter(): Promise<void> {
    try {
      const missing = this.missingSelectedInterpreter();
      if (missing === undefined) {
        this.fallback = undefined;
        return;
      }
      if (
        this.fallback?.missing === missing &&
        existsSync(this.fallback.path)
      ) {
        return;
      }
      const fallback = await this.findFallback(missing);
      // The selection changed while probing: the queued change resolves it.
      if (this.missingSelectedInterpreter() !== missing) {
        return;
      }
      this.fallback = fallback;
      this.reportFallbackOutcome(this.fallback);
      if (this.fallback) {
        // Not awaited: the notice waits on the user.
        this.showFallbackNotice(this.fallback).catch((error) =>
          this.dbtTerminal.debug(
            "pythonEnvironment:showFallbackNotice",
            "Could not show the fallback notice or apply its answer",
            error,
          ),
        );
      }
    } catch (error) {
      this.fallback = undefined;
      this.dbtTerminal.debug(
        "pythonEnvironment:resolveInterpreter",
        "Could not look for another Python interpreter",
        error,
      );
    }
  }

  /** The Python extension's interpreter, when it is in use for dbt Core and
   * names a file that doesn't exist. */
  private missingSelectedInterpreter(): string | undefined {
    const mode = workspace
      .getConfiguration("dbt")
      .get<string>("dbtIntegration", "core");
    if (mode !== "core" && mode !== "corecommand") {
      return undefined;
    }
    const configured = this.getResolvedConfigValue("dbtPythonPathOverride");
    const override = configured ? normalizeInterpreterOverride(configured) : "";
    if (override && this.isUsableInterpreterOverride(override)) {
      return undefined;
    }
    const selected = this.executionDetails?.getPythonPath();
    return selected && isInterpreterPath(selected) && !existsSync(selected)
      ? selected
      : undefined;
  }

  private async findFallback(
    missing: string,
  ): Promise<InterpreterFallback | undefined> {
    const first = await this.firstWithDbt(
      await this.fallbackCandidates(missing),
      this.getEnvironmentVariables(),
    );
    return first && { missing, ...first };
  }

  /** Probes every candidate at once; the first in order that imports dbt, and
   * isn't `selected`, wins. */
  private async firstWithDbt(
    candidates: { command: string; source: FallbackSource }[],
    env: EnvironmentVariables,
    selected?: string,
  ) {
    const probes = await Promise.all(
      candidates.map(({ command }) => this.probeInterpreter(command, env)),
    );
    const index = probes.findIndex(
      (probe) =>
        probe !== undefined &&
        (selected === undefined || !isSameInterpreter(probe.path, selected)),
    );
    return index === -1
      ? undefined
      : { source: candidates[index].source, ...probes[index]! };
  }

  /**
   * Looks for another Python that imports dbt, for the dbt project at
   * `projectRoot` whose selected interpreter doesn't: the one dbt Core last
   * worked with, then the places a fallback is looked for.
   */
  async findPythonWithDbt(projectRoot: string): Promise<PythonWithDbtSearch> {
    const folder = workspace.getWorkspaceFolder(Uri.file(projectRoot));
    if (!this._pythonExtensionAvailable && !this.overrideInUse(folder)) {
      // Nothing selects an interpreter, so there is no selection to switch.
      return { source: "none" };
    }
    const selected = this.getPythonPath(projectRoot);
    const env = this.getEnvironmentVariables(folder);
    const candidates = await this.fallbackCandidates(
      selected,
      this.rememberedInterpreter?.(),
      folder,
    );
    const [own, first] = await Promise.all([
      this.mayRun(selected) ? this.probeInterpreter(selected, env) : undefined,
      this.firstWithDbt(candidates, env, selected),
    ]);
    if (own) {
      // dbt was installed, or the selection changed, since the error.
      return { source: "selected" };
    }
    if (!first) {
      return { source: "none" };
    }
    const { source, ...python } = first;
    return {
      source,
      found: { ...python, environment: environmentName(python.path) },
    };
  }

  /**
   * Selects `path` for the dbt project at `projectRoot`, where its interpreter
   * is selected now: `dbt.dbtPythonPathOverride`, or the Python extension.
   * Throws, and selects nothing, when `path` can't import dbt any more.
   */
  async usePythonWithDbt(projectRoot: string, path: string): Promise<void> {
    const folder = workspace.getWorkspaceFolder(Uri.file(projectRoot));
    const env = this.getEnvironmentVariables(folder);
    if (!(await this.probeInterpreter(path, env))) {
      throw new Error(`${path} is gone, or dbt no longer loads in it`);
    }
    if (this.overrideInUse(folder)) {
      const config = workspace.getConfiguration("dbt", folder?.uri);
      const set = config.inspect<string>("dbtPythonPathOverride");
      const inFolder = set?.workspaceFolderValue !== undefined;
      await config.update(
        "dbtPythonPathOverride",
        path,
        inFolder
          ? ConfigurationTarget.WorkspaceFolder
          : set?.workspaceValue !== undefined
            ? ConfigurationTarget.Workspace
            : ConfigurationTarget.Global,
      );
      if (this._pythonExtensionAvailable) {
        // Only without the Python extension does the setting announce a change.
        this.interpreterChanged(inFolder ? folder?.uri : undefined);
      }
      return;
    }
    const environments =
      extensions.getExtension("ms-python.python")?.exports?.environments;
    if (!environments) {
      throw new Error("The Python extension is not available");
    }
    await environments.updateActiveEnvironmentPath(path, folder);
  }

  /** Whether `interpreter` imports dbt; one that may not be run doesn't. */
  async importsDbt(interpreter: string): Promise<boolean> {
    return (
      this.mayRun(interpreter) &&
      (await this.probeInterpreter(
        interpreter,
        this.getEnvironmentVariables(),
      )) !== undefined
    );
  }

  /** Whether `dbt.dbtPythonPathOverride` gives the interpreter for `folder`. */
  private overrideInUse(folder: WorkspaceFolder | undefined): boolean {
    const override = normalizeInterpreterOverride(
      this.getResolvedConfigValue("dbtPythonPathOverride", folder) ?? "",
    );
    return Boolean(override) && this.isUsableInterpreterOverride(override);
  }

  /** An interpreter inside the workspace is run only when the workspace is trusted. */
  private mayRun(command: string): boolean {
    return (
      workspace.isTrusted ||
      !(workspace.workspaceFolders ?? []).some((folder) =>
        isInside(command, folder.uri.fsPath),
      )
    );
  }

  /**
   * In order: `remembered`, the Python extension's default interpreter, a
   * virtual environment in a dbt project, then at a workspace root, an environment
   * the Python extension knows inside the workspace, and `python3`, then
   * `python`, on the PATH. An interpreter inside the workspace, wherever it
   * was named, is run only when the workspace is trusted.
   */
  private async fallbackCandidates(
    missing: string,
    remembered?: string,
    folder?: WorkspaceFolder,
  ): Promise<{ command: string; source: FallbackSource }[]> {
    const folders = (workspace.workspaceFolders ?? []).map(
      (folder) => folder.uri.fsPath,
    );
    const defaultInterpreter = this.defaultInterpreterPath(folder);
    const candidates: { command: string; source: FallbackSource }[] = [
      ...(remembered
        ? [{ command: remembered, source: "remembered" as const }]
        : []),
      ...(defaultInterpreter
        ? [
            {
              command: defaultInterpreter,
              source: "defaultInterpreterPath" as const,
            },
          ]
        : []),
      ...(workspace.isTrusted ? await this.workspaceCandidates(folders) : []),
      { command: "python3", source: "path" },
      { command: "python", source: "path" },
    ];
    return candidates.filter(
      ({ command }, index) =>
        command !== missing &&
        candidates.findIndex((other) => other.command === command) === index &&
        this.mayRun(command),
    );
  }

  /** `python.defaultInterpreterPath`, as `folder` sees it when one is given,
   * when it names an interpreter file that exists. */
  private defaultInterpreterPath(folder?: WorkspaceFolder): string | undefined {
    const value = this.substituteSettingsVariables(
      workspace
        .getConfiguration("python", folder?.uri)
        .get<string>("defaultInterpreterPath", ""),
      this.getEnvironmentVariables(folder),
      folder,
    );
    return value && isInterpreterPath(value) && existsSync(value)
      ? value
      : undefined;
  }

  /** Virtual environments in dbt projects, then at the workspace roots, then
   * the environments the Python extension knows inside the workspace. */
  private async workspaceCandidates(
    folders: string[],
  ): Promise<{ command: string; source: FallbackSource }[]> {
    const projectFiles = await workspace.findFiles(
      "**/dbt_project.yml",
      "**/{dbt_packages,node_modules,.venv,venv,env}/**",
      20,
    );
    const inProjects = projectFiles.flatMap((projectFile) =>
      venvInterpreters(dirname(projectFile.fsPath)),
    );
    const atRoots = folders.flatMap((folder) => venvInterpreters(folder));
    const known = this.allPythonPaths
      .map(({ path }) => path)
      .filter(
        (path) =>
          folders.some((folder) => isInside(path, folder)) && existsSync(path),
      );
    return [
      ...inProjects.map((command) => ({
        command,
        source: "projectVenv" as const,
      })),
      ...atRoots.map((command) => ({
        command,
        source: "workspaceVenv" as const,
      })),
      ...known.map((command) => ({ command, source: "known" as const })),
    ];
  }

  /** The interpreter's own path, its version and dbt's, if it can import dbt. */
  private probeInterpreter(
    command: string,
    env: EnvironmentVariables,
  ): Promise<Omit<PythonWithDbt, "environment"> | undefined> {
    return new Promise((resolve) => {
      execFile(
        command,
        ["-c", FALLBACK_PROBE],
        { env, timeout: FALLBACK_PROBE_TIMEOUT_MS, windowsHide: true },
        (error, stdout) => {
          const [dbtVersion, path, pythonVersion] = String(stdout)
            .trim()
            .split(/\r?\n/)
            .map((line) => line.trim())
            .reverse();
          resolve(
            !error && path && isAbsolute(path) && existsSync(path) && dbtVersion
              ? { path, pythonVersion, dbtVersion }
              : undefined,
          );
        },
      );
    });
  }

  /** Whether a fallback was found and where, once per window, with no path. */
  private reportFallbackOutcome(fallback?: InterpreterFallback): void {
    if (fallback) {
      this.dbtTerminal.info(
        "pythonEnvironment:fallback",
        `The selected Python interpreter ${fallback.missing} was not found; using ${fallback.path} (dbt ${fallback.dbtVersion})`,
        false,
      );
    }
    if (this.fallbackOutcomeReported) {
      return;
    }
    this.fallbackOutcomeReported = true;
    this.dbtTerminal.info(
      "pythonInterpreterFallback",
      fallback ? `found:${fallback.source}` : "none",
      true,
    );
  }

  /** Names the fallback, once per missing interpreter in a window. The
   * Python extension's selection changes only on "Keep using it". */
  private async showFallbackNotice(
    fallback: InterpreterFallback,
  ): Promise<void> {
    if (this.fallbackNoticesShown.has(fallback.missing)) {
      return;
    }
    this.fallbackNoticesShown.add(fallback.missing);
    const answer = await window.showInformationMessage(
      `The selected Python interpreter ${fallback.missing} was not found. dbt is using ${fallback.path} (dbt ${fallback.dbtVersion}) in this window.`,
      PythonInterpreterPromptAnswer.KEEP_FALLBACK,
      PythonInterpreterPromptAnswer.SELECT_ANOTHER,
    );
    if (answer === PythonInterpreterPromptAnswer.KEEP_FALLBACK) {
      await extensions
        .getExtension("ms-python.python")
        ?.exports?.environments?.updateActiveEnvironmentPath(fallback.path);
    } else if (answer === PythonInterpreterPromptAnswer.SELECT_ANOTHER) {
      commands.executeCommand("python.setInterpreter");
    }
  }

  getResolvedConfigValue(key: string, workspaceFolder?: WorkspaceFolder) {
    const value = workspace
      .getConfiguration("dbt", workspaceFolder?.uri)
      .get<string>(key, "");
    return this.substituteSettingsVariables(
      value,
      this.getEnvironmentVariables(workspaceFolder),
      workspaceFolder,
    );
  }

  private substituteSettingsVariables(
    value: any,
    vsCodeEnv: EnvironmentVariables,
    workspaceFolder?: WorkspaceFolder,
    sources?: Record<string, EnvFrom>,
  ): any {
    if (!value) {
      return value;
    }
    if (typeof value !== "string") {
      return value;
    }
    const regexVsCodeEnv = /\$\{env\:(.*?)\}/gm;
    let matchResult;
    while ((matchResult = regexVsCodeEnv.exec(value)) !== null) {
      // This is necessary to avoid infinite loops with zero-width matches
      if (matchResult.index === regexVsCodeEnv.lastIndex) {
        regexVsCodeEnv.lastIndex++;
      }
      if (vsCodeEnv[matchResult[1]] !== undefined) {
        value = value.replace(
          new RegExp(`\\\$\\\{env\\\:${matchResult[1]}\\\}`, "gm"),
          vsCodeEnv[matchResult[1]]!,
        );
        this.dbtTerminal.debug(
          "pythonEnvironment:substituteSettingsVariables",
          `Picking env var ${matchResult[1]} from ${sources?.[matchResult[1]]}`,
        );
      }
    }
    const resolvedFolder = workspaceFolder || workspace.workspaceFolders?.[0];
    if (resolvedFolder) {
      value = value.replace("${workspaceFolder}", resolvedFolder.uri.fsPath);
    }
    return value;
  }

  /**
   * Detect Python with dbt installed from the VS Code integrated terminal.
   * Uses shell integration API to execute a probe command in a real terminal
   * (which has the user's shell profile, venv activations, conda, etc.).
   * Returns undefined if no terminal with shell integration is available.
   */
  public async detectPythonFromShell(): Promise<string | undefined> {
    // Unique markers to reliably extract the path from noisy terminal output.
    const startMarker = "__DBT_DETECT_START__";
    const endMarker = "__DBT_DETECT_END__";
    // Emit each marker as two string literals joined at runtime by Python, so the
    // *contiguous* marker token never appears in the command text itself. Shell
    // integration echoes the command line into the same stream we read back; if a
    // literal marker were in the source, the marker search in executeInTerminal
    // would match the echo and extract a fragment of the probe code instead of the
    // real interpreter path. (That produced an invalid dbtPythonPathOverride like
    // `"); print(sys.executable); print("`.) The joined token only ever appears in
    // stdout.
    const asSplitLiteral = (marker: string, quote: string): string => {
      const mid = Math.ceil(marker.length / 2);
      return `${quote}${marker.slice(0, mid)}${quote} + ${quote}${marker.slice(
        mid,
      )}${quote}`;
    };
    // Build a platform-appropriate command string.
    // POSIX shells: outer single quotes, inner double quotes in Python code.
    // Windows/PowerShell: outer double quotes, inner single quotes in Python code.
    const isWindows = process.platform === "win32";
    const pyCode = (quote: string) =>
      `import sys; __import__(${quote}dbt${quote}); ` +
      `print(${asSplitLiteral(startMarker, quote)}); print(sys.executable); ` +
      `print(${asSplitLiteral(endMarker, quote)})`;
    const pyCodePosix = pyCode('"');
    const pyCodeWin = pyCode("'");
    const buildCmd = (pythonCmd: string) =>
      isWindows
        ? `${pythonCmd} -c "${pyCodeWin}"`
        : `${pythonCmd} -c '${pyCodePosix}'`;

    const terminal = this.findTerminalWithShellIntegration();
    if (!terminal?.shellIntegration) {
      this.dbtTerminal.debug(
        "pythonEnvironment:detectPythonFromShell",
        "No terminal with shell integration found",
      );
      return undefined;
    }

    this.dbtTerminal.debug(
      "pythonEnvironment:detectPythonFromShell",
      `Using terminal: ${terminal.name}`,
    );
    for (const pythonCmd of ["python3", "python"]) {
      const result = await this.executeInTerminal(
        terminal,
        buildCmd(pythonCmd),
        startMarker,
        endMarker,
      );
      if (result) {
        return result;
      }
    }

    return undefined;
  }

  private findTerminalWithShellIntegration(): Terminal | undefined {
    // Prefer the active terminal if it has shell integration
    const active = window.activeTerminal;
    if (active?.shellIntegration) {
      return active;
    }
    // Otherwise find any terminal with shell integration
    return window.terminals.find((t) => t.shellIntegration !== undefined);
  }

  private async executeInTerminal(
    terminal: Terminal,
    commandLine: string,
    startMarker: string,
    endMarker: string,
  ): Promise<string | undefined> {
    if (!terminal.shellIntegration) {
      return undefined;
    }
    const execution = terminal.shellIntegration.executeCommand(commandLine);
    // Race the stream read against a 10s timeout to avoid hanging indefinitely.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const output = await Promise.race([
      (async () => {
        let collected = "";
        for await (const data of execution.read()) {
          collected += data;
        }
        return collected;
      })(),
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), 10_000);
      }),
    ]).finally(() => {
      // Clear the timer when the read wins so it doesn't keep the event loop alive.
      if (timer) {
        clearTimeout(timer);
      }
    });
    if (output === undefined) {
      this.dbtTerminal.debug(
        "pythonEnvironment:executeInTerminal",
        `Timed out executing: ${commandLine}`,
      );
      return undefined;
    }
    // Strip ANSI/OSC escape codes and control characters
    const cleaned = output.replace(
      // eslint-disable-next-line no-control-regex
      /\x1B(?:\][^\x07\x1B]*(?:\x07|\x1B\\)|[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/g,
      "",
    );
    this.dbtTerminal.debug(
      "pythonEnvironment:executeInTerminal",
      `Terminal output (cleaned): ${cleaned.slice(0, 500)}`,
    );
    // Extract the path between our unique markers
    const startIdx = cleaned.indexOf(startMarker);
    const endIdx = cleaned.indexOf(endMarker);
    if (startIdx === -1 || endIdx === -1 || endIdx <= startIdx) {
      return undefined;
    }
    const between = cleaned.slice(startIdx + startMarker.length, endIdx).trim();
    if (between) {
      // Defense-in-depth: only accept an absolute path to an existing file, so
      // shell noise or a leaked command echo can never be persisted as the
      // interpreter (dbt.dbtPythonPathOverride).
      if (!isAbsolute(between) || !existsSync(between)) {
        this.dbtTerminal.debug(
          "pythonEnvironment:executeInTerminal",
          `Ignoring detected value that is not a valid interpreter path: ${between}`,
        );
        return undefined;
      }
      this.dbtTerminal.debug(
        "pythonEnvironment:executeInTerminal",
        `Detected Python with dbt at: ${between}`,
      );
      return between;
    }
    return undefined;
  }

  private async activatePythonExtension(): Promise<PythonExecutionDetails> {
    const extension = extensions.getExtension("ms-python.python");
    if (!extension) {
      this.dbtTerminal.debug(
        "pythonEnvironment:activatePythonExtension",
        "The Python extension is not installed; continuing without it",
      );
      return this.executionDetailsWithoutPythonExtension();
    }
    try {
      if (!extension.isActive) {
        await extension.activate();
      }
      await extension.exports.ready;
    } catch (error) {
      this.dbtTerminal.warn(
        "pythonEnvironment:activatePythonExtension",
        "The Python extension failed to activate; continuing without it",
        true,
        error,
      );
      return this.executionDetailsWithoutPythonExtension();
    }
    this._pythonExtensionAvailable = true;

    const api = extension.exports;
    // A `.env` file (`python.envFile`) changed.
    const envFileChanges = api.environments?.onDidEnvironmentVariablesChange;
    if (typeof envFileChanges === "function") {
      this.disposables.push(
        envFileChanges((event: { resource?: WorkspaceFolder }) =>
          this.envVarChanges.fire(event?.resource?.uri),
        ),
      );
    }
    this.allPythonPaths = await api.environment.getEnvironmentPaths();
    const pythonPath = api.settings.getExecutionDetails(workspace.workspaceFile)
      .execCommand[0];
    const envDetails = await api.environment.getEnvironmentDetails(pythonPath);
    this.isPython3 = envDetails?.version?.[0] === "3";
    this._pythonVersion = envDetails?.version?.join(".");
    this.pythonVersionInterpreter = pythonPath;

    return (this.executionDetails = {
      // A folder's own selection in a multi-root workspace; for the
      // workspace file, the Python extension answers with the first folder's.
      getPythonPath: (resource?: Uri) =>
        api.settings.getExecutionDetails(resource ?? workspace.workspaceFile)
          .execCommand[0],
      onDidChangeExecutionDetails: api.settings.onDidChangeExecutionDetails,
      getEnvVars: (workspaceFolder?: WorkspaceFolder) =>
        this.collectEnvVars(workspaceFolder, api),
    });
  }

  /**
   * Execution details when the Python extension is missing: the override
   * interpreter if one is set, otherwise none (an empty path), and the
   * process and integrated-terminal environment.
   */
  private executionDetailsWithoutPythonExtension(): PythonExecutionDetails {
    this._pythonExtensionAvailable = false;
    // Without the extension, `dbt.dbtPythonPathOverride` is the one way to
    // get an interpreter: a change to it re-runs detection and starts the
    // projects held for the missing interpreter, as a change of interpreter
    // in the extension would.
    const overrideChanges = new EventEmitter<Uri | undefined>();
    this.disposables.push(
      overrideChanges,
      workspace.onDidChangeConfiguration((event) => {
        if (event.affectsConfiguration("dbt.dbtPythonPathOverride")) {
          overrideChanges.fire(undefined);
        }
      }),
    );
    return (this.executionDetails = {
      getPythonPath: () => "",
      onDidChangeExecutionDetails: overrideChanges.event,
      getEnvVars: (workspaceFolder?: WorkspaceFolder) =>
        this.collectEnvVars(workspaceFolder),
    });
  }

  // There are 3 places from where we can get environments variables:
  // 1. process env    2. integrated terminal env    3. dot env file (from the Python extension, when it is installed)
  // Collecting env vars from all 3 places and merging them into one in the above order
  // While merging, also tagging the places from where the env var has come.
  private collectEnvVars(
    workspaceFolder: WorkspaceFolder | undefined,
    api?: {
      environments?: {
        getEnvironmentVariables: (
          folder: WorkspaceFolder,
        ) => Record<string, string | undefined>;
      };
    },
  ): EnvVarsResult {
    const envVars: EnvironmentVariables = {};
    const sources: Record<string, EnvFrom> = {};
    for (const key in process.env) {
      envVars[key] = process.env[key];
      sources[key] = "process";
    }
    try {
      const integratedEnv: Record<string, Record<string, string>> | undefined =
        workspace.getConfiguration("terminal").get("integrated.env");
      if (integratedEnv) {
        // parse vs code environment variables
        for (const prop in integratedEnv) {
          // Ignore any settings not supported by the terminal
          // We don't know which os is used in terminal unfortunately, so we just merge all of them.
          if (!["osx", "windows", "linux"].includes(prop)) {
            this.dbtTerminal.debug(
              "pythonEnvironment:envVars",
              "Loading env vars from config.terminal.integrated.env",
              "Ignoring invalid property " + prop,
            );
            continue;
          }
          this.dbtTerminal.debug(
            "pythonEnvironment:envVars",
            "Loading env vars from config.terminal.integrated.env",
            "Merging from " + prop,
            Object.keys(integratedEnv[prop]),
          );
          for (const key in integratedEnv[prop]) {
            envVars[key] = this.substituteSettingsVariables(
              integratedEnv[prop][key],
              process.env,
              workspaceFolder,
              sources,
            );
            sources[key] = "integrated";
          }
        }
      }
      if (api?.environments) {
        const workspacePath =
          workspaceFolder || workspace.workspaceFolders?.[0];
        if (workspacePath) {
          this.dbtTerminal.debug(
            "pythonEnvironment:envVars",
            `workspacePath:${workspacePath.uri.fsPath}`,
          );
          const workspaceEnv =
            api.environments.getEnvironmentVariables(workspacePath);
          this.dbtTerminal.debug(
            "pythonEnvironment:envVars",
            `workspaceEnv:${Object.keys(workspaceEnv)}`,
          );
          for (const key in workspaceEnv) {
            // env var from python extension also includes env var from process env
            // therefore only merging those env var, which are not present in process env
            // or whose value differ from process env
            if (!(key in envVars) || workspaceEnv[key] !== envVars[key]) {
              envVars[key] = workspaceEnv[key];
              sources[key] = "dotenv";
            }
          }
        }
      }
    } catch (e: any) {
      this.dbtTerminal.error(
        "getEnvVarsError",
        "Could not call environment api",
        e,
      );
    }

    return { vars: envVars, sources };
  }
}
