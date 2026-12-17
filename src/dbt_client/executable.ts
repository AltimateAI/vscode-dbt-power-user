import { AsyncLocalStorage } from "async_hooks";
import { accessSync, constants, statSync } from "fs";
import { delimiter, isAbsolute, join, resolve } from "path";

// dbt-integration reports the original spawn error to the terminal but returns
// only a boolean. Keep it local to this detection: a later Fusion candidate
// may succeed, and other projects can be starting at the same time.
export const detectionFailure = new AsyncLocalStorage<{ command?: string }>();

export function executableCandidates(
  command: string,
  env: NodeJS.ProcessEnv,
  cwd?: string,
): string[] {
  if (!command) {
    return [];
  }
  const fromCwd = (path: string) =>
    cwd && !isAbsolute(path) ? resolve(cwd, path) : path;
  if (/[\\/]/.test(command) || command === "." || command === "..") {
    return [fromCwd(command)];
  }
  // Windows reads environment names in any case (`Path`, `PATHEXT`), and the
  // merged environment there can carry a process `Path` next to a `PATH` set
  // in `terminal.integrated.env`: search every spelling. Elsewhere names are
  // case-sensitive and only `PATH` is the search path.
  const isWindows = process.platform === "win32";
  const values = (name: string) =>
    Object.keys(env)
      .filter((key) => (isWindows ? key.toUpperCase() === name : key === name))
      .map((key) => env[key] ?? "")
      .join(delimiter);
  const extensions = isWindows
    ? ["", ...(values("PATHEXT") || ".EXE;.CMD;.BAT").split(";")]
    : [""];
  return values("PATH")
    .split(delimiter)
    .filter(Boolean)
    .flatMap((dir) =>
      extensions.map((extension) => join(fromCwd(dir), command + extension)),
    );
}

export function executableProblem(
  command: string | string[],
  env: NodeJS.ProcessEnv = process.env,
  cwd?: string,
): string | undefined {
  const paths = Array.isArray(command)
    ? command
    : executableCandidates(command, env, cwd);
  let problem: string | undefined;
  for (const path of paths) {
    try {
      const stat = statSync(path);
      if (stat.isDirectory()) {
        problem ??= `"${path}" is a directory.`;
        continue;
      }
      accessSync(path, constants.X_OK);
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "EACCES") {
        problem ??= `"${path}" is not executable. Check its execute permissions.`;
      }
    }
  }
  return problem;
}
