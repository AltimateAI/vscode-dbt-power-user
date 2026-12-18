import { AsyncLocalStorage } from "async_hooks";
import { accessSync, constants, statSync } from "fs";
import { delimiter, extname, isAbsolute, join } from "path";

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
  const isWindows = process.platform === "win32";
  // POSIX resolves symlinks before following .., which path.join would collapse.
  const append = (dir: string, name: string) => {
    if (isWindows) {
      return join(dir, name);
    }
    if (!dir || !name || name === ".") {
      return dir || name;
    }
    return (dir.endsWith("/") ? dir : dir + "/") + name.replace(/^\.\//, "");
  };
  const fromCwd = (path: string) =>
    cwd && !isAbsolute(path) ? append(cwd, path) : path;
  // The merged Windows environment can contain both Path and PATH.
  const values = (name: string) =>
    Object.keys(env)
      .filter((key) => (isWindows ? key.toUpperCase() === name : key === name))
      .map((key) => env[key] ?? "")
      .join(delimiter);
  // The bridge spawns without a shell, so PATHEXT does not apply.
  const extensions =
    isWindows && !extname(command) ? ["", ".COM", ".EXE"] : [""];
  if (command === "." || command === "..") {
    return [fromCwd(command)];
  }
  if (/[\\/]/.test(command)) {
    const path = fromCwd(command);
    return extensions.map((extension) => path + extension);
  }
  const directories = isWindows
    ? [cwd ?? process.cwd(), ...values("PATH").split(delimiter).filter(Boolean)]
    : (env.PATH?.split(delimiter) ?? []);
  return directories.flatMap((dir) =>
    extensions.map((extension) => append(fromCwd(dir), command + extension)),
  );
}

export function executableProblem(
  command: string | string[],
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const paths = Array.isArray(command)
    ? command
    : executableCandidates(command, env);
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
