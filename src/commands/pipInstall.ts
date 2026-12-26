/**
 * Installing Python packages into an interpreter, shared by the dbt and sqlfmt
 * installers.
 */
import {
  CommandProcessExecutionFactory,
  DBTTerminal,
} from "@altimateai/dbt-integration";
import { existsSync, rmSync } from "fs";
import { join } from "path";
import { PythonEnvironment } from "../dbt_client/pythonEnvironment";
import { getFirstWorkspacePath } from "../utils";
import {
  PIP_PROBE,
  PipInstallTarget,
  pipInstallTarget,
} from "./pipInstallTarget";

export interface PipRunner {
  commandProcessExecutionFactory: CommandProcessExecutionFactory;
  pythonEnvironment: PythonEnvironment;
  dbtTerminal?: DBTTerminal;
}

/**
 * Run `python -m pip install ...`. A non-zero exit code is a failure, and so is
 * output on stderr without a success marker.
 */
export async function runPipInstall(
  runner: PipRunner,
  pythonPath: string,
  args: string[],
  cwd = getFirstWorkspacePath(),
): Promise<void> {
  const { stdout, stderr, exitCode } =
    await runner.commandProcessExecutionFactory
      .createCommandProcessExecution({
        command: pythonPath,
        args,
        cwd,
        envVars: runner.pythonEnvironment.getEnvironmentVariables(),
      })
      .completeWithTerminalOutput();
  if (exitCode) {
    throw new Error(stderr || stdout || `pip exited with code ${exitCode}`);
  }
  if (
    !stdout.includes("Successfully installed") &&
    !stdout.includes("Requirement already satisfied") &&
    stderr
  ) {
    throw new Error(stderr);
  }
}

/** Never throws: an interpreter that can't be asked is left to pip. */
export async function probePipInstallTarget(
  runner: PipRunner,
  pythonPath: string,
  cwd = getFirstWorkspacePath(),
): Promise<PipInstallTarget> {
  try {
    const { stdout } = await runner.commandProcessExecutionFactory
      .createCommandProcessExecution({
        command: pythonPath,
        args: ["-c", PIP_PROBE],
        cwd,
        envVars: runner.pythonEnvironment.getEnvironmentVariables(),
      })
      .complete();
    return pipInstallTarget(stdout);
  } catch (err) {
    runner.dbtTerminal?.debug(
      "pipInstall:probePipInstallTarget",
      "Could not check whether pip can install into the interpreter",
      err,
    );
    return "unknown";
  }
}

/** Adds pip to a virtual environment that was made without it. */
export async function addPip(
  runner: PipRunner,
  venvPython: string,
  cwd = getFirstWorkspacePath(),
): Promise<void> {
  const { stdout, stderr, exitCode } =
    await runner.commandProcessExecutionFactory
      .createCommandProcessExecution({
        command: venvPython,
        args: ["-m", "ensurepip"],
        cwd,
        envVars: runner.pythonEnvironment.getEnvironmentVariables(),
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
export function isExternallyManagedError(message: string): boolean {
  return /externally[-\s]managed/i.test(message);
}

export function resolveVenvPython(venvDir: string): string {
  return process.platform === "win32"
    ? join(venvDir, "Scripts", "python.exe")
    : join(venvDir, "bin", "python");
}

/**
 * Returns the interpreter of the workspace's `.venv`, with pip in it. The
 * environment is created with `basePython` when there is none.
 */
export async function ensureWorkspaceVenv(
  runner: PipRunner,
  basePython: string,
  workspacePath: string,
): Promise<string> {
  const venvDir = join(workspacePath, ".venv");
  const venvPython = resolveVenvPython(venvDir);
  if (!existsSync(venvPython)) {
    const venvDirExisted = existsSync(venvDir);
    const { stdout, stderr, exitCode } =
      await runner.commandProcessExecutionFactory
        .createCommandProcessExecution({
          command: basePython,
          args: ["-m", "venv", venvDir],
          cwd: workspacePath,
          envVars: runner.pythonEnvironment.getEnvironmentVariables(),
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
          runner.dbtTerminal?.debug(
            "pipInstall:ensureWorkspaceVenv",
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
  const target = await probePipInstallTarget(runner, venvPython, workspacePath);
  if (target === "venvWithoutPip") {
    await addPip(runner, venvPython, workspacePath);
  }
  return venvPython;
}
