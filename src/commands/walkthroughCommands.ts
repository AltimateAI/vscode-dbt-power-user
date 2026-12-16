import {
  CommandProcessExecutionFactory,
  DBTTerminal,
} from "@altimateai/dbt-integration";
import { existsSync, rmSync } from "fs";
import { inject } from "inversify";
import { join } from "path";
import { gte } from "semver";
import {
  commands,
  ProgressLocation,
  QuickPickItem,
  window,
  workspace,
} from "vscode";
import { DBTProjectContainer } from "../dbt_client/dbtProjectContainer";
import { getDbtIntegrationMode } from "../dbt_client/integrationMode";
import {
  PythonEnvironment,
  PythonInterpreterPromptAnswer,
} from "../dbt_client/pythonEnvironment";
import { ProjectQuickPickItem } from "../quickpick/projectQuickPick";
import { TelemetryService } from "../telemetry";
import { getFirstWorkspacePath } from "../utils";
import { dbtCoreVersionsFor } from "./dbtCoreVersions";
import {
  PIP_PROBE,
  PipInstallTarget,
  pipInstallTarget,
} from "./pipInstallTarget";

enum PromptAnswer {
  YES = "Yes",
  NO = "No",
}

enum DbtInstallationPromptAnswer {
  INSTALL = "Install dbt core",
  INSTALL_CLOUD = "Install dbt cloud",
  INSTALL_FUSION = "Install dbt fusion",
  INSTALL_ANYWAY = "Install anyway",
}

export class WalkthroughCommands {
  constructor(
    private dbtProjectContainer: DBTProjectContainer,
    private telemetry: TelemetryService,
    private commandProcessExecutionFactory: CommandProcessExecutionFactory,
    @inject(PythonEnvironment)
    private pythonEnvironment: PythonEnvironment,
    @inject("DBTTerminal")
    private dbtTerminal: DBTTerminal,
  ) {}

  async validateProjects(
    projectContext: ProjectQuickPickItem | undefined,
    skipConfirmation = false,
  ) {
    if (projectContext === undefined) {
      // This shouldnt happen really
      window.showErrorMessage(
        "No project was selected, please select a project in the step 'Pick a dbt project' above.",
      );
      return;
    }
    let debugCommand = "dbt debug";
    if (getDbtIntegrationMode() === "cloud") {
      debugCommand = "dbt environment show";
    }
    if (!skipConfirmation) {
      const answer = await window.showInformationMessage(
        `Do you want to validate the project: ${projectContext.label}? This will run the command '${debugCommand}' inside this project. Do you want to continue?`,
        PromptAnswer.YES,
        PromptAnswer.NO,
      );
      if (answer !== PromptAnswer.YES) {
        return;
      }
    }
    try {
      this.telemetry.sendTelemetryEvent("validateProject");
      const project = this.dbtProjectContainer.findDBTProject(
        projectContext.uri,
      );
      if (project === undefined) {
        throw new Error(`Project ${projectContext.label} was not found`);
      }
      const runModelOutput = await project.debug();
      if (runModelOutput.fullOutput.includes("ERROR")) {
        throw new Error(runModelOutput.fullOutput);
      }
    } catch (err) {
      this.dbtTerminal.error(
        "validateProjectError",
        `Error when validating ${projectContext.label}`,
        err,
      );
      // Callers that skip the confirmation show the error themselves.
      if (!skipConfirmation) {
        window.showErrorMessage(
          "Error running dbt debug for project " +
            projectContext.label +
            ". Please check the output tab for more details.",
        );
      }
      throw err;
    }
  }
  async installDeps(
    projectContext: ProjectQuickPickItem | undefined,
    skipConfirmation = false,
  ) {
    if (projectContext === undefined) {
      // This shouldnt happen really
      window.showErrorMessage(
        "No project was selected, please select a project in the step 'Pick a dbt project' above.",
      );
      return;
    }
    if (!skipConfirmation) {
      const answer = await window.showInformationMessage(
        `Do you want to install packages for the project: ${projectContext.label}? This will run the command 'dbt deps' inside this project. Do you want to continue?`,
        PromptAnswer.YES,
        PromptAnswer.NO,
      );
      if (answer !== PromptAnswer.YES) {
        return;
      }
    }
    try {
      this.telemetry.sendTelemetryEvent("installDeps");
      const project = this.dbtProjectContainer.findDBTProject(
        projectContext.uri,
      );
      if (project === undefined) {
        throw new Error(`Project ${projectContext.label} was not found`);
      }

      await project.installDeps();
    } catch (err) {
      this.dbtTerminal.debug(
        "WalkthroughCommands.installDeps",
        "Could not install deps",
        err,
      );
      this.telemetry.sendTelemetryError("installDepsError", err);
      if (!skipConfirmation) {
        window.showErrorMessage(
          "Error installing dbt dependencies for project " +
            projectContext.label +
            ". Please check the output tab for more details.",
        );
      }
      throw err;
    }
  }

  async installDbt(
    dbtIntegration: string = getDbtIntegrationMode(),
  ): Promise<void> {
    switch (dbtIntegration) {
      case "core":
        return this.installDbtCore();
      case "fusion":
        return this.installDbtFusion();
      case "cloud":
        return this.installDbtCloud();
      default:
        throw new Error(
          `Unsupported dbt integration: ${dbtIntegration}. Supported values are 'core', 'cloud', 'fusion'.`,
        );
    }
  }

  private async installDbtFusion(): Promise<void> {
    const platform = process.platform;
    this.telemetry.sendTelemetryEvent("installDbtFusion", { platform });
    let error = undefined;
    await window.withProgress(
      {
        title: `Installing dbt fusion...`,
        location: ProgressLocation.Notification,
        cancellable: false,
      },
      async () => {
        try {
          let command: string;
          let args: string[];

          if (platform === "darwin" || platform === "linux") {
            command = "sh";
            args = [
              "-c",
              "curl -fsSL https://public.cdn.getdbt.com/fs/install/install.sh | sh -s -- --update",
            ];
          } else if (platform === "win32") {
            command = "powershell";
            args = [
              "-Command",
              "irm https://public.cdn.getdbt.com/fs/install/install.ps1 | iex",
            ];
          } else {
            throw new Error(
              `Unsupported platform: ${platform}, only MacOS, Linux and Windows are supported for dbt fusion installation`,
            );
          }

          await this.commandProcessExecutionFactory
            .createCommandProcessExecution({
              command,
              args,
              cwd: getFirstWorkspacePath(),
              envVars: this.pythonEnvironment.getEnvironmentVariables(),
            })
            .completeWithTerminalOutput();

          // Initialize after installation
          await this.dbtProjectContainer.detectDBT();
          this.dbtProjectContainer.initialize("dbtInstall");
        } catch (err) {
          error = err;
          this.telemetry.sendTelemetryError("installDbtFusionError", err, {
            platform,
          });
        }
      },
    );
    if (error) {
      const answer = await window.showErrorMessage(
        "Could not install dbt fusion: " + (error as Error).message,
        DbtInstallationPromptAnswer.INSTALL_FUSION,
      );
      if (answer === DbtInstallationPromptAnswer.INSTALL_FUSION) {
        commands.executeCommand("dbtPowerUser.installDbt");
      }
    }
  }

  /**
   * Says that dbt Core doesn't support this Python yet and offers another
   * interpreter. Resolves to whether to install all the same: support can
   * arrive before an update of this extension does.
   */
  private async confirmUnsupportedPython(
    python: string,
    supportedPythons: string,
  ): Promise<boolean> {
    this.telemetry.sendTelemetryEvent("installDbtCoreUnsupportedPython", {
      pythonVersion: python,
    });
    // The setting wins over the Python extension's picker.
    const select = this.pythonEnvironment.pythonPathFromOverride
      ? PythonInterpreterPromptAnswer.OPEN_SETTING
      : PythonInterpreterPromptAnswer.SELECT;
    const answer = await window.showWarningMessage<string>(
      `dbt Core doesn't support Python ${python} yet. Select an interpreter with Python ${supportedPythons}, then install dbt.`,
      select,
      DbtInstallationPromptAnswer.INSTALL_ANYWAY,
    );
    if (answer === PythonInterpreterPromptAnswer.SELECT) {
      commands.executeCommand("python.setInterpreter");
    } else if (answer === PythonInterpreterPromptAnswer.OPEN_SETTING) {
      commands.executeCommand(
        "workbench.action.openSettings",
        "dbt.dbtPythonPathOverride",
      );
    }
    return answer === DbtInstallationPromptAnswer.INSTALL_ANYWAY;
  }

  private async installDbtCloud(): Promise<void> {
    const platform = process.platform;
    const telemetryProps = {
      platform,
      pythonPath: this.pythonEnvironment.pythonPath ?? "unknown",
      pythonVersion: this.pythonEnvironment.pythonVersion ?? "unknown",
    };
    this.telemetry.sendTelemetryEvent("installDbtCloud", telemetryProps);
    let error = undefined;
    await window.withProgress(
      {
        title: `Installing dbt cloud...`,
        location: ProgressLocation.Notification,
        cancellable: false,
      },
      async () => {
        try {
          const { stdout, stderr } = await this.commandProcessExecutionFactory
            .createCommandProcessExecution({
              command: this.pythonEnvironment.pythonPath,
              args: [
                "-m",
                "pip",
                "install",
                "dbt",
                "--no-cache-dir",
                "--force-reinstall",
              ],
              cwd: getFirstWorkspacePath(),
              envVars: this.pythonEnvironment.getEnvironmentVariables(),
            })
            .completeWithTerminalOutput();
          if (
            !stdout.includes("Successfully installed") &&
            !stdout.includes("Requirement already satisfied") &&
            stderr
          ) {
            throw new Error(stderr);
          }
          await this.dbtProjectContainer.detectDBT();
          this.dbtProjectContainer.initialize("dbtInstall");
        } catch (err) {
          error = err;
          this.telemetry.sendTelemetryError(
            "installDbtCloudError",
            err,
            telemetryProps,
          );
        }
      },
    );
    if (error) {
      const answer = await window.showErrorMessage(
        "Could not install dbt cloud: " + (error as Error).message,
        DbtInstallationPromptAnswer.INSTALL_CLOUD,
      );
      if (answer === DbtInstallationPromptAnswer.INSTALL_CLOUD) {
        commands.executeCommand("dbtPowerUser.installDbt");
      }
    }
  }

  private async installDbtCore(): Promise<void> {
    // The interpreter may have changed since the version was last read.
    await this.pythonEnvironment.refreshPythonVersion();
    const { versions, python, supportedPythons } = dbtCoreVersionsFor(
      this.pythonEnvironment.pythonVersion,
    );
    if (
      python &&
      supportedPythons &&
      !(await this.confirmUnsupportedPython(python, supportedPythons))
    ) {
      return;
    }
    const dbtVersion: QuickPickItem | undefined = await window.showQuickPick(
      versions.map((value) => ({
        label: value,
      })),
      {
        title: "Select your dbt version",
        placeHolder:
          python && !supportedPythons
            ? `Versions that run on Python ${python}, the selected interpreter`
            : undefined,
        canPickMany: false,
      },
    );
    if (!dbtVersion) {
      return;
    }
    const adapter: QuickPickItem | undefined = await window.showQuickPick(
      [
        "snowflake",
        "bigquery",
        "redshift",
        "postgres",
        "databricks",
        "sqlserver",
        "duckdb",
        "athena",
        "spark",
        "clickhouse",
        "trino",
        "synapse",
        "fabric",
        "risingwave",
      ].map((value) => ({ label: value })),
      {
        title: "Select your adapter",
        canPickMany: false,
      },
    );
    if (!adapter || !adapter.label) {
      return;
    }
    const packageVersion = dbtVersion.label;
    const packageName = this.mapToAdapterPackage(adapter.label);
    const platform = process.platform;
    const pythonPath = this.pythonEnvironment.pythonPath;
    const installTarget = await this.probePipInstallTarget(pythonPath);
    const telemetryProps = {
      adapter: adapter.label,
      packageName,
      // The version the user picked to install; `dbtVersion` is the detected
      // version every event carries once a project reports it.
      requestedDbtVersion: packageVersion,
      installTarget,
      platform,
      pythonPath: pythonPath ?? "unknown",
      pythonVersion: this.pythonEnvironment.pythonVersion ?? "unknown",
    };
    this.telemetry.sendTelemetryEvent("installDbtCore", telemetryProps);

    const installArgs = [
      "-m",
      "pip",
      "install",
      "--no-cache-dir",
      "--force-reinstall",
    ];
    if (gte(packageVersion + ".0", "1.8.0")) {
      installArgs.push(`dbt-core~=${packageVersion}.0`);
      installArgs.push(`${packageName}`);
    } else {
      installArgs.push(`${packageName}==${packageVersion}`);
    }

    if (installTarget === "externallyManaged" || installTarget === "noPip") {
      await this.offerVenvInstall(
        pythonPath,
        installArgs,
        telemetryProps,
        installTarget,
      );
      return;
    }
    let error: unknown;
    await window.withProgress(
      {
        title: `Installing ${packageName} ${packageVersion}...`,
        location: ProgressLocation.Notification,
        cancellable: false,
      },
      async () => {
        try {
          if (installTarget === "venvWithoutPip") {
            await this.addPip(pythonPath);
          }
          await this.runPipInstall(pythonPath, installArgs);
          await this.dbtProjectContainer.detectDBT();
          this.dbtProjectContainer.initialize("dbtInstall");
        } catch (err) {
          error = err;
          this.telemetry.sendTelemetryError(
            "installDbtCoreError",
            err,
            telemetryProps,
          );
        }
      },
    );
    if (!error) {
      return;
    }
    const message = (error as Error).message ?? String(error);
    // PEP 668, on an interpreter the probe got no answer from. Offer a
    // virtual environment instead of a dead-end retry.
    if (this.isExternallyManagedError(message)) {
      await this.offerVenvInstall(
        pythonPath,
        installArgs,
        telemetryProps,
        "externallyManaged",
      );
      return;
    }
    const answer = await window.showErrorMessage(
      "Could not install dbt: " + message,
      DbtInstallationPromptAnswer.INSTALL,
    );
    if (answer === DbtInstallationPromptAnswer.INSTALL) {
      commands.executeCommand("dbtPowerUser.installDbt");
    }
  }

  /**
   * Run `python -m pip install ...` and treat the absence of a success marker
   * (with output on stderr) as a failure, mirroring pip's exit semantics.
   */
  private async runPipInstall(
    pythonPath: string,
    args: string[],
  ): Promise<void> {
    const { stdout, stderr } = await this.commandProcessExecutionFactory
      .createCommandProcessExecution({
        command: pythonPath,
        args,
        cwd: getFirstWorkspacePath(),
        envVars: this.pythonEnvironment.getEnvironmentVariables(),
      })
      .completeWithTerminalOutput();
    if (
      !stdout.includes("Successfully installed") &&
      !stdout.includes("Requirement already satisfied") &&
      stderr
    ) {
      throw new Error(stderr);
    }
  }

  /** Never throws: an interpreter that can't be asked is left to pip. */
  private async probePipInstallTarget(
    pythonPath: string,
  ): Promise<PipInstallTarget> {
    try {
      const { stdout } = await this.commandProcessExecutionFactory
        .createCommandProcessExecution({
          command: pythonPath,
          args: ["-c", PIP_PROBE],
          cwd: getFirstWorkspacePath(),
          envVars: this.pythonEnvironment.getEnvironmentVariables(),
        })
        .complete();
      return pipInstallTarget(stdout);
    } catch (err) {
      this.dbtTerminal.debug(
        "walkthroughCommands:probePipInstallTarget",
        "Could not check whether pip can install into the interpreter",
        err,
      );
      return "unknown";
    }
  }

  /** Adds pip to a virtual environment that was made without it. */
  private async addPip(venvPython: string): Promise<void> {
    const { stdout, stderr, exitCode } =
      await this.commandProcessExecutionFactory
        .createCommandProcessExecution({
          command: venvPython,
          args: ["-m", "ensurepip"],
          cwd: getFirstWorkspacePath(),
          envVars: this.pythonEnvironment.getEnvironmentVariables(),
        })
        .completeWithTerminalOutput();
    if (exitCode) {
      throw new Error(
        `The virtual environment has no pip, and it could not be added: ${stderr || stdout}`,
      );
    }
  }

  /**
   * Whether a pip failure is PEP 668 "externally-managed-environment" — the
   * interpreter's stdlib carries an EXTERNALLY-MANAGED marker (Homebrew, Debian,
   * Ubuntu) and pip refuses to install into it globally.
   */
  private isExternallyManagedError(message: string): boolean {
    return /externally[-\s]managed/i.test(message);
  }

  private resolveVenvPython(venvDir: string): string {
    return process.platform === "win32"
      ? join(venvDir, "Scripts", "python.exe")
      : join(venvDir, "bin", "python");
  }

  /**
   * For an interpreter pip can't install into: offer to create a virtual
   * environment and install dbt there. For an externally managed one that is
   * what pip itself recommends, and overriding the protection is offered too.
   */
  private async offerVenvInstall(
    pythonPath: string,
    installArgs: string[],
    telemetryProps: Record<string, string>,
    reason: "externallyManaged" | "noPip",
  ): Promise<void> {
    const CREATE_VENV = "Create virtual environment";
    const FORCE = "Install anyway";
    const answer = await window.showErrorMessage(
      `dbt can't be installed into the selected Python interpreter (${pythonPath}): ` +
        (reason === "noPip"
          ? "it has no pip. "
          : "it is externally managed (PEP 668). ") +
        "Create a virtual environment in this workspace and install dbt there instead?",
      CREATE_VENV,
      ...(reason === "noPip" ? [] : [FORCE]),
    );
    if (answer === CREATE_VENV) {
      await this.createVenvAndInstallDbtCore(
        pythonPath,
        installArgs,
        telemetryProps,
      );
    } else if (answer === FORCE) {
      await this.forceInstallDbtCore(pythonPath, installArgs, telemetryProps);
    }
  }

  private async createVenvAndInstallDbtCore(
    pythonPath: string,
    installArgs: string[],
    telemetryProps: Record<string, string>,
  ): Promise<void> {
    const workspacePath = workspace.workspaceFolders?.[0]?.uri.fsPath;
    if (!workspacePath) {
      window.showErrorMessage(
        "Cannot create a virtual environment: no workspace folder is open.",
      );
      return;
    }
    const venvDir = join(workspacePath, ".venv");
    const venvPython = this.resolveVenvPython(venvDir);
    const config = workspace.getConfiguration("dbt");
    const previousOverride = config.get<string>("dbtPythonPathOverride");
    let overrideUpdated = false;
    this.telemetry.sendTelemetryEvent("installDbtCoreVenv", telemetryProps);
    let error: unknown;
    await window.withProgress(
      {
        title: "Creating virtual environment and installing dbt...",
        location: ProgressLocation.Notification,
        cancellable: false,
      },
      async () => {
        try {
          if (!existsSync(venvPython)) {
            const venvDirExisted = existsSync(venvDir);
            const { stdout, stderr, exitCode } =
              await this.commandProcessExecutionFactory
                .createCommandProcessExecution({
                  command: pythonPath,
                  args: ["-m", "venv", venvDir],
                  cwd: workspacePath,
                  envVars: this.pythonEnvironment.getEnvironmentVariables(),
                })
                .completeWithTerminalOutput();
            if (exitCode || !existsSync(venvPython)) {
              // Debian without python3-venv leaves an environment without pip,
              // which the next attempt would take for a working one.
              if (!venvDirExisted) {
                try {
                  rmSync(venvDir, { recursive: true, force: true });
                } catch (error) {
                  // A file still in use. Why the creation failed matters more.
                  this.dbtTerminal.debug(
                    "walkthroughCommands:offerVenvInstall",
                    `Could not remove ${venvDir}`,
                    error,
                  );
                }
              }
              throw new Error(
                // Debian's advice comes on stdout, next to any warning.
                [stdout, stderr].filter(Boolean).join("\n") ||
                  `Failed to create a virtual environment at ${venvDir}`,
              );
            }
          }
          // A .venv that was there already may have no pip, as uv makes them.
          if (
            (await this.probePipInstallTarget(venvPython)) === "venvWithoutPip"
          ) {
            await this.addPip(venvPython);
          }
          await this.runPipInstall(venvPython, installArgs);
          // Point the interpreter at the venv before re-detecting so detection
          // resolves dbt from the new environment.
          await config.update("dbtPythonPathOverride", venvPython);
          overrideUpdated = true;
          await this.dbtProjectContainer.detectDBT();
          this.dbtProjectContainer.initialize("dbtInstall");
        } catch (err) {
          // Don't leave the workspace pointing at a half-set interpreter if a
          // later step failed; restore the previous override.
          if (overrideUpdated) {
            await config.update("dbtPythonPathOverride", previousOverride);
          }
          error = err;
          this.telemetry.sendTelemetryError(
            "installDbtCoreVenvError",
            err,
            telemetryProps,
          );
        }
      },
    );
    if (error) {
      window.showErrorMessage(
        "Could not install dbt into a virtual environment: " +
          ((error as Error).message ?? String(error)),
      );
      return;
    }
    window.showInformationMessage(
      `dbt installed in ${venvDir}. The Python interpreter has been set to the new virtual environment.`,
    );
  }

  private async forceInstallDbtCore(
    pythonPath: string,
    installArgs: string[],
    telemetryProps: Record<string, string>,
  ): Promise<void> {
    this.telemetry.sendTelemetryEvent(
      "installDbtCoreBreakSystemPackages",
      telemetryProps,
    );
    let error: unknown;
    await window.withProgress(
      {
        title: "Installing dbt...",
        location: ProgressLocation.Notification,
        cancellable: false,
      },
      async () => {
        try {
          await this.runPipInstall(pythonPath, [
            ...installArgs,
            "--break-system-packages",
          ]);
          await this.dbtProjectContainer.detectDBT();
          this.dbtProjectContainer.initialize("dbtInstall");
        } catch (err) {
          error = err;
          this.telemetry.sendTelemetryError(
            "installDbtCoreBreakSystemPackagesError",
            err,
            telemetryProps,
          );
        }
      },
    );
    if (error) {
      window.showErrorMessage(
        "Could not install dbt: " + ((error as Error).message ?? String(error)),
      );
    }
  }

  private mapToAdapterPackage(adapter: string): string {
    switch (adapter) {
      case "snowflake":
        return "dbt-snowflake";
      case "bigquery":
        return "dbt-bigquery";
      case "redshift":
        return "dbt-redshift";
      case "postgres":
        return "dbt-postgres";
      case "databricks":
        return "dbt-databricks";
      case "sqlserver":
        return "dbt-sqlserver";
      case "duckdb":
        return "dbt-duckdb";
      case "athena":
        return "dbt-athena-community";
      case "spark":
        return "dbt-spark";
      case "clickhouse":
        return "dbt-clickhouse";
      case "trino":
        return "dbt-trino";
      case "synapse":
        return "dbt-synapse";
      case "fabric":
        return "dbt-fabric";
      case "risingwave":
        return "dbt-risingwave";
    }
    throw new Error("Adapter is not supported" + adapter);
  }
}
