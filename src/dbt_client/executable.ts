import { AsyncLocalStorage } from "async_hooks";
import { accessSync, constants, statSync } from "fs";
import { delimiter, join } from "path";

// dbt-integration reports the original spawn error to the terminal but returns
// only a boolean. Keep it local to this detection: a later Fusion candidate
// may succeed, and other projects can be starting at the same time.
export const detectionFailure = new AsyncLocalStorage<{ command?: string }>();

export function executableProblem(
  command: string,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  if (!command) {
    return;
  }
  const paths =
    /[\\/]/.test(command) || command === "." || command === ".."
      ? [command]
      : (env.PATH ?? "")
          .split(delimiter)
          .filter(Boolean)
          .map((dir) => join(dir, command));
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
      if ((error as NodeJS.ErrnoException).code === "EACCES") {
        problem ??= `"${path}" is not executable. Check its execute permissions.`;
      }
    }
  }
  return problem;
}
