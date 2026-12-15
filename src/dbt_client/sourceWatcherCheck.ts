import { DBTTerminal } from "@altimateai/dbt-integration";
import { statSync } from "fs";
import * as path from "path";
import {
  commands,
  Disposable,
  TextDocument,
  TextDocumentWillSaveEvent,
  window,
  workspace,
} from "vscode";
import { TelemetryService } from "../telemetry";
import { isPathInside } from "../utils";
import { DBTProject } from "./dbtProject";
import { DBTProjectContainer } from "./dbtProjectContainer";

/** The file types dbt-integration's source watcher reports. */
const WATCHED_EXTENSIONS = [".sql", ".yml", ".yaml", ".csv"];

/** A save of a watched file, from just before VS Code wrote it. */
interface PendingSave {
  project: DBTProject;
  /** The file's state before the write (see `fileState`). */
  before: string;
  heard: boolean;
  subscription: Disposable;
  /** Drops the save if VS Code never reports it saved (a failed write). */
  expiry: NodeJS.Timeout;
}

/**
 * Suggests "Re-parse project" when dbt-integration's source watcher doesn't
 * report a project's saved changes. On a folder bind-mounted from the Windows
 * drive into a container, file change events never arrive, so the project
 * is never parsed again until the window reloads.
 *
 * A save counts as missed only when all of these hold, so a normal setup
 * never sees the suggestion:
 * - the project has parsed (its watchers start right after the first parse);
 * - the file is a .sql/.yml/.yaml/.csv in one of its model, macro or seed
 *   paths, and not in its target or packages path or its package-lock.yml:
 *   what the watcher watches;
 * - the file's mtime or size differs after the save from just before it,
 *   the same test the watcher applies, so nothing was written means nothing
 *   is expected;
 * - no watcher-reported change follows within the integration's debounce
 *   plus `GRACE_MS`, counting from before the write.
 * It suggests after `MISSES_TO_SUGGEST` missed saves in a row, with nothing
 * heard between them, once per project per session.
 */
export class SourceWatcherCheck implements Disposable {
  // Persisted in globalState: "Don't show again" is a choice about the
  // machine, not one folder.
  static readonly DISMISSED_KEY = "dbt.sourceWatcherCheck.dismissed";
  static readonly REPARSE = "Re-parse now";
  static readonly DONT_SHOW_AGAIN = "Don't show again";
  static readonly MISSES_TO_SUGGEST = 2;
  /** Time past the debounce for a watcher-reported change to arrive. */
  static readonly GRACE_MS = 3000;
  /** How long a save may stay unreported as saved before it's dropped. */
  static readonly EXPIRY_MS = 60000;

  private disposables: Disposable[] = [];
  private pending = new Map<string, PendingSave>();
  /** Saves waiting for their decision: the timer and its subscription. */
  private timers = new Map<NodeJS.Timeout, Disposable>();
  /** Missed saves in a row, by project root. */
  private misses = new Map<string, number>();
  /** Project roots suggested to this session. */
  private suggested = new Set<string>();

  constructor(
    private dbtProjectContainer: DBTProjectContainer,
    private telemetry: TelemetryService,
    private terminal: DBTTerminal,
  ) {
    this.disposables.push(
      workspace.onWillSaveTextDocument((event) => this.willSave(event)),
      workspace.onDidSaveTextDocument((document) => this.didSave(document)),
    );
  }

  dispose() {
    for (const save of this.pending.values()) {
      save.subscription.dispose();
      clearTimeout(save.expiry);
    }
    this.pending.clear();
    for (const [timer, subscription] of this.timers) {
      clearTimeout(timer);
      subscription.dispose();
    }
    this.timers.clear();
    while (this.disposables.length) {
      this.disposables.pop()?.dispose();
    }
  }

  private willSave(event: TextDocumentWillSaveEvent): void {
    const document = event.document;
    const file = document.uri.fsPath;
    // A newer save of the file replaces an earlier one that never finished,
    // whether or not this one counts.
    this.drop(file);
    if (document.uri.scheme !== "file") {
      return;
    }
    if (!WATCHED_EXTENSIONS.includes(path.extname(file).toLowerCase())) {
      return;
    }
    const project = this.dbtProjectContainer.findDBTProject(document.uri);
    if (!project?.hasParsedManifest() || !this.isWatched(project, file)) {
      return;
    }
    // Subscribed before the write: a change reported before VS Code says
    // the file is saved still counts.
    const save: PendingSave = {
      project,
      before: fileState(file),
      heard: false,
      subscription: project.onSourceFileChanged(() => {
        save.heard = true;
      }),
      expiry: setTimeout(() => this.drop(file), SourceWatcherCheck.EXPIRY_MS),
    };
    this.pending.set(file, save);
  }

  private didSave(document: TextDocument): void {
    const file = document.uri.fsPath;
    const save = this.pending.get(file);
    if (save === undefined) {
      return;
    }
    this.pending.delete(file);
    clearTimeout(save.expiry);
    if (fileState(file) === save.before) {
      save.subscription.dispose();
      return;
    }
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      save.subscription.dispose();
      // The project may have gone (its folder removed) while this waited.
      if (
        this.dbtProjectContainer.findDBTProject(document.uri) !== save.project
      ) {
        return;
      }
      this.record(save.project, file, save.heard);
    }, save.project.getDebounceForRebuildManifest() + SourceWatcherCheck.GRACE_MS);
    this.timers.set(timer, save.subscription);
  }

  private drop(file: string): void {
    const save = this.pending.get(file);
    if (save !== undefined) {
      this.pending.delete(file);
      save.subscription.dispose();
      clearTimeout(save.expiry);
    }
  }

  /** Whether the project's source watcher watches `file`. */
  private isWatched(project: DBTProject, file: string): boolean {
    const sourcePaths = [
      ...(project.getModelPaths() ?? []),
      ...(project.getMacroPaths() ?? []),
      ...(project.getSeedPaths() ?? []),
    ];
    // The paths dbt writes, which the watcher skips.
    const written = [
      project.getTargetPath(),
      project.getPackageInstallPath(),
      path.join(project.projectRoot.fsPath, "package-lock.yml"),
    ].filter((p): p is string => typeof p === "string" && p.length > 0);
    return (
      sourcePaths.some((sourcePath) => isPathInside(file, sourcePath)) &&
      !written.some((writtenPath) => isPathInside(file, writtenPath))
    );
  }

  private record(project: DBTProject, file: string, heard: boolean): void {
    const root = project.projectRoot.fsPath;
    if (heard) {
      this.misses.set(root, 0);
      return;
    }
    const misses = (this.misses.get(root) ?? 0) + 1;
    this.misses.set(root, misses);
    this.terminal.debug(
      "SourceWatcherCheck",
      `No file change reported for the save of ${file} in ${root} (${misses} in a row)`,
    );
    if (
      misses >= SourceWatcherCheck.MISSES_TO_SUGGEST &&
      !this.suggested.has(root)
    ) {
      this.suggested.add(root);
      void this.suggest(project);
    }
  }

  private async suggest(project: DBTProject): Promise<void> {
    if (
      this.dbtProjectContainer.getFromGlobalState(
        SourceWatcherCheck.DISMISSED_KEY,
      )
    ) {
      return;
    }
    this.terminal.debug(
      "SourceWatcherCheck",
      `Suggesting a re-parse of ${project.projectRoot.fsPath}`,
    );
    this.telemetry.sendTelemetryEvent("sourceWatcherSilent", {
      action: "shown",
    });
    const choice = await window.showInformationMessage(
      `Saved changes in ${project.getProjectName()} aren't reaching Power User for dbt: file change events don't arrive here (as on a folder mounted into a container from the Windows drive). Re-parse to see them, and run "Power User for dbt: Re-parse project" after later edits.`,
      SourceWatcherCheck.REPARSE,
      SourceWatcherCheck.DONT_SHOW_AGAIN,
    );
    if (choice === SourceWatcherCheck.REPARSE) {
      this.telemetry.sendTelemetryEvent("sourceWatcherSilent", {
        action: "reparse",
      });
      await commands.executeCommand(
        "dbtPowerUser.reparseProject",
        project.projectRoot,
      );
    } else if (choice === SourceWatcherCheck.DONT_SHOW_AGAIN) {
      this.telemetry.sendTelemetryEvent("sourceWatcherSilent", {
        action: "dontShowAgain",
      });
      this.dbtProjectContainer.setToGlobalState(
        SourceWatcherCheck.DISMISSED_KEY,
        true,
      );
    }
  }
}

/** A file's mtime and size, as dbt-integration's watcher compares them. */
function fileState(file: string): string {
  try {
    const stat = statSync(file, { throwIfNoEntry: false });
    return stat ? `${stat.mtimeMs}:${stat.size}` : "missing";
  } catch {
    return "unreadable";
  }
}
