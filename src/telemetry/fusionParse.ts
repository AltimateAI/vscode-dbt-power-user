import type { DBTDiagnosticData } from "@altimateai/dbt-integration";

/**
 * How a dbt Fusion parse ended:
 * - "clean": dbt reported no error and wrote a manifest;
 * - "errors": dbt reported errors in the project;
 * - "commandFailed": the parse command couldn't run, a missing binary included;
 * - "unconfirmed": no error was read, but no manifest was written either. A
 *   command that fails before it logs JSON (a usage error, a crash) ends so.
 */
export type FusionParseOutcome =
  | "clean"
  | "errors"
  | "commandFailed"
  | "unconfirmed";

export interface FusionParseResult {
  outcome: FusionParseOutcome;
  errorCount: number;
  warningCount: number;
}

/** The most results sent for one project in a window, however often it flips. */
export const MAX_FUSION_PARSE_REPORTS = 10;

// Per project root, for the whole window: a project that is registered again
// doesn't start over.
const reports = new Map<
  string,
  { outcome: FusionParseOutcome; sent: number }
>();

/** Reads a finished parse's result from the diagnostics it left. */
export function fusionParseResult(
  diagnostics: DBTDiagnosticData[],
  manifestWritten: () => boolean,
): FusionParseResult {
  // Other categories (the dbt-loom notice) are not dbt's own output.
  const count = (severity: string) =>
    diagnostics.filter(
      (diagnostic) =>
        diagnostic.category === "manifest-rebuild" &&
        diagnostic.severity === severity,
    ).length;
  const errorCount = count("error");
  let outcome: FusionParseOutcome;
  if (diagnostics.some(({ category }) => category === "command-execution")) {
    outcome = "commandFailed";
  } else if (errorCount > 0) {
    outcome = "errors";
  } else {
    outcome = manifestWritten() ? "clean" : "unconfirmed";
  }
  return { outcome, errorCount, warningCount: count("warning") };
}

/**
 * Whether to send a project's result: its first in the window, then each
 * change of outcome, `MAX_FUSION_PARSE_REPORTS` in all. Counts the result as
 * sent when it says yes.
 */
export function shouldReportFusionParse(
  projectRoot: string,
  outcome: FusionParseOutcome,
): boolean {
  const last = reports.get(projectRoot);
  const sent = last?.sent ?? 0;
  if (last?.outcome === outcome || sent >= MAX_FUSION_PARSE_REPORTS) {
    return false;
  }
  reports.set(projectRoot, { outcome, sent: sent + 1 });
  return true;
}
