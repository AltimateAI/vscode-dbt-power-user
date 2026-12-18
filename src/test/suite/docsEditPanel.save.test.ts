import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  jest,
} from "@jest/globals";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import * as path from "path";
import { Uri, window } from "vscode";
import { DocsEditViewPanel } from "../../webview_provider/docsEditPanel";

describe("the documentation editor's save", () => {
  let root: string;
  let project: {
    projectRoot: Uri;
    getAdapterType: () => string;
    parseUnlessWatcherReports: jest.Mock;
  };
  let panel: DocsEditViewPanel;

  const save = (patchPath: string) =>
    (
      panel as unknown as {
        saveDocumentation: (message: unknown, id: string) => Promise<void>;
      }
    ).saveDocumentation(
      {
        name: "orders",
        description: "One row per order.",
        columns: [],
        patchPath,
        filePath: path.join(root, "models", "orders.sql"),
      },
      "",
    );

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "docs-save-"));
    mkdirSync(path.join(root, "models"));
    project = {
      projectRoot: Uri.file(root),
      getAdapterType: () => "postgres",
      parseUnlessWatcherReports: jest.fn(),
    };
    panel = Object.create(DocsEditViewPanel.prototype);
    Object.assign(panel, {
      dbtProjectContainer: { findDBTProject: () => project },
      telemetry: {
        sendTelemetryError: jest.fn(),
        sendTelemetryEvent: jest.fn(),
      },
      terminal: { error: jest.fn(), debug: jest.fn() },
    });
    (window as unknown as { activeTextEditor: unknown }).activeTextEditor = {
      document: { uri: Uri.file(path.join(root, "models", "orders.sql")) },
    };
  });

  afterEach(() => {
    (window as unknown as { activeTextEditor: unknown }).activeTextEditor =
      undefined;
    rmSync(root, { recursive: true, force: true });
  });

  it("parses the project unless the watcher reports the new file", async () => {
    await save("models/schema.yml");

    expect(
      readFileSync(path.join(root, "models", "schema.yml"), "utf8"),
    ).toContain("name: orders");
    expect(project.parseUnlessWatcherReports).toHaveBeenCalledTimes(1);
  });

  it("asks for no parse when the save fails", async () => {
    await save("missing-folder/schema.yml");

    expect(window.showErrorMessage).toHaveBeenCalled();
    expect(project.parseUnlessWatcherReports).not.toHaveBeenCalled();
  });
});
