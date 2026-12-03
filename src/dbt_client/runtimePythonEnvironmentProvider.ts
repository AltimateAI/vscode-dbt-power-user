import {
  EnvironmentVariables,
  PythonEnvironmentChangeScope,
  PythonEnvironmentProvider,
  RuntimePythonEnvironment,
} from "@altimateai/dbt-integration";
import { inject, injectable } from "inversify";
import { Uri, workspace } from "vscode";
import { PythonEnvironment } from "./pythonEnvironment";

@injectable()
export class VSCodeRuntimePythonEnvironmentProvider implements PythonEnvironmentProvider {
  private callbacks: ((
    environment: RuntimePythonEnvironment,
    scope?: PythonEnvironmentChangeScope,
  ) => void)[] = [];

  constructor(
    @inject(PythonEnvironment)
    private vscodeEnvironment: PythonEnvironment,
  ) {
    // Set up python environment change handling
    // Initialize environment and listen for changes
    this.vscodeEnvironment.initialize().then(() => {
      this.vscodeEnvironment.onPythonEnvironmentChanged((folder) => {
        const currentEnvironment = this.getCurrentEnvironment();
        // A change of one folder's interpreter restarts only its projects.
        const scope = folder ? { workspaceFolder: folder.fsPath } : undefined;
        this.callbacks.forEach((callback) =>
          callback(currentEnvironment, scope),
        );
      });
    });
  }

  getCurrentEnvironment(): RuntimePythonEnvironment {
    return new StaticRuntimePythonEnvironment(this.vscodeEnvironment);
  }

  onEnvironmentChanged(
    callback: (
      environment: RuntimePythonEnvironment,
      scope?: PythonEnvironmentChangeScope,
    ) => void,
  ): () => void {
    this.callbacks.push(callback);

    // Return cleanup function
    return () => {
      const index = this.callbacks.indexOf(callback);
      if (index > -1) {
        this.callbacks.splice(index, 1);
      }
    };
  }
}

/**
 * The interpreter and environment dbt-integration runs a project with, read
 * from the Python extension on every call: dbt-integration keeps this object,
 * so a change of selection applies without replacing it.
 */
@injectable()
export class StaticRuntimePythonEnvironment implements RuntimePythonEnvironment {
  constructor(
    @inject(PythonEnvironment)
    private vscodeEnvironment: PythonEnvironment,
  ) {}

  get pythonPath(): string {
    return this.vscodeEnvironment.pythonPath;
  }

  /** The interpreter selected for the workspace folder holding the project. */
  getPythonPath(projectRoot: string): string {
    return this.vscodeEnvironment.getPythonPath(projectRoot);
  }

  getEnvironmentVariables(workspacePath: string): EnvironmentVariables {
    // workspacePath may be undefined at runtime when called by dbt-integration
    // code that hasn't been updated to pass it yet (e.g. DBTCoreDetection)
    const folder = workspacePath
      ? workspace.getWorkspaceFolder(Uri.file(workspacePath))
      : undefined;
    return this.vscodeEnvironment.getEnvironmentVariables(folder);
  }
}
