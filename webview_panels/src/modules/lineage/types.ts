import type { CollectColumn, Details } from "@altimateai/ui-components/lineage";

export interface MissingLineageMessage {
  message: string;
}

export interface StaticLineageProps {
  selectedColumn?: { table: string; name: string };
  collectColumns?: Record<string, CollectColumn[]>;
  columnEdges?: [string, string][];
  tableEdges: [string, string][];
  details: Details;
}

// The banner over a graph drawn while an error stops the project from parsing:
// the graph is the last manifest that parsed. The extension builds it
// (src/webview_provider/lineageStaleGraph.ts); the webview lays it out and
// sends the chosen action back.
export type LineageBannerActionId = "openFile" | "showProblems" | "tryAgain";

export interface LineageBannerAction {
  id: LineageBannerActionId;
  label: string;
  // The file to open and its line, and its dbt package when it isn't the
  // root project's.
  args?: { path: string; line?: number; package?: string };
}

export interface LineageBanner {
  id: "stale-graph-startup" | "stale-graph-midsession";
  severity: "warning";
  // The chip's text after "Out of date", e.g. "last parse 2 hours ago".
  age?: string;
  title: string;
  // The error, in one line.
  detail: string;
  // dbt's own message, verbatim.
  dbtMessage: string;
  // The first action is the primary button.
  actions: LineageBannerAction[];
}

// The card shown when an error stops the panel from drawing a graph. The
// extension builds it (src/webview_provider/lineageStateCard.ts); the webview
// lays it out and sends the chosen action back.
export interface LineageCardAction {
  id: string;
  label: string;
  args?: { path: string; line?: number; package?: string };
}

export interface LineageCard {
  kind: string;
  severity: "error" | "info";
  title: string;
  detail: string;
  // dbt's own message, verbatim.
  dbtMessage: string;
  // The first action is the primary button.
  actions: LineageCardAction[];
  // A problem with the setup: the card links the Get Started page.
  setup: boolean;
  // A list after the detail, and a line after the list.
  bullets?: string[];
  note?: string;
  // Set when the last Try again ended on this same error.
  checked?: string;
}
