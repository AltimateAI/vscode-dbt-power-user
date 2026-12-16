/**
 * Whether pip can install into an interpreter:
 * - "ready": yes;
 * - "venvWithoutPip": a virtual environment without pip, as uv makes them;
 *   `ensurepip` can add it;
 * - "externallyManaged": pip refuses, the system owns its packages (PEP 668);
 * - "noPip": it has no pip and isn't a virtual environment;
 * - "unknown": it didn't answer.
 */
export type PipInstallTarget =
  | "ready"
  | "venvWithoutPip"
  | "externallyManaged"
  | "noPip"
  | "unknown";

/**
 * Run with `python -c`; `pipInstallTarget` reads what it prints. The marker is
 * looked for where pip looks. One line without double quotes, so every shell
 * passes it on unchanged.
 */
export const PIP_PROBE = [
  "import os, sys, sysconfig",
  "from importlib.util import find_spec",
  "marker = os.path.join(sysconfig.get_path('stdlib'), 'EXTERNALLY-MANAGED')",
  "print('pip-probe', int(sys.prefix != sys.base_prefix), int(find_spec('pip') is not None), int(os.path.exists(marker)))",
].join("; ");

export function pipInstallTarget(probeOutput: string): PipInstallTarget {
  const answer = /^pip-probe ([01]) ([01]) ([01])\s*$/m.exec(probeOutput);
  if (!answer) {
    return "unknown";
  }
  const [venv, pip, managed] = answer.slice(1).map((flag) => flag === "1");
  if (!pip) {
    return venv ? "venvWithoutPip" : "noPip";
  }
  // pip ignores the marker in a virtual environment.
  return managed && !venv ? "externallyManaged" : "ready";
}
