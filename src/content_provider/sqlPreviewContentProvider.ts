import { readFileSync, statSync } from "fs";
import {
  CancellationError,
  CancellationToken,
  Disposable,
  Event,
  EventEmitter,
  ProgressLocation,
  TextDocument,
  TextDocumentChangeEvent,
  TextDocumentContentProvider,
  Uri,
  window,
  workspace,
} from "vscode";
import { DBTProjectContainer } from "../dbt_client/dbtProjectContainer";
import { TelemetryService } from "../telemetry";
import path = require("path");

const TROUBLESHOOTING_URL = "https://docs.myaltimate.com/troubleshooting/";

export class SqlPreviewContentProvider
  implements TextDocumentContentProvider, Disposable
{
  static readonly SCHEME = "query-preview";

  private _onDidChange = new EventEmitter<Uri>();
  private compilationDocs = new Map<string, Uri>();
  private openingPreviews = new Map<string, Disposable>();
  private refreshOnOpen = new Set<string>();
  /** The previews in a visible editor, as of the last change to those. */
  private onScreen = new Set<string>();
  private subscriptions: Disposable[] = [];
  private debounceTimers: Map<string, NodeJS.Timeout> = new Map();
  /**
   * For each preview, what its latest request was made against: the version of
   * the file, as a modification time, and whether the node could answer for
   * it. A preview whose latest request did not use the node is the one a fresh
   * manifest can improve.
   */
  private requested: Map<string, { savedAt: number; usedNode: boolean }> =
    new Map();

  constructor(
    private dbtProjectContainer: DBTProjectContainer,
    private telemetry: TelemetryService,
  ) {
    // Register a single global listener for all document changes
    this.subscriptions.push(
      workspace.onDidChangeTextDocument((e: TextDocumentChangeEvent) => {
        // Check if this document has an associated preview
        const fileUriString = e.document.uri.toString();
        for (const [
          previewUriString,
          previewUri,
        ] of this.compilationDocs.entries()) {
          const actualFileUri = previewUri.with({ scheme: "file" });
          if (actualFileUri.toString() === fileUriString) {
            // Debounce the update
            const existingTimer = this.debounceTimers.get(previewUriString);
            if (existingTimer) {
              clearTimeout(existingTimer);
            }
            const timer = setTimeout(() => {
              this._onDidChange.fire(previewUri);
              this.debounceTimers.delete(previewUriString);
            }, 500);
            this.debounceTimers.set(previewUriString, timer);
            break;
          }
        }
      }),
    );

    // VS Code ignores changes between requesting the initial content and
    // opening the document. Deliver a registration in that gap on open.
    this.subscriptions.push(
      workspace.onDidOpenTextDocument(({ uri }) => {
        const key = uri.toString();
        this.openingPreviews.get(key)?.dispose();
        this.openingPreviews.delete(key);
        if (this.refreshOnOpen.delete(key)) {
          this._onDidChange.fire(uri);
        }
      }),
      this.dbtProjectContainer.onProjectRegisteredUnregistered(
        ({ registered, root }) => {
          if (!registered) {
            return;
          }
          const matches = (uri: Uri) =>
            this.dbtProjectContainer.findDBTProject(Uri.file(uri.fsPath))
              ?.projectRoot === root;
          const opening = new Map(this.compilationDocs);
          for (const { uri } of workspace.textDocuments) {
            if (uri.scheme === SqlPreviewContentProvider.SCHEME) {
              opening.delete(uri.toString());
              if (matches(uri)) {
                this._onDidChange.fire(uri);
              }
            }
          }
          for (const [key, uri] of opening) {
            if (matches(uri)) {
              this.refreshOnOpen.add(key);
            }
          }
        },
      ),
    );

    // A preview that fell back to the editor text because the manifest had not
    // caught up with the file is out of date as soon as it has: the node is
    // available now and carries the identity the editor text cannot. Nothing
    // else re-requests the preview, so without this a save leaves the
    // placeholder identity on screen until the next keystroke.
    this.subscriptions.push(
      this.dbtProjectContainer.onManifestChanged(() =>
        this.refreshPreviewsTheNodeCanNowAnswer(),
      ),
    );

    // Clean up when editors are closed, not when text documents are closed
    // This prevents premature cleanup during document lifecycle events
    this.subscriptions.push(
      window.onDidChangeVisibleTextEditors(() => this.followPreviewsOnScreen()),
    );
    // Previews stay on screen when the extension host restarts.
    this.followPreviewsOnScreen();
  }

  /**
   * Drops the previews that left the screen, and refreshes the ones that came
   * back to it.
   *
   * VS Code keeps the document of a hidden preview, and that of a closed one
   * for a few minutes, and shows it again without asking for its content.
   */
  private followPreviewsOnScreen(): void {
    const wasOnScreen = this.onScreen;
    this.onScreen = new Set();
    for (const { document } of window.visibleTextEditors) {
      const { uri } = document;
      if (uri.scheme !== SqlPreviewContentProvider.SCHEME) {
        continue;
      }
      const key = uri.toString();
      this.onScreen.add(key);
      if (!this.compilationDocs.has(key)) {
        this.compilationDocs.set(key, uri);
        this._onDidChange.fire(uri);
      }
    }
    // A preview that was never on screen is still on its way there: other
    // editors can change between opening its document and showing it.
    for (const key of wasOnScreen) {
      if (!this.onScreen.has(key)) {
        this.removePreview(key);
      }
    }
  }

  private removePreview(key: string): void {
    this.refreshOnOpen.delete(key);
    this.compilationDocs.delete(key);
    this.requested.delete(key);
    clearTimeout(this.debounceTimers.get(key));
    this.debounceTimers.delete(key);
  }

  dispose(): void {
    for (const opening of this.openingPreviews.values()) {
      opening.dispose();
    }
    this.openingPreviews.clear();
    this._onDidChange.dispose();
    for (const subscription of this.subscriptions) {
      subscription.dispose();
    }
    for (const timer of this.debounceTimers.values()) {
      clearTimeout(timer);
    }
    this.debounceTimers.clear();
  }

  get onDidChange(): Event<Uri> {
    return this._onDidChange.event;
  }

  provideTextDocumentContent(
    uri: Uri,
    token: CancellationToken,
  ): string | Thenable<string> {
    if (token.isCancellationRequested) {
      throw new CancellationError();
    }
    const uriString = uri.toString();
    if (
      !workspace.textDocuments.some((doc) => doc.uri.toString() === uriString)
    ) {
      // Track this preview document for change detection
      this.compilationDocs.set(uriString, uri);
      this.openingPreviews.get(uriString)?.dispose();
      const cancellation = token.onCancellationRequested(() => {
        cancellation.dispose();
        this.openingPreviews.delete(uriString);
        this.removePreview(uriString);
      });
      this.openingPreviews.set(uriString, cancellation);
    }
    return window.withProgress(
      {
        location: ProgressLocation.Notification,
        title: "Compiling dbt model...",
        cancellable: false,
      },
      async () => await this.requestCompilation(uri, token),
    );
  }

  /**
   * Re-request every preview that was built from editor text and whose model's
   * node has since become usable.
   *
   * Only a preview whose content would change is re-requested, and only once
   * per saved version of its file, so a compile that rewrites
   * `target/manifest.json` — which is what `dbt compile` does on the
   * command-line integrations — cannot drive this round in a circle.
   */
  private refreshPreviewsTheNodeCanNowAnswer(): void {
    for (const [uriString, previewUri] of this.compilationDocs.entries()) {
      const fsPath = previewUri.fsPath;
      const savedAt = this.savedAt(fsPath);
      if (savedAt === undefined) {
        continue;
      }
      const requested = this.requested.get(uriString);
      if (requested?.savedAt === savedAt && requested.usedNode) {
        continue;
      }
      const project = this.dbtProjectContainer.findDBTProject(Uri.file(fsPath));
      const canUseNode = project?.previewCanUseNode(
        fsPath,
        path.basename(fsPath, ".sql"),
        savedAt,
        this.findOpenDocument(previewUri)?.isDirty === true,
      );
      if (canUseNode !== true) {
        continue;
      }
      // Recorded before the request goes out, not after: the compile it leads
      // to rewrites `target/manifest.json` on the command-line integrations,
      // and that is another manifest change arriving here.
      this.recordRequest(uriString, savedAt, true);
      this._onDidChange.fire(previewUri);
    }
  }

  /**
   * Notes what a request now going out was made against.
   *
   * Written when the request is made rather than when it comes back, because
   * requests overlap — an edit and a manifest change can each have one in
   * flight — and the one that returns last is not the one that asked last. A
   * request made for an older version of the file says nothing about a newer
   * one, so it leaves the newer one's record alone.
   */
  private recordRequest(
    uriString: string,
    savedAt: number,
    usedNode: boolean,
  ): void {
    const recorded = this.requested.get(uriString);
    if (recorded !== undefined && recorded.savedAt > savedAt) {
      return;
    }
    this.requested.set(uriString, { savedAt, usedNode });
  }

  /**
   * When the file was last written, or undefined for a file no version can be
   * read from. The preview answers for that one with the editor text and
   * records nothing about it, rather than standing in a sentinel that the
   * ordering in `recordRequest` would then never be able to replace.
   */
  private savedAt(fsPath: string): number | undefined {
    try {
      return statSync(fsPath).mtimeMs;
    } catch (error) {
      return undefined;
    }
  }

  private findOpenDocument(previewUri: Uri): TextDocument | undefined {
    const actualFileUri = previewUri.with({ scheme: "file" });
    return workspace.textDocuments.find(
      (doc) => doc.uri.toString() === actualFileUri.toString(),
    );
  }

  private async requestCompilation(uri: Uri, token: CancellationToken) {
    const uriString = uri.toString();
    try {
      const fsPath = uri.fsPath;
      const modelName = path.basename(fsPath, ".sql");

      // Read from the active document if available, otherwise fall back to file
      const document = this.findOpenDocument(uri);
      const query = document
        ? document.getText()
        : readFileSync(fsPath, "utf8");

      const project = this.dbtProjectContainer.findDBTProject(Uri.file(fsPath));
      if (project === undefined) {
        this.telemetry.sendTelemetryError("sqlPreviewNotLoadingError");
        return `No dbt project is loaded for this file.\n${TROUBLESHOOTING_URL}`;
      }
      this.telemetry.sendTelemetryEvent("requestCompilation");
      await project.refreshProjectConfig();
      if (token.isCancellationRequested) {
        throw new CancellationError();
      }
      // A file the manifest already describes compiles as the node it actually
      // is, so identity-dependent Jinja resolves. Anything else still compiles
      // as written — see `previewCanUseNode`.
      //
      // One reading of when the file was written, for the routing and for the
      // record of it: a save landing during the compile must not be recorded
      // as a version the node was asked about, or it never catches up.
      const savedAt = this.savedAt(fsPath);
      const useNode =
        savedAt !== undefined &&
        project.previewCanUseNode(
          fsPath,
          modelName,
          savedAt,
          document?.isDirty === true,
        );
      if (savedAt !== undefined) {
        this.recordRequest(uriString, savedAt, useNode);
      }
      return await project.compileQueryForPreview(query, modelName, useNode);
    } catch (error: any) {
      if (error instanceof CancellationError) {
        throw error;
      }
      const errorMessage = (error as Error).message;
      window.showErrorMessage(`Error while compiling: ${errorMessage}`);
      return errorMessage;
    }
  }
}
