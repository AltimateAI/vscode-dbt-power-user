import { CommandProcessExecutionFactory } from "@altimateai/dbt-integration";
import { inject } from "inversify";
import { dirname, join } from "path";
import {
  ConfigurationTarget,
  Disposable,
  ProgressLocation,
  TextEditor,
  Uri,
  window,
  workspace,
} from "vscode";
import {
  addPip,
  ensureWorkspaceVenv,
  isExternallyManagedError,
  PipRunner,
  probePipInstallTarget,
  runPipInstall,
} from "../commands/pipInstall";
import { DBTProjectContainer } from "../dbt_client/dbtProjectContainer";
import { PythonEnvironment } from "../dbt_client/pythonEnvironment";
import { TelemetryService } from "../telemetry";
import { DbtDocumentFormattingEditProvider } from "./dbtDocumentFormattingEditProvider";

const toError = (err: unknown): Error =>
  err instanceof Error ? err : new Error(String(err));

// Surfaces a one-time "install sqlfmt" prompt when the user first looks at a
// `sql` or `jinja-sql` file in a dbt project workspace and sqlfmt isn't
// available. Production telemetry showed ~31 machines repeatedly hitting
// `formatDbtModelApplyDiffError` with "sqlfmt not found" (~7.5 events per
// machine per day) because the format provider only surfaces the install
// hint when the user actually runs the format command. This pre-empts that:
// users learn about the missing dependency before they hit Format and can
// install it in one click.
export class SqlFmtAvailabilityNotifier implements Disposable {
  // Persisted in globalState so "Don't ask again" survives reboots and
  // applies across workspaces (the user has made a deliberate choice about
  // their machine, not just this folder).
  private static readonly DISMISSED_KEY = "dbt.sqlfmt.notification.dismissed";

  private static readonly PACKAGE = "shandy-sqlfmt[jinjafmt]";
  private static readonly INSTALL = "Install sqlfmt";
  private static readonly CREATE_VENV = "Create virtual environment";
  private static readonly FORCE = "Install anyway";
  private static readonly DONT_ASK_AGAIN = "Don't ask again";

  private notifiedThisSession = false;
  private disposables: Disposable[] = [];

  constructor(
    private dbtProjectContainer: DBTProjectContainer,
    private formattingProvider: DbtDocumentFormattingEditProvider,
    @inject(PythonEnvironment)
    private pythonEnvironment: PythonEnvironment,
    private commandProcessExecutionFactory: CommandProcessExecutionFactory,
    private telemetry: TelemetryService,
  ) {
    this.disposables.push(
      window.onDidChangeActiveTextEditor((editor) => this.maybeNotify(editor)),
    );
    // Handle the "single sql file open at activation" case. The notifier is
    // constructed before `DBTPowerUserExtension.activate()` finishes its
    // `initializeDBTProjects()` chain, so `getProjects()` is empty at this
    // point and the first maybeNotify short-circuits. Re-fire when a project's
    // manifest first becomes available — `notifiedThisSession` latch makes
    // subsequent manifest-changed events no-ops.
    this.disposables.push(
      this.dbtProjectContainer.onManifestChanged(() =>
        this.maybeNotify(window.activeTextEditor),
      ),
    );
    void this.maybeNotify(window.activeTextEditor);
  }

  dispose() {
    while (this.disposables.length) {
      const x = this.disposables.pop();
      if (x) {
        x.dispose();
      }
    }
  }

  private async maybeNotify(editor: TextEditor | undefined): Promise<void> {
    if (this.notifiedThisSession) {
      return;
    }
    if (!editor) {
      return;
    }
    const langId = editor.document.languageId;
    if (langId !== "jinja-sql" && langId !== "sql") {
      return;
    }
    // Only notify users who actually have a dbt project loaded. A sql/jinja-sql
    // editor outside any registered dbt project isn't our target — they may
    // have power-user installed for other features and never intend to use the
    // format command.
    if (this.dbtProjectContainer.getProjects().length === 0) {
      return;
    }
    if (
      this.dbtProjectContainer.getFromGlobalState(
        SqlFmtAvailabilityNotifier.DISMISSED_KEY,
      )
    ) {
      // Honor the prior "Don't ask again". Latch the in-memory flag so we
      // don't re-check globalState on every editor change.
      this.notifiedThisSession = true;
      return;
    }

    // Latch synchronously, before the await, so concurrent maybeNotify calls
    // (e.g. onManifestChanged + onDidChangeActiveTextEditor firing in the same
    // tick) can't both pass the guard above and double-prompt. Also covers the
    // "user installs sqlfmt mid-session" case the same way the old placement
    // did — once per session, not per editor change.
    this.notifiedThisSession = true;
    const sqlFmtPath = await this.formattingProvider.resolveSqlFmtPath(
      editor.document.uri,
    );
    if (sqlFmtPath) {
      return;
    }

    await this.showInstallPrompt(editor.document.uri);
  }

  private async showInstallPrompt(resource: Uri): Promise<void> {
    const choice = await window.showInformationMessage(
      "Install sqlfmt to enable dbt model formatting (Format Document on .sql files).",
      SqlFmtAvailabilityNotifier.INSTALL,
      SqlFmtAvailabilityNotifier.DONT_ASK_AGAIN,
    );
    if (choice === SqlFmtAvailabilityNotifier.INSTALL) {
      await this.installSqlFmt(resource);
    } else if (choice === SqlFmtAvailabilityNotifier.DONT_ASK_AGAIN) {
      this.dbtProjectContainer.setToGlobalState(
        SqlFmtAvailabilityNotifier.DISMISSED_KEY,
        true,
      );
    }
    // `undefined` means the user dismissed via Esc/X — leave globalState
    // alone so they get one more chance next session.
  }

  // Installs `shandy-sqlfmt[jinjafmt]` into the workspace python environment
  // and invalidates the format provider's cached path. Mirrors `installDbtCore`
  // in `walkthroughCommands.ts`: check first whether pip can install into the
  // interpreter (uv makes virtual environments without pip, PEP 668 ones
  // refuse), progress notification, bare-verb success telemetry, `*Error`
  // failure telemetry, error toast on failure.
  private async installSqlFmt(resource: Uri): Promise<void> {
    // No interpreter to run pip with: dbt Fusion without the Python extension,
    // or no interpreter selected. Spawning "" fails with a Node argument error.
    const pythonPath = this.pythonEnvironment.pythonPath;
    if (!pythonPath) {
      await this.pythonEnvironment.promptForInterpreter(
        this.pythonEnvironment.pythonExtensionAvailable
          ? "Installing sqlfmt needs a Python interpreter, and none is selected. Select one to install sqlfmt into it."
          : "Installing sqlfmt needs a Python interpreter, and the Python extension, which selects one, is not installed. Install it, or set dbt.dbtPythonPathOverride to an interpreter.",
      );
      return;
    }
    const installTarget = await probePipInstallTarget(
      this.pipRunner,
      pythonPath,
    );
    const telemetryProps = {
      platform: process.platform,
      pythonPath,
      pythonVersion: this.pythonEnvironment.pythonVersion ?? "unknown",
      installTarget,
    };
    this.telemetry.sendTelemetryEvent("installSqlFmt", telemetryProps);
    if (installTarget === "externallyManaged" || installTarget === "noPip") {
      await this.offerVenvInstall(
        resource,
        pythonPath,
        installTarget,
        telemetryProps,
      );
      return;
    }
    const error = await this.tryInstall(
      "installSqlFmtError",
      telemetryProps,
      async () => {
        if (installTarget === "venvWithoutPip") {
          await addPip(this.pipRunner, pythonPath);
        }
        await this.pipInstall(pythonPath);
      },
    );
    if (!error) {
      return;
    }
    // PEP 668, on an interpreter the probe got no answer from.
    if (isExternallyManagedError(error.message)) {
      await this.offerVenvInstall(
        resource,
        pythonPath,
        "externallyManaged",
        telemetryProps,
      );
      return;
    }
    this.showInstallError(error);
  }

  private get pipRunner(): PipRunner {
    return {
      commandProcessExecutionFactory: this.commandProcessExecutionFactory,
      pythonEnvironment: this.pythonEnvironment,
    };
  }

  private pipInstall(pythonPath: string, ...flags: string[]): Promise<void> {
    return runPipInstall(this.pipRunner, pythonPath, [
      "-m",
      "pip",
      "install",
      SqlFmtAvailabilityNotifier.PACKAGE,
      ...flags,
    ]);
  }

  private async tryInstall(
    errorEvent: string,
    telemetryProps: Record<string, string>,
    install: () => Promise<void>,
  ): Promise<Error | undefined> {
    let error: Error | undefined;
    await window.withProgress(
      {
        title: "Installing sqlfmt...",
        location: ProgressLocation.Notification,
        cancellable: false,
      },
      async () => {
        try {
          await install();
          this.formattingProvider.invalidateSqlFmtPathCache();
        } catch (err) {
          error = toError(err);
          this.telemetry.sendTelemetryError(errorEvent, err, telemetryProps);
        }
      },
    );
    return error;
  }

  // For an interpreter pip can't install into. The virtual environment does not
  // become the interpreter, which has to stay the one that runs dbt: only
  // `dbt.sqlFmtPath` is pointed at the sqlfmt inside it.
  private async offerVenvInstall(
    resource: Uri,
    pythonPath: string,
    reason: "externallyManaged" | "noPip",
    telemetryProps: Record<string, string>,
  ): Promise<void> {
    const answer = await window.showErrorMessage(
      `sqlfmt can't be installed into the selected Python interpreter (${pythonPath}): ` +
        (reason === "noPip"
          ? "it has no pip. "
          : "it is externally managed (PEP 668). ") +
        "Install it into a virtual environment in this workspace instead? " +
        this.manualInstallHint(),
      SqlFmtAvailabilityNotifier.CREATE_VENV,
      ...(reason === "noPip" ? [] : [SqlFmtAvailabilityNotifier.FORCE]),
    );
    if (answer === SqlFmtAvailabilityNotifier.CREATE_VENV) {
      await this.installIntoVenv(resource, pythonPath, telemetryProps);
    } else if (answer === SqlFmtAvailabilityNotifier.FORCE) {
      const error = await this.tryInstall(
        "installSqlFmtBreakSystemPackagesError",
        telemetryProps,
        () => this.pipInstall(pythonPath, "--break-system-packages"),
      );
      if (error) {
        this.showInstallError(error);
      }
    }
  }

  private async installIntoVenv(
    resource: Uri,
    pythonPath: string,
    telemetryProps: Record<string, string>,
  ): Promise<void> {
    const folder =
      workspace.getWorkspaceFolder(resource) ?? workspace.workspaceFolders?.[0];
    if (!folder) {
      window.showErrorMessage(
        "Cannot create a virtual environment: no workspace folder is open. " +
          this.manualInstallHint(),
      );
      return;
    }
    const workspacePath = folder.uri.fsPath;
    let sqlFmtPath = "";
    const error = await this.tryInstall(
      "installSqlFmtVenvError",
      telemetryProps,
      async () => {
        const venvPython = await ensureWorkspaceVenv(
          this.pipRunner,
          pythonPath,
          workspacePath,
        );
        await runPipInstall(
          this.pipRunner,
          venvPython,
          ["-m", "pip", "install", SqlFmtAvailabilityNotifier.PACKAGE],
          workspacePath,
        );
        sqlFmtPath = join(
          dirname(venvPython),
          process.platform === "win32" ? "sqlfmt.exe" : "sqlfmt",
        );
      },
    );
    if (error) {
      this.showInstallError(error);
      return;
    }
    try {
      await workspace
        .getConfiguration("dbt", folder.uri)
        .update("sqlFmtPath", sqlFmtPath, ConfigurationTarget.WorkspaceFolder);
    } catch (err) {
      this.telemetry.sendTelemetryError(
        "installSqlFmtSettingError",
        err,
        telemetryProps,
      );
      window.showErrorMessage(
        `sqlfmt was installed, but the dbt.sqlFmtPath setting could not be saved: ${toError(err).message}\nSet it to ${sqlFmtPath} yourself.`,
      );
    }
  }

  private manualInstallHint(): string {
    return `To install it yourself, run: uv tool install "${SqlFmtAvailabilityNotifier.PACKAGE}" (or pipx install "${SqlFmtAvailabilityNotifier.PACKAGE}").`;
  }

  private showInstallError(error: Error): void {
    window.showErrorMessage(
      `Could not install sqlfmt: ${error.message}\n${this.manualInstallHint()}`,
    );
  }
}
