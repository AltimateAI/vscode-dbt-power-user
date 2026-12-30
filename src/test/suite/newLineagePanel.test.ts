import { PythonException } from "@altimateai/dbt-integration";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  jest,
} from "@jest/globals";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { commands, env, Uri, window, workspace } from "vscode";
import {
  NewLineagePanel,
  REPARSE_PROJECT_COMMAND,
} from "../../webview_provider/newLineagePanel";

// A POSIX test path as the platform writes it ("\\ws\\..." on Windows).
const native = (posixPath: string) => path.join(posixPath);

describe("NewLineagePanel", () => {
  let panel: NewLineagePanel;
  let mockPostMessage: jest.Mock;

  beforeEach(() => {
    mockPostMessage = jest.fn();

    // Create a minimal instance by bypassing the constructor DI.
    // We only need the methods under test and the _panel webview stub.
    panel = Object.create(NewLineagePanel.prototype);
    (panel as any).servedNeighbours = new Map();
    (panel as any).noManifestReportedProjects = new Set();

    // Stub the internal webview panel so postMessage is captured.
    (panel as any)._panel = {
      webview: { postMessage: mockPostMessage },
    };

    // Stub dependencies used by getStartingNode / renderStartingNode
    (panel as any).queryManifestService = {
      getEventByCurrentProject: jest.fn().mockReturnValue(undefined),
      getProject: jest.fn().mockReturnValue(undefined),
    };
    (panel as any).altimate = { enabled: jest.fn().mockReturnValue(false) };
    (panel as any).validationProvider = {
      isAuthenticated: jest.fn().mockReturnValue(false),
    };
    (panel as any).dbtTerminal = {
      info: jest.fn(),
      debug: jest.fn(),
      error: jest.fn(),
    };
  });

  describe("eventMapChanged", () => {
    it("should re-render the starting node when the event map updates", () => {
      const eventMap = new Map();

      panel.eventMapChanged(eventMap);

      // renderStartingNode posts a "render" command to the webview
      expect(mockPostMessage).toHaveBeenCalledWith(
        expect.objectContaining({ command: "render" }),
      );
    });

    it("should not throw when panel is not visible", () => {
      (panel as any)._panel = undefined;
      const eventMap = new Map();

      expect(() => panel.eventMapChanged(eventMap)).not.toThrow();
    });
  });

  describe("getLineageSettings — defaultExpansion cap", () => {
    it("should cap defaultExpansion at 5 when user sets a higher value", async () => {
      const mockConfig = {
        get: jest
          .fn<any>()
          .mockImplementation((key: string, defaultVal: unknown) => {
            if (key === "defaultExpansion") {
              return 10;
            }
            return defaultVal;
          }),
      };
      (workspace.getConfiguration as jest.Mock).mockReturnValue(mockConfig);

      // Call handleCommand with getLineageSettings
      await (panel as any).handleCommand({
        command: "getLineageSettings",
        args: {},
        syncRequestId: "test-sync-1",
      });

      expect(mockPostMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          command: "response",
          args: expect.objectContaining({
            body: expect.objectContaining({
              defaultExpansion: 5,
            }),
          }),
        }),
      );
    });

    it("should pass through defaultExpansion when within limit", async () => {
      const mockConfig = {
        get: jest
          .fn<any>()
          .mockImplementation((key: string, defaultVal: unknown) => {
            if (key === "defaultExpansion") {
              return 3;
            }
            return defaultVal;
          }),
      };
      (workspace.getConfiguration as jest.Mock).mockReturnValue(mockConfig);

      await (panel as any).handleCommand({
        command: "getLineageSettings",
        args: {},
        syncRequestId: "test-sync-2",
      });

      expect(mockPostMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          command: "response",
          args: expect.objectContaining({
            body: expect.objectContaining({
              defaultExpansion: 3,
            }),
          }),
        }),
      );
    });

    it("should use default value of 1 when setting is not configured", async () => {
      const mockConfig = {
        get: jest
          .fn<any>()
          .mockImplementation((_key: string, defaultVal: unknown) => {
            return defaultVal;
          }),
      };
      (workspace.getConfiguration as jest.Mock).mockReturnValue(mockConfig);

      await (panel as any).handleCommand({
        command: "getLineageSettings",
        args: {},
        syncRequestId: "test-sync-3",
      });

      expect(mockPostMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          command: "response",
          args: expect.objectContaining({
            body: expect.objectContaining({
              defaultExpansion: 1,
            }),
          }),
        }),
      );
    });
  });

  describe("getConnectedColumns — a trace that fails", () => {
    const reason =
      "dbt project is not initialized: Could not find profile named 'jaffle_shop_duckdb'";

    beforeEach(() => {
      (panel as any).dbtLineageService = {
        getConnectedColumns: jest
          .fn<any>()
          .mockRejectedValue(new Error(reason)),
      };
      (panel as any).telemetry = { sendTelemetryError: jest.fn() };
    });

    it("answers the webview's request with the reason, so the trace ends", async () => {
      await (panel as any).handleCommand({
        command: "getConnectedColumns",
        args: { params: { targets: [["model.p.customers", "customer_id"]] } },
        syncRequestId: "cll-1",
      });

      // The webview settles a request only when the reply carries its id.
      expect(mockPostMessage).toHaveBeenCalledWith({
        command: "response",
        args: {
          id: "cll-1",
          syncRequestId: "cll-1",
          error: reason,
          status: false,
        },
      });
      expect(window.showErrorMessage).toHaveBeenCalledWith(
        expect.stringContaining(`Unable to generate lineage: ${reason}`),
      );
    });

    it("says dbt's message, not the Python traceback", async () => {
      const dbtMessage =
        "Cannot resolve model reference: the dbt project is not initialized.";
      (panel as any).dbtLineageService.getConnectedColumns.mockRejectedValue(
        new PythonException({
          format: [
            "Traceback (most recent call last):\n",
            '  File "node_python_bridge.py", line 114, in <module>\n',
            `Exception: ${dbtMessage}\n`,
          ],
          exception: {
            message: dbtMessage,
            args: [dbtMessage],
            type: { name: "Exception", module: "builtins" },
            format: [`Exception: ${dbtMessage}\n`],
          },
        }),
      );

      await (panel as any).handleCommand({
        command: "getConnectedColumns",
        args: { params: { targets: [["model.p.customers", "customer_id"]] } },
        syncRequestId: "cll-2",
      });

      expect(mockPostMessage).toHaveBeenCalledWith({
        command: "response",
        args: {
          id: "cll-2",
          syncRequestId: "cll-2",
          error: dbtMessage,
          status: false,
        },
      });
      const calls = (window.showErrorMessage as jest.Mock).mock.calls;
      const shown = calls[calls.length - 1][0] as string;
      expect(shown).toContain(`Unable to generate lineage: ${dbtMessage}`);
      expect(shown).not.toContain("Traceback");
    });

    it("falls back to the traceback when Python's message is empty", async () => {
      // A bare `assert` in Python: str(e) is "", so only the traceback names it.
      const failure = new PythonException({
        format: [
          "Traceback (most recent call last):\n",
          '  File "node_python_bridge.py", line 114, in <module>\n',
          "AssertionError\n",
        ],
        exception: {
          message: "",
          args: [],
          type: { name: "AssertionError", module: "builtins" },
          format: ["AssertionError\n"],
        },
      });
      (panel as any).dbtLineageService.getConnectedColumns.mockRejectedValue(
        failure,
      );

      await (panel as any).handleCommand({
        command: "getConnectedColumns",
        args: { params: { targets: [["model.p.customers", "customer_id"]] } },
        syncRequestId: "cll-3",
      });

      expect(mockPostMessage).toHaveBeenCalledWith({
        command: "response",
        args: {
          id: "cll-3",
          syncRequestId: "cll-3",
          error: failure.message,
          status: false,
        },
      });
      const calls = (window.showErrorMessage as jest.Mock).mock.calls;
      const shown = calls[calls.length - 1][0] as string;
      expect(shown).toContain("Unable to generate lineage: Traceback");
      expect(shown).toContain("AssertionError");
    });
  });

  describe("getStartingNode — telemetry noise on non-dbt files", () => {
    // Manifest is loaded (skips the "No event found" branch) but neither the
    // node map nor the function map contains the active file's name, so control
    // reaches the "No node found for <name>" dbtTerminal.info call.
    const eventWithNoMatch = {
      event: {
        nodeMetaMap: { lookupByBaseName: jest.fn().mockReturnValue(undefined) },
        functionMetaMap: { get: jest.fn().mockReturnValue(undefined) },
      },
    };

    const setActiveFile = (fileName: string) => {
      (window as any).activeTextEditor = {
        document: { fileName, uri: { path: fileName } },
      };
    };

    beforeEach(() => {
      (panel as any).queryManifestService.getEventByCurrentProject = jest
        .fn()
        .mockReturnValue(eventWithNoMatch);
      (panel as any).dbtLineageService = { createTable: jest.fn() };
    });

    it("does NOT send telemetry when the active file is a non-dbt file", () => {
      // A shell script can never be a dbt node — this event is pure noise and
      // accounts for the bulk of the in-the-wild Lineage:getStartingNode volume.
      setActiveFile("/ws/scripts/etc-backfill_6.sh");

      (panel as any).getStartingNode();

      // dbtTerminal.info(name, message, sendTelemetry): the 3rd arg must be false.
      expect((panel as any).dbtTerminal.info).toHaveBeenCalledWith(
        "Lineage:getStartingNode",
        expect.stringContaining("No node found"),
        false,
      );
    });

    it("still sends telemetry for a dbt file with no matching node", () => {
      // A .sql file with no node IS a legitimate diagnostic — keep telemetry.
      setActiveFile("/ws/models/orphan.sql");

      (panel as any).getStartingNode();

      expect((panel as any).dbtTerminal.info).toHaveBeenCalledWith(
        "Lineage:getStartingNode",
        expect.stringContaining("No node found"),
        true,
      );
    });
  });

  describe("getStartingNode — missing manifest telemetry", () => {
    type MissingManifestPanel = {
      queryManifestService: {
        getEventByCurrentProject: jest.Mock;
        getProject: jest.Mock;
      };
      dbtTerminal: { info: jest.Mock };
      getNoGraphState: jest.Mock;
      getStartingNode: () => unknown;
      eventMapChanged: (eventMap: Map<string, unknown>) => void;
    };

    const manifestEvent = {
      event: {
        nodeMetaMap: { lookupByBaseName: jest.fn().mockReturnValue(undefined) },
        functionMetaMap: { get: jest.fn().mockReturnValue(undefined) },
      },
    };
    let testPanel: MissingManifestPanel;
    const testWindow = window as unknown as { activeTextEditor: unknown };

    beforeEach(() => {
      testPanel = panel as unknown as MissingManifestPanel;
      testWindow.activeTextEditor = undefined;
      testPanel.getNoGraphState = jest.fn().mockReturnValue({});
    });

    it("logs once while a project has no manifest and resets when it appears", () => {
      const getProject = jest
        .fn()
        .mockReturnValue({ projectRoot: { fsPath: "/ws/project-a" } });
      testPanel.queryManifestService.getProject = getProject;
      testPanel.queryManifestService.getEventByCurrentProject = jest
        .fn()
        .mockReturnValue(undefined);

      testPanel.getStartingNode();
      testPanel.getStartingNode();
      testPanel.getStartingNode();

      expect(testPanel.dbtTerminal.info).toHaveBeenCalledTimes(1);
      expect(testPanel.dbtTerminal.info).toHaveBeenCalledWith(
        "Lineage:getStartingNode",
        "No event found",
      );

      // The manifest becomes available, so the next missing-manifest state is
      // a new state change and should be reported once again.
      testPanel.queryManifestService.getEventByCurrentProject = jest
        .fn()
        .mockReturnValue(manifestEvent);
      testPanel.getStartingNode();

      testPanel.queryManifestService.getEventByCurrentProject = jest
        .fn()
        .mockReturnValue(undefined);
      testPanel.getStartingNode();
      testPanel.getStartingNode();

      expect(testPanel.dbtTerminal.info).toHaveBeenCalledTimes(2);
    });

    it("resets reported state when eventMapChanged receives a project while another project is active", () => {
      const getProject = jest
        .fn()
        .mockReturnValue({ projectRoot: { fsPath: "/ws/project-a" } });
      testPanel.queryManifestService.getProject = getProject;
      testPanel.queryManifestService.getEventByCurrentProject = jest
        .fn()
        .mockReturnValue(undefined);

      testPanel.getStartingNode();
      expect(testPanel.dbtTerminal.info).toHaveBeenCalledTimes(1);

      // Switch to project B (already has a manifest) while project A's manifest arrives.
      getProject.mockReturnValue({ projectRoot: { fsPath: "/ws/project-b" } });
      testPanel.queryManifestService.getEventByCurrentProject = jest
        .fn()
        .mockReturnValue(manifestEvent);
      testPanel.eventMapChanged(new Map([["/ws/project-a", manifestEvent]]));

      // Switching back to project A when its manifest is later lost logs again.
      getProject.mockReturnValue({ projectRoot: { fsPath: "/ws/project-a" } });
      testPanel.queryManifestService.getEventByCurrentProject = jest
        .fn()
        .mockReturnValue(undefined);
      testPanel.getStartingNode();
      testPanel.getStartingNode();

      expect(testPanel.dbtTerminal.info).toHaveBeenCalledTimes(2);
    });

    it("logs separately for each project without a manifest", () => {
      const getProject = jest
        .fn()
        .mockReturnValue({ projectRoot: { fsPath: "/ws/project-a" } });
      testPanel.queryManifestService.getProject = getProject;
      testPanel.queryManifestService.getEventByCurrentProject = jest
        .fn()
        .mockReturnValue(undefined);

      testPanel.getStartingNode();
      testPanel.getStartingNode();
      expect(testPanel.dbtTerminal.info).toHaveBeenCalledTimes(1);

      getProject.mockReturnValue({ projectRoot: { fsPath: "/ws/project-b" } });
      testPanel.getStartingNode();
      testPanel.getStartingNode();
      expect(testPanel.dbtTerminal.info).toHaveBeenCalledTimes(2);

      testPanel.getStartingNode();
      expect(testPanel.dbtTerminal.info).toHaveBeenCalledTimes(2);
    });
  });
});

describe("NewLineagePanel — source YAML rooting", () => {
  let panel: NewLineagePanel;

  // Build a fake TextEditor over a source YAML body.
  const makeEditor = (filePath: string, body: string, cursorLine = 0) => {
    const lines = body.split("\n");
    return {
      document: {
        fileName: filePath,
        uri: { fsPath: filePath, path: filePath },
        lineCount: lines.length,
        lineAt: (line: number) => ({ text: lines[line] ?? "" }),
        getText: () => body,
      },
      selection: { active: { line: cursorLine } },
    };
  };

  const sourceTable = (name: string, filePath: string) => ({
    name,
    identifier: name,
    path: filePath,
    description: "",
    columns: {},
  });

  const makeEvent = (sourceMetaMap: Map<string, any>) => ({
    event: {
      sourceMetaMap,
      nodeMetaMap: { lookupByBaseName: jest.fn().mockReturnValue(undefined) },
      functionMetaMap: new Map(),
    },
  });

  beforeEach(() => {
    panel = Object.create(NewLineagePanel.prototype);
    (panel as any).servedNeighbours = new Map();
    (panel as any).noManifestReportedProjects = new Set();
    (panel as any)._panel = { webview: { postMessage: jest.fn() } };
    (panel as any).altimate = { enabled: jest.fn().mockReturnValue(false) };
    (panel as any).validationProvider = {
      isAuthenticated: jest.fn().mockReturnValue(false),
    };
    (panel as any).dbtTerminal = {
      info: jest.fn(),
      debug: jest.fn(),
      error: jest.fn(),
    };
    (panel as any).dbtLineageService = {
      createTable: jest.fn((_e: unknown, _u: unknown, key: string) => ({
        table: key,
      })),
    };
    (window as any).activeTextEditor = undefined;
  });

  afterEach(() => {
    (window as any).activeTextEditor = undefined;
  });

  it("builds the source.<pkg>.<source>.<table> key for tables in a file", () => {
    const filePath = "/proj/models/sources/identifies.yml";
    const sourceMetaMap = new Map([
      [
        "segment_website_production",
        {
          package_name: "proj",
          name: "segment_website_production",
          tables: [sourceTable("identifies", filePath)],
        },
      ],
    ]);
    const matches = (panel as any).getSourceTablesForFile(
      sourceMetaMap,
      filePath,
    );
    expect(matches).toHaveLength(1);
    expect(matches[0].key).toBe(
      "source.proj.segment_website_production.identifies",
    );
  });

  it("roots automatically at the only source table in the file", () => {
    const filePath = "/proj/models/sources/identifies.yml";
    const sourceMetaMap = new Map([
      [
        "segment_website_production",
        {
          package_name: "proj",
          name: "segment_website_production",
          tables: [sourceTable("identifies", filePath)],
        },
      ],
    ]);
    (panel as any).queryManifestService = {
      getEventByCurrentProject: jest
        .fn()
        .mockReturnValue(makeEvent(sourceMetaMap)),
      getProject: jest.fn().mockReturnValue(undefined),
    };
    (window as any).activeTextEditor = makeEditor(
      filePath,
      "sources:\n  - name: segment_website_production\n    tables:\n      - name: identifies\n",
    );

    const result = (panel as any).getStartingNode();

    expect(result.node).toEqual({
      table: "source.proj.segment_website_production.identifies",
    });
    expect((panel as any).dbtLineageService.createTable).toHaveBeenCalledWith(
      expect.anything(),
      filePath,
      "source.proj.segment_website_production.identifies",
    );
  });

  it("roots the same way for a .yaml file (not just .yml)", () => {
    const filePath = "/proj/models/sources/identifies.yaml";
    const sourceMetaMap = new Map([
      [
        "segment_website_production",
        {
          package_name: "proj",
          name: "segment_website_production",
          tables: [sourceTable("identifies", filePath)],
        },
      ],
    ]);
    (panel as any).queryManifestService = {
      getEventByCurrentProject: jest
        .fn()
        .mockReturnValue(makeEvent(sourceMetaMap)),
      getProject: jest.fn().mockReturnValue(undefined),
    };
    (window as any).activeTextEditor = makeEditor(
      filePath,
      "sources:\n  - name: segment_website_production\n    tables:\n      - name: identifies\n",
    );

    const result = (panel as any).getStartingNode();

    expect(result.node).toEqual({
      table: "source.proj.segment_website_production.identifies",
    });
    expect((panel as any).dbtLineageService.createTable).toHaveBeenCalledWith(
      expect.anything(),
      filePath,
      "source.proj.segment_website_production.identifies",
    );
  });

  it("picks the source table the cursor sits within when the file has many", () => {
    const filePath = "/proj/models/sources/multi.yml";
    const body = [
      "sources:",
      "  - name: seg",
      "    tables:",
      "      - name: identifies", // line 3
      "      - name: tracks", //      line 4
      "      - name: pages", //       line 5
    ].join("\n");
    const sourceMetaMap = new Map([
      [
        "seg",
        {
          package_name: "proj",
          name: "seg",
          tables: [
            sourceTable("identifies", filePath),
            sourceTable("tracks", filePath),
            sourceTable("pages", filePath),
          ],
        },
      ],
    ]);
    (panel as any).queryManifestService = {
      getEventByCurrentProject: jest
        .fn()
        .mockReturnValue(makeEvent(sourceMetaMap)),
      getProject: jest.fn().mockReturnValue(undefined),
    };
    // Cursor on line 4 → the "tracks" table.
    (window as any).activeTextEditor = makeEditor(filePath, body, 4);

    const result = (panel as any).getStartingNode();

    expect(result.node).toEqual({ table: "source.proj.seg.tracks" });
  });

  it("falls back to the first table when the cursor is above every declaration", () => {
    const filePath = "/proj/models/sources/multi.yml";
    const body = [
      "sources:",
      "  - name: seg",
      "    tables:",
      "      - name: identifies",
      "      - name: tracks",
    ].join("\n");
    const sourceMetaMap = new Map([
      [
        "seg",
        {
          package_name: "proj",
          name: "seg",
          tables: [
            sourceTable("identifies", filePath),
            sourceTable("tracks", filePath),
          ],
        },
      ],
    ]);
    (panel as any).queryManifestService = {
      getEventByCurrentProject: jest
        .fn()
        .mockReturnValue(makeEvent(sourceMetaMap)),
      getProject: jest.fn().mockReturnValue(undefined),
    };
    // Cursor on line 0 (the `sources:` line), above any table name.
    (window as any).activeTextEditor = makeEditor(filePath, body, 0);

    const result = (panel as any).getStartingNode();

    expect(result.node).toEqual({ table: "source.proj.seg.identifies" });
  });

  it("does not mistake a source-level name for a table declaration", () => {
    const filePath = "/proj/models/sources/pages.yml";
    // The SOURCE is named "pages" and one of its TABLES is also named
    // "pages". With a plain line regex the source-level `- name: pages`
    // (line 1) would anchor the table, so a cursor on the `tables:` line
    // (line 2) would wrongly pick "pages"; the AST walk only sees table
    // declarations, so nothing is at-or-above the cursor and the panel
    // falls back to the file's first table.
    const body = [
      "sources:",
      "  - name: pages",
      "    tables:",
      "      - name: identifies",
      "      - name: pages",
    ].join("\n");
    const sourceMetaMap = new Map([
      [
        "pages",
        {
          package_name: "proj",
          name: "pages",
          tables: [
            sourceTable("identifies", filePath),
            sourceTable("pages", filePath),
          ],
        },
      ],
    ]);
    (panel as any).queryManifestService = {
      getEventByCurrentProject: jest
        .fn()
        .mockReturnValue(makeEvent(sourceMetaMap)),
      getProject: jest.fn().mockReturnValue(undefined),
    };
    (window as any).activeTextEditor = makeEditor(filePath, body, 2);

    const result = (panel as any).getStartingNode();

    expect(result.node).toEqual({ table: "source.proj.pages.identifies" });
  });

  it("disambiguates the same table name declared under two sources in one file", () => {
    const filePath = "/proj/models/sources/events.yml";
    const body = [
      "sources:",
      "  - name: seg",
      "    tables:",
      "      - name: events", // line 3
      "  - name: ga",
      "    tables:",
      "      - name: events", // line 6
    ].join("\n");
    const sourceMetaMap = new Map([
      [
        "seg",
        {
          package_name: "proj",
          name: "seg",
          tables: [sourceTable("events", filePath)],
        },
      ],
      [
        "ga",
        {
          package_name: "proj",
          name: "ga",
          tables: [sourceTable("events", filePath)],
        },
      ],
    ]);
    (panel as any).queryManifestService = {
      getEventByCurrentProject: jest
        .fn()
        .mockReturnValue(makeEvent(sourceMetaMap)),
      getProject: jest.fn().mockReturnValue(undefined),
    };
    // Cursor on line 6 → ga's "events", not seg's (a name-only lookup
    // would find seg's declaration line for both candidates).
    (window as any).activeTextEditor = makeEditor(filePath, body, 6);

    const result = (panel as any).getStartingNode();

    expect(result.node).toEqual({ table: "source.proj.ga.events" });
  });

  it("records lastRenderedSourceKey even when createTable returns undefined", () => {
    const filePath = "/proj/models/sources/identifies.yml";
    const sourceMetaMap = new Map([
      [
        "seg",
        {
          package_name: "proj",
          name: "seg",
          tables: [sourceTable("identifies", filePath)],
        },
      ],
    ]);
    (panel as any).queryManifestService = {
      getEventByCurrentProject: jest
        .fn()
        .mockReturnValue(makeEvent(sourceMetaMap)),
      getProject: jest.fn().mockReturnValue(undefined),
    };
    (panel as any).dbtLineageService = {
      createTable: jest.fn().mockReturnValue(undefined),
    };
    (window as any).activeTextEditor = makeEditor(
      filePath,
      "sources:\n  - name: seg\n    tables:\n      - name: identifies\n",
    );

    (panel as any).getStartingNode();

    // The selection guard compares against this key; leaving it undefined on
    // a failed createTable would re-trigger a full render on every cursor
    // move until the service call succeeds.
    expect((panel as any).lastRenderedSourceKey).toBe(
      "source.proj.seg.identifies",
    );
  });

  it("resolves the source only once per cursor-move render", () => {
    const filePath = "/proj/models/sources/identifies.yml";
    const sourceMetaMap = new Map([
      [
        "seg",
        {
          package_name: "proj",
          name: "seg",
          tables: [sourceTable("identifies", filePath)],
        },
      ],
    ]);
    (panel as any).queryManifestService = {
      getEventByCurrentProject: jest
        .fn()
        .mockReturnValue(makeEvent(sourceMetaMap)),
      getProject: jest.fn().mockReturnValue(undefined),
    };
    const editor = makeEditor(
      filePath,
      "sources:\n  - name: seg\n    tables:\n      - name: identifies\n",
      3,
    );
    (window as any).activeTextEditor = editor;
    const resolveSpy = jest.spyOn(
      panel as any,
      "resolveSourceStartingNode" as any,
    );

    (panel as any).changedTextEditorSelection(editor);

    // The guard's resolution is threaded into the render path; without the
    // threading this is 2 (guard + getStartingNode), iterating
    // sourceMetaMap twice per cursor move.
    expect(resolveSpy).toHaveBeenCalledTimes(1);
    expect((panel as any)._panel.webview.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        command: "render",
        args: expect.objectContaining({
          node: { table: "source.proj.seg.identifies" },
        }),
      }),
    );
  });

  it("shows the missing-lineage message for a YAML that defines no source in this file", () => {
    const filePath = "/proj/models/staging/schema.yml";
    // The only source lives in a different file.
    const sourceMetaMap = new Map([
      [
        "seg",
        {
          package_name: "proj",
          name: "seg",
          tables: [sourceTable("identifies", "/proj/models/sources/other.yml")],
        },
      ],
    ]);
    (panel as any).queryManifestService = {
      getEventByCurrentProject: jest
        .fn()
        .mockReturnValue(makeEvent(sourceMetaMap)),
      getProject: jest.fn().mockReturnValue(undefined),
    };
    (window as any).activeTextEditor = makeEditor(
      filePath,
      "models:\n  - name: stg_orders\n",
    );

    const result = (panel as any).getStartingNode();

    expect(result.node).toBeUndefined();
    expect(result.missingLineageMessage?.message).toContain("A valid dbt file");
    expect(result.lineageCard).toBeUndefined();
    expect((panel as any).dbtLineageService.createTable).not.toHaveBeenCalled();
  });
});

describe("NewLineagePanel — lineage telemetry", () => {
  let panel: NewLineagePanel;
  let blocking: { message: string; category: string } | undefined;
  let phase: string;
  let event: any;
  let sendTelemetryEvent: jest.Mock;
  let sendTelemetryError: jest.Mock;

  const DBT_NOT_FOUND =
    "dbt configuration is invalid : dbt not found. Please install dbt to use this extension.";
  const MISSING_REF =
    "There is a problem in your dbt project. Compilation failed: Compilation Error Model 'orders' depends on a node named 'stg_orderz' which was not found";

  // A loaded project whose node map has the open model and `size` nodes.
  const loadedEvent = (size: number) => ({
    event: {
      nodeMetaMap: {
        lookupByBaseName: jest
          .fn()
          .mockReturnValue({ unique_id: "model.p.orders" }),
        nodes: () =>
          Array.from({ length: size }, (_, i) => ({
            unique_id: `model.p.m${i}`,
          })),
      },
      functionMetaMap: new Map(),
    },
  });

  const rendered = () =>
    sendTelemetryEvent.mock.calls.filter(
      (call) => call[0] === "lineageRendered",
    );
  const lineageErrors = () =>
    sendTelemetryError.mock.calls.filter(
      (call) => call[0] === "Lineage:getMissingLineageMessage",
    );

  beforeEach(() => {
    blocking = undefined;
    phase = "startup";
    event = undefined;
    sendTelemetryEvent = jest.fn();
    sendTelemetryError = jest.fn();
    panel = Object.create(NewLineagePanel.prototype);
    // The constructor's field initializers, which Object.create skips.
    Object.assign(panel as any, {
      reportedCardKinds: new Set<string>(),
      noManifestReportedProjects: new Set<string>(),
      servedNeighbours: new Map(),
      setupToastShown: false,
      dbtProjectContainer: { getProjects: () => [] },
      reportedErrorKinds: new Set<string>(),
      reportedErrors: new Set<string>(),
      errorEpisodes: new Map(),
      reportedRecoveries: new Set<string>(),
      firstErrorAt: undefined,
      renderReported: false,
    });
    // A retained webview that isn't visible: the panel still renders into it.
    (panel as any)._panel = {
      visible: false,
      webview: { postMessage: jest.fn() },
    };
    (panel as any).telemetry = { sendTelemetryEvent, sendTelemetryError };
    (panel as any).queryManifestService = {
      getEventByCurrentProject: jest.fn(() => event),
      getProject: jest.fn(() => ({
        projectRoot: { fsPath: "/ws" },
        getBlockingDiagnostic: () => blocking,
        getErrorPhase: () => phase,
        // No manifest file on disk in these tests.
        getManifestPath: () => "/ws/target/manifest.json",
      })),
    };
    (panel as any).altimate = { enabled: jest.fn().mockReturnValue(false) };
    (panel as any).validationProvider = {
      isAuthenticated: jest.fn().mockReturnValue(false),
    };
    (panel as any).dbtTerminal = {
      info: jest.fn(),
      debug: jest.fn(),
      error: jest.fn(),
    };
    (panel as any).dbtLineageService = {
      createTable: jest.fn(() => ({ table: "model.p.orders" })),
    };
    (window as any).activeTextEditor = {
      document: {
        fileName: "/ws/models/orders.sql",
        uri: { path: "/ws/models/orders.sql" },
      },
    };
  });

  afterEach(() => {
    (window as any).activeTextEditor = undefined;
  });

  it("sends one error event for an error the panel re-renders many times", () => {
    blocking = { message: DBT_NOT_FOUND, category: "project-config" };
    for (let i = 0; i < 5; i++) {
      panel.eventMapChanged(new Map());
    }

    expect(lineageErrors()).toHaveLength(1);
    expect(lineageErrors()[0][2]).toEqual({
      message: DBT_NOT_FOUND,
      errorKind: "dbt_not_found",
      diagnosticCategory: "project-config",
      errorPhase: "startup",
    });
    // The output channel still logs every render, without telemetry.
    expect((panel as any).dbtTerminal.error).toHaveBeenCalledTimes(5);
    for (const call of (panel as any).dbtTerminal.error.mock.calls) {
      expect(call[3]).toBe(false);
    }
  });

  it("sends one error event per error kind", () => {
    blocking = { message: DBT_NOT_FOUND, category: "project-config" };
    panel.eventMapChanged(new Map());
    blocking = { message: MISSING_REF, category: "manifest-rebuild" };
    panel.eventMapChanged(new Map());
    panel.eventMapChanged(new Map());

    expect(lineageErrors().map((call) => (call[2] as any).errorKind)).toEqual([
      "dbt_not_found",
      "missing_reference",
    ]);
  });

  it("sends exactly one lineageRendered for a session's graphs, rendered while hidden", () => {
    event = loadedEvent(150);
    for (let i = 0; i < 3; i++) {
      panel.eventMapChanged(new Map());
    }

    expect(rendered()).toHaveLength(1);
    expect(rendered()[0][1]).toEqual({
      nodeCountBucket: "100-499",
      staleManifest: "false",
      partialManifest: "false",
      manifestAgeBucket: "none",
      errorKindsBefore: "none",
      errorKind: "none",
      diagnosticCategory: "none",
      errorPhase: "none",
    });
    expect(rendered()[0][2]).toBeUndefined();
    expect(lineageErrors()).toHaveLength(0);
  });

  it("records a startup failure the session recovered from", () => {
    // The project failed its first check: no manifest, an error in the panel.
    blocking = { message: DBT_NOT_FOUND, category: "project-config" };
    panel.eventMapChanged(new Map());
    expect(rendered()).toHaveLength(0);

    // The user fixed it; the project parsed and the graph rendered.
    blocking = undefined;
    event = loadedEvent(12);
    panel.eventMapChanged(new Map());

    expect(rendered()).toHaveLength(1);
    expect(rendered()[0][1]).toEqual({
      nodeCountBucket: "1-99",
      staleManifest: "false",
      partialManifest: "false",
      manifestAgeBucket: "none",
      errorKindsBefore: "dbt_not_found",
      errorKind: "none",
      diagnosticCategory: "none",
      errorPhase: "none",
    });
    expect((rendered()[0][2] as any).msSinceFirstError).toBeGreaterThanOrEqual(
      0,
    );
  });

  it("lists the error kinds seen before the graph in sorted order", () => {
    blocking = {
      message:
        "dbt configuration is invalid : Runtime Error Could not find profile named 'analytics'",
      category: "project-config",
    };
    panel.eventMapChanged(new Map());
    blocking = { message: DBT_NOT_FOUND, category: "project-config" };
    panel.eventMapChanged(new Map());
    blocking = undefined;
    event = loadedEvent(12);
    panel.eventMapChanged(new Map());

    expect((rendered()[0][1] as any).errorKindsBefore).toBe(
      "dbt_not_found,profile",
    );
  });

  it("marks a graph drawn while an error still stands as stale", () => {
    blocking = { message: MISSING_REF, category: "manifest-rebuild" };
    event = loadedEvent(3);
    panel.eventMapChanged(new Map());

    expect(rendered()).toHaveLength(1);
    expect((rendered()[0][1] as any).staleManifest).toBe("true");
    // There is no manifest file to date it by.
    expect((rendered()[0][1] as any).manifestAgeBucket).toBe("unknown");
  });

  it("buckets the age of a stale manifest read from disk", () => {
    blocking = { message: MISSING_REF, category: "manifest-rebuild" };
    event = loadedEvent(3);
    event.event.staleManifest = {
      manifestPath: "/ws/target/manifest.json",
      writtenAt: Date.now() - 3 * 24 * 60 * 60 * 1000,
    };
    panel.eventMapChanged(new Map());

    expect((rendered()[0][1] as any).manifestAgeBucket).toBe("1d-7d");
  });

  it("sends no lineageRendered when the panel has no graph to draw", () => {
    panel.eventMapChanged(new Map());

    expect(rendered()).toHaveLength(0);
  });

  it("reports a non-Error thrown while reading the diagnostics", () => {
    (panel as any).queryManifestService.getProject = jest.fn(() => ({
      getBlockingDiagnostic: () => {
        // The value under test is a thrown non-Error.
        // eslint-disable-next-line no-throw-literal
        throw "diagnostics unavailable";
      },
    }));

    expect(() => panel.eventMapChanged(new Map())).not.toThrow();
    expect(lineageErrors()[0][2]).toEqual({
      message: "diagnostics unavailable",
      errorKind: "other",
      diagnosticCategory: "unknown",
      // This project can't say either.
      errorPhase: "unknown",
    });
  });

  it("sends an error kind again when it comes back after the project loaded", () => {
    blocking = { message: DBT_NOT_FOUND, category: "project-config" };
    panel.eventMapChanged(new Map());
    panel.eventMapChanged(new Map());
    phase = "recheck";
    panel.eventMapChanged(new Map());
    panel.eventMapChanged(new Map());

    expect(
      lineageErrors().map((call) => [
        (call[2] as any).errorKind,
        (call[2] as any).errorPhase,
      ]),
    ).toEqual([
      ["dbt_not_found", "startup"],
      ["dbt_not_found", "recheck"],
    ]);
  });

  it("names the error a stale first graph stands under", () => {
    blocking = { message: MISSING_REF, category: "manifest-rebuild" };
    event = loadedEvent(3);
    panel.eventMapChanged(new Map());

    expect(rendered()[0][1]).toMatchObject({
      staleManifest: "true",
      errorKindsBefore: "none",
      errorKind: "missing_reference",
      diagnosticCategory: "manifest-rebuild",
      errorPhase: "startup",
    });
  });

  describe("lineageRecovered", () => {
    const recovered = () =>
      sendTelemetryEvent.mock.calls.filter(
        (call) => call[0] === "lineageRecovered",
      );

    it("reports a recovery from a startup error with no graph before it", () => {
      blocking = { message: DBT_NOT_FOUND, category: "project-config" };
      panel.eventMapChanged(new Map());
      expect(recovered()).toHaveLength(0);

      blocking = undefined;
      event = loadedEvent(12);
      panel.eventMapChanged(new Map());

      expect(recovered()).toHaveLength(1);
      expect(recovered()[0][1]).toEqual({
        errorKind: "dbt_not_found",
        diagnosticCategory: "project-config",
        errorPhase: "startup",
        graphBefore: "none",
      });
      expect((recovered()[0][2] as any).msSinceError).toBeGreaterThanOrEqual(0);
    });

    it("reports a recovery after the window's first graph, which lineageRendered can't", () => {
      event = loadedEvent(12);
      panel.eventMapChanged(new Map());
      // A later check fails; the graph drawn before stays, out of date.
      phase = "recheck";
      blocking = { message: MISSING_REF, category: "manifest-rebuild" };
      panel.eventMapChanged(new Map());

      blocking = undefined;
      event = loadedEvent(12);
      panel.eventMapChanged(new Map());

      expect(rendered()).toHaveLength(1);
      expect(recovered().map((call) => call[1])).toEqual([
        {
          errorKind: "missing_reference",
          diagnosticCategory: "manifest-rebuild",
          errorPhase: "recheck",
          graphBefore: "stale",
        },
      ]);
    });

    it("takes the first error of the episode, and its phase", () => {
      blocking = { message: DBT_NOT_FOUND, category: "project-config" };
      panel.eventMapChanged(new Map());
      phase = "recheck";
      blocking = { message: MISSING_REF, category: "manifest-rebuild" };
      panel.eventMapChanged(new Map());
      blocking = undefined;
      event = loadedEvent(12);
      panel.eventMapChanged(new Map());

      expect(recovered()[0][1]).toMatchObject({
        errorKind: "dbt_not_found",
        errorPhase: "startup",
      });
    });

    it("doesn't take the manifest the error showed with for a recovery", () => {
      blocking = { message: MISSING_REF, category: "manifest-rebuild" };
      event = loadedEvent(3);
      panel.eventMapChanged(new Map());
      // The error clears as a parse starts; a render meanwhile still draws
      // the old manifest.
      blocking = undefined;
      panel.eventMapChanged(new Map());
      expect(recovered()).toHaveLength(0);

      // The parse ends with a new manifest.
      event = loadedEvent(3);
      panel.eventMapChanged(new Map());
      expect(recovered()).toHaveLength(1);
      expect((recovered()[0][1] as any).graphBefore).toBe("stale");
    });

    it("reports one recovery per error kind and phase", () => {
      for (let i = 0; i < 2; i++) {
        blocking = { message: DBT_NOT_FOUND, category: "project-config" };
        event = undefined;
        panel.eventMapChanged(new Map());
        blocking = undefined;
        event = loadedEvent(1);
        panel.eventMapChanged(new Map());
      }
      expect(recovered()).toHaveLength(1);
    });

    it("keeps each project's errors apart", () => {
      blocking = { message: DBT_NOT_FOUND, category: "project-config" };
      panel.eventMapChanged(new Map());

      // A graph of another, healthy project of the window.
      const getProject = (panel as any).queryManifestService.getProject;
      (panel as any).queryManifestService.getProject = jest.fn(() => ({
        projectRoot: { fsPath: "/other" },
        getBlockingDiagnostic: () => undefined,
        getErrorPhase: () => "startup",
        getManifestPath: () => "/other/target/manifest.json",
      }));
      event = loadedEvent(1);
      panel.eventMapChanged(new Map());
      expect(recovered()).toHaveLength(0);

      (panel as any).queryManifestService.getProject = getProject;
      blocking = undefined;
      event = loadedEvent(1);
      panel.eventMapChanged(new Map());
      expect(recovered()).toHaveLength(1);
    });
  });

  it("still renders when reporting the graph fails", () => {
    event = loadedEvent(1);
    const nodes = jest.fn(() => {
      throw new Error("boom");
    });
    event.event.nodeMetaMap.nodes = nodes;

    expect(() => panel.eventMapChanged(new Map())).not.toThrow();
    expect((panel as any)._panel.webview.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ command: "render" }),
    );
    // The report ran and its failure went to the debug log.
    expect(nodes).toHaveBeenCalled();
    expect((panel as any).dbtTerminal.debug).toHaveBeenCalledWith(
      "Lineage:reportLineageRendered",
      "Could not report the rendered graph",
      expect.any(Error),
    );
    expect(rendered()).toHaveLength(0);
  });
});

describe("NewLineagePanel — stale-graph banner", () => {
  let panel: NewLineagePanel;
  let blocking: { message: string; category: string } | undefined;
  let event: any;
  let postMessage: jest.Mock;

  const MISSING_REF =
    "There is a problem in your dbt project. Compilation failed: Compilation Error in model orders (models/marts/orders.sql)\n  Model 'model.jaffle_shop.orders' (models/marts/orders.sql) depends on a node named 'stg_orderz' which was not found";

  const graphEvent = () => ({
    event: {
      nodeMetaMap: {
        lookupByBaseName: jest
          .fn()
          .mockReturnValue({ unique_id: "model.p.orders" }),
        nodes: () => [],
      },
      functionMetaMap: new Map(),
    },
  });

  const posted = (command: string) =>
    postMessage.mock.calls
      .map((call) => call[0] as { command: string; args: any })
      .filter((message) => message.command === command);

  beforeEach(() => {
    blocking = undefined;
    event = undefined;
    postMessage = jest.fn();
    panel = Object.create(NewLineagePanel.prototype);
    Object.assign(panel as any, {
      reportedCardKinds: new Set<string>(),
      noManifestReportedProjects: new Set<string>(),
      servedNeighbours: new Map(),
      setupToastShown: false,
      dbtProjectContainer: { getProjects: () => [] },
      reportedErrorKinds: new Set<string>(),
      reportedErrors: new Set<string>(),
      errorEpisodes: new Map(),
      reportedRecoveries: new Set<string>(),
      renderReported: false,
      graphDrawn: false,
      postedBanner: undefined,
      reparseAvailable: false,
    });
    (panel as any)._panel = { visible: true, webview: { postMessage } };
    (panel as any).telemetry = {
      sendTelemetryEvent: jest.fn(),
      sendTelemetryError: jest.fn(),
    };
    (panel as any).queryManifestService = {
      getEventByCurrentProject: jest.fn(() => event),
      getProject: jest.fn(() => ({
        projectRoot: { fsPath: "/ws" },
        getProjectName: () => "jaffle_shop",
        getBlockingDiagnostic: () => blocking,
        getManifestPath: () => "/ws/target/manifest.json",
      })),
    };
    (panel as any).validationProvider = {
      isAuthenticated: jest.fn().mockReturnValue(false),
    };
    (panel as any).dbtTerminal = {
      info: jest.fn(),
      debug: jest.fn(),
      error: jest.fn(),
    };
    (panel as any).dbtLineageService = {
      createTable: jest.fn(() => ({ table: "model.p.orders" })),
    };
    (window as any).activeTextEditor = {
      document: {
        fileName: "/ws/models/orders.sql",
        uri: { path: "/ws/models/orders.sql" },
      },
    };
  });

  afterEach(() => {
    (window as any).activeTextEditor = undefined;
    clearTimeout((panel as any).diagnosticsTimer);
    clearInterval((panel as any).ageTimer);
    jest.useRealTimers();
  });

  it("renders a graph drawn under a standing error with the banner", () => {
    blocking = { message: MISSING_REF, category: "manifest-rebuild" };
    event = graphEvent();
    panel.eventMapChanged(new Map());

    const [render] = posted("render");
    expect(render.args.node).toBeDefined();
    expect(render.args.lineageBanner).toMatchObject({
      id: "stale-graph-midsession",
      title: "This graph is from the last successful parse.",
    });
  });

  it("marks a manifest read from disk at startup with its file", () => {
    blocking = {
      message:
        "dbt configuration is invalid : Runtime Error\n  Could not find profile named 'jaffle_shop'",
      category: "project-config",
    };
    event = graphEvent();
    event.event.staleManifest = {
      manifestPath: "/ws/target/manifest.json",
      writtenAt: Date.now() - 5 * 60 * 1000,
    };
    panel.eventMapChanged(new Map());

    expect(posted("render")[0].args.lineageBanner).toMatchObject({
      id: "stale-graph-startup",
      title: "This graph is from target/manifest.json, written 5 minutes ago.",
    });
  });

  it("renders a fresh graph without the banner", () => {
    event = graphEvent();
    panel.eventMapChanged(new Map());

    expect(posted("render")[0].args.lineageBanner).toBeUndefined();
  });

  it("updates only the banner when the diagnostics change, and only when it changes", () => {
    jest.useFakeTimers();
    event = graphEvent();
    panel.eventMapChanged(new Map());

    // A mid-session break: the banner appears over the drawn graph.
    blocking = { message: MISSING_REF, category: "manifest-rebuild" };
    panel.changedDiagnostics();
    jest.advanceTimersByTime(250);
    panel.changedDiagnostics();
    jest.advanceTimersByTime(250);
    expect(posted("lineageBanner")).toHaveLength(1);
    expect(posted("lineageBanner")[0].args.banner.id).toBe(
      "stale-graph-midsession",
    );

    // The fix: the banner clears.
    blocking = undefined;
    panel.changedDiagnostics();
    jest.advanceTimersByTime(250);
    expect(posted("lineageBanner")).toHaveLength(2);
    expect(posted("lineageBanner")[1].args.banner).toBeUndefined();
    // The graph was never re-rendered for it.
    expect(posted("render")).toHaveLength(1);
  });

  it("shows no banner when the diagnostic lookup fails, and still renders the graph", () => {
    const failure = new Error("diagnostics unavailable");
    (panel as any).queryManifestService.getProject = jest.fn(() => ({
      projectRoot: { fsPath: "/ws" },
      getBlockingDiagnostic: () => {
        throw failure;
      },
      getManifestPath: () => "/ws/target/manifest.json",
    }));
    jest.useFakeTimers();
    event = graphEvent();
    panel.eventMapChanged(new Map());
    panel.changedDiagnostics();
    jest.advanceTimersByTime(250);

    const [render] = posted("render");
    expect(render.args.node).toBeDefined();
    expect(render.args.lineageBanner).toBeUndefined();
    expect(posted("lineageBanner")).toHaveLength(0);
    expect((panel as any).dbtTerminal.debug).toHaveBeenCalledWith(
      "Lineage:getStaleGraphBanner",
      "Could not build the stale-graph banner",
      failure,
    );
  });

  it("sends no banner while no graph is drawn", () => {
    blocking = { message: MISSING_REF, category: "manifest-rebuild" };
    panel.eventMapChanged(new Map());
    panel.changedDiagnostics();

    expect(posted("render")[0].args.lineageBanner).toBeUndefined();
    expect(posted("lineageBanner")).toHaveLength(0);
  });

  it("skips diagnostics changes on files outside the drawn project", () => {
    jest.useFakeTimers();
    event = graphEvent();
    panel.eventMapChanged(new Map());
    blocking = { message: MISSING_REF, category: "manifest-rebuild" };
    const build = jest.spyOn(panel as any, "getStaleGraphBanner");

    panel.changedDiagnostics([
      Uri.file("/other/app.ts"),
      Uri.file("/ws-sibling/x.sql"),
    ]);
    jest.advanceTimersByTime(1000);
    expect(build).not.toHaveBeenCalled();
    expect(posted("lineageBanner")).toHaveLength(0);

    panel.changedDiagnostics([Uri.file("/ws/dbt_project.yml")]);
    jest.advanceTimersByTime(250);
    expect(build).toHaveBeenCalledTimes(1);
    expect(posted("lineageBanner")).toHaveLength(1);
  });

  it("builds the banner once for a burst of diagnostics changes", () => {
    jest.useFakeTimers();
    event = graphEvent();
    panel.eventMapChanged(new Map());
    blocking = { message: MISSING_REF, category: "manifest-rebuild" };
    const build = jest.spyOn(panel as any, "getStaleGraphBanner");

    for (let i = 0; i < 5; i++) {
      panel.changedDiagnostics([Uri.file("/ws/models/orders.sql")]);
      jest.advanceTimersByTime(100);
    }
    expect(build).not.toHaveBeenCalled();
    jest.advanceTimersByTime(150);
    expect(build).toHaveBeenCalledTimes(1);
    expect(posted("lineageBanner")).toHaveLength(1);
  });

  it("keeps the banner's age current while it shows, and stops when it clears", () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date(2026, 10, 5, 12, 0, 0));
    blocking = { message: MISSING_REF, category: "manifest-rebuild" };
    event = graphEvent();
    event.event.staleManifest = {
      manifestPath: "/ws/target/manifest.json",
      writtenAt: Date.now() - 30 * 1000,
    };
    panel.eventMapChanged(new Map());
    expect(posted("render")[0].args.lineageBanner.age).toBe(
      "manifest written less than a minute ago",
    );

    jest.advanceTimersByTime(60 * 1000);
    expect(posted("lineageBanner").map((m) => m.args.banner.age)).toEqual([
      "manifest written 1 minute ago",
    ]);
    // The same text a minute later in the hour isn't posted again.
    jest.advanceTimersByTime(60 * 1000);
    expect(posted("lineageBanner")).toHaveLength(2);

    blocking = undefined;
    jest.advanceTimersByTime(60 * 1000);
    expect(posted("lineageBanner")[2].args.banner).toBeUndefined();
    expect((panel as any).ageTimer).toBeUndefined();
    jest.advanceTimersByTime(10 * 60 * 1000);
    expect(posted("lineageBanner")).toHaveLength(3);
  });

  it("keeps following the drawn graph's project after the last editor closes", () => {
    jest.useFakeTimers();
    blocking = { message: MISSING_REF, category: "manifest-rebuild" };
    event = graphEvent();
    event.event.staleManifest = {
      manifestPath: "/ws/target/manifest.json",
      writtenAt: Date.now() - 2 * 60 * 60 * 1000,
    };
    panel.eventMapChanged(new Map());
    expect(posted("render")[0].args.lineageBanner.id).toBe(
      "stale-graph-startup",
    );

    // No editor: the active-editor lookups find no project or event.
    const service = (panel as any).queryManifestService;
    service.getProject = jest.fn(() => undefined);
    service.getEventByCurrentProject = jest.fn(() => undefined);

    // The minute refresh keeps the same notice up.
    jest.advanceTimersByTime(60 * 1000);
    expect(posted("lineageBanner")).toHaveLength(0);

    // The error is fixed outside an editor: the notice still clears.
    blocking = undefined;
    panel.changedDiagnostics([Uri.file("/ws/dbt_project.yml")]);
    jest.advanceTimersByTime(250);
    expect(posted("lineageBanner")).toHaveLength(1);
    expect(posted("lineageBanner")[0].args.banner).toBeUndefined();
  });

  it("stops the banner's timers and posts nothing once the view is disposed", () => {
    jest.useFakeTimers();
    (panel as any)._disposables = [];
    const base = Object.getPrototypeOf(NewLineagePanel.prototype);
    const resolve = jest
      .spyOn(base, "resolveWebviewView")
      .mockImplementation(() => undefined);
    let disposeView: () => void = () => {};
    panel.resolveWebviewView(
      {
        onDidDispose: (listener: () => void) => {
          disposeView = listener;
          return { dispose: () => {} };
        },
      } as any,
      {} as any,
      {} as any,
    );

    blocking = { message: MISSING_REF, category: "manifest-rebuild" };
    event = graphEvent();
    event.event.staleManifest = {
      manifestPath: "/ws/target/manifest.json",
      writtenAt: Date.now() - 30 * 1000,
    };
    panel.eventMapChanged(new Map());
    expect((panel as any).ageTimer).toBeDefined();

    disposeView();
    expect((panel as any).ageTimer).toBeUndefined();
    panel.changedDiagnostics([Uri.file("/ws/dbt_project.yml")]);
    jest.advanceTimersByTime(10 * 60 * 1000);
    expect(posted("lineageBanner")).toHaveLength(0);
    resolve.mockRestore();
  });

  it("offers Try again once the re-parse command is registered", async () => {
    blocking = { message: MISSING_REF, category: "manifest-rebuild" };
    event = graphEvent();
    panel.eventMapChanged(new Map());
    const ids = (banner: any) => banner.actions.map((action: any) => action.id);
    expect(ids(posted("render")[0].args.lineageBanner)).toEqual([
      "openFile",
      "showProblems",
    ]);

    (commands.getCommands as jest.Mock).mockReturnValueOnce(
      Promise.resolve(["other.command", REPARSE_PROJECT_COMMAND]),
    );
    (panel as any).checkReparseAvailable();
    await new Promise((resolve) => setImmediate(resolve));

    expect(ids(posted("lineageBanner")[0].args.banner)).toEqual([
      "openFile",
      "showProblems",
      "tryAgain",
    ]);
  });

  it("starts an error episode when the banner appears over a graph, and reports its recovery", () => {
    jest.useFakeTimers();
    event = graphEvent();
    panel.eventMapChanged(new Map());

    // A mid-session break, seen only through the banner: no render under it.
    blocking = { message: MISSING_REF, category: "manifest-rebuild" };
    panel.changedDiagnostics();
    jest.advanceTimersByTime(250);
    blocking = undefined;
    panel.changedDiagnostics();
    jest.advanceTimersByTime(250);
    expect(posted("render")).toHaveLength(1);

    // The parse after the fix draws a new manifest.
    event = graphEvent();
    panel.eventMapChanged(new Map());

    const sendTelemetryEvent = (panel as any).telemetry
      .sendTelemetryEvent as jest.Mock;
    const recovered = sendTelemetryEvent.mock.calls.filter(
      (call) => call[0] === "lineageRecovered",
    );
    expect(recovered.map((call) => call[1])).toEqual([
      {
        errorKind: "missing_reference",
        diagnosticCategory: "manifest-rebuild",
        // This project doesn't say.
        errorPhase: "unknown",
        graphBefore: "stale",
      },
    ]);
  });

  it("reports the chip's buttons as the card's are, with the chip's kind", async () => {
    jest.useFakeTimers();
    event = graphEvent();
    panel.eventMapChanged(new Map());
    blocking = { message: MISSING_REF, category: "manifest-rebuild" };
    panel.changedDiagnostics();
    jest.advanceTimersByTime(250);

    await panel.handleCommand({
      command: "lineageBannerAction",
      args: { action: "showProblems" },
    });

    const sendTelemetryEvent = (panel as any).telemetry
      .sendTelemetryEvent as jest.Mock;
    expect(
      sendTelemetryEvent.mock.calls.filter(
        (call) => call[0] === "lineageAction",
      ),
    ).toEqual([
      [
        "lineageAction",
        {
          kind: "stale-graph-midsession",
          action: "showProblems",
          from: "banner",
        },
      ],
    ]);
  });

  it("still runs the chip's button when its report fails", async () => {
    (panel as any).telemetry.sendTelemetryEvent = jest.fn(() => {
      throw new Error("reporter failed");
    });
    const executeCommand = commands.executeCommand as jest.Mock;
    executeCommand.mockClear();

    await panel.handleCommand({
      command: "lineageBannerAction",
      args: { action: "showProblems" },
    });

    expect(executeCommand.mock.calls).toEqual([
      ["workbench.action.problems.focus"],
    ]);
  });

  it("runs the banner's buttons", async () => {
    const showTextDocument = jest.fn();
    (window as any).showTextDocument = showTextDocument;
    (panel as any).fileExists = (filePath: string) =>
      filePath === native("/ws/models/marts/orders.sql");
    (panel as any).listPackages = () => [];
    const executeCommand = commands.executeCommand as jest.Mock;
    executeCommand.mockClear();

    await panel.handleCommand({
      command: "lineageBannerAction",
      args: {
        action: "openFile",
        params: { path: "models/marts/orders.sql", line: 14 },
      },
    });
    await panel.handleCommand({
      command: "lineageBannerAction",
      args: { action: "showProblems" },
    });
    await panel.handleCommand({
      command: "lineageBannerAction",
      args: { action: "tryAgain" },
    });

    expect(showTextDocument).toHaveBeenCalledWith(
      { fsPath: native("/ws/models/marts/orders.sql") },
      expect.objectContaining({ selection: expect.anything() }),
    );
    expect(executeCommand.mock.calls).toEqual([
      ["workbench.action.problems.focus"],
      // The project the graph belongs to, not whichever one is active.
      [REPARSE_PROJECT_COMMAND, { fsPath: "/ws" }],
    ]);
    delete (window as any).showTextDocument;
  });

  describe("the root project's name", () => {
    // dbt's error naming a node, from the config check or from a rebuild.
    const message = (category: string, node: string) =>
      `${category === "project-config" ? "dbt configuration is invalid :" : "There is a problem in your dbt project. Compilation failed:"} Compilation Error\n  Model '${node}' (models/orders.sql) depends on a node named 'x' which was not found`;
    let root: string;

    const openAction = () =>
      posted("render")[0].args.lineageBanner.actions.find(
        (action: { id: string }) => action.id === "openFile",
      );

    // The name in dbt_project.yml (undefined: no `name:` line) and the name
    // the integration reports.
    const useProject = (
      fileName: string | undefined,
      integrationName: unknown,
    ) => {
      fs.writeFileSync(
        path.join(root, "dbt_project.yml"),
        fileName === undefined ? "version: '1.0'\n" : `name: '${fileName}'\n`,
      );
      (panel as any).queryManifestService.getProject = jest.fn(() => ({
        projectRoot: { fsPath: root },
        getProjectName: () => integrationName,
        getBlockingDiagnostic: () => blocking,
        getManifestPath: () => path.join(root, "target", "manifest.json"),
      }));
    };

    const failWith = (category: string, node: string) => {
      blocking = { message: message(category, node), category };
      panel.eventMapChanged(new Map());
    };

    const rootFile = { path: "models/orders.sql", line: undefined };

    beforeEach(() => {
      root = fs.mkdtempSync(path.join(os.tmpdir(), "stale-graph-"));
      event = graphEvent();
    });

    afterEach(() => {
      fs.rmSync(root, { recursive: true, force: true });
    });

    describe("a project that failed at startup", () => {
      // The integration's placeholder until the project initializes.
      beforeEach(() => useProject("jaffle_shop", "unknown_1234"));

      it("takes a file of the root project as the root project's", () => {
        failWith("project-config", "model.jaffle_shop.orders");

        expect(openAction().args).toEqual(rootFile);
      });

      it("still names the package for a file of a package", () => {
        failWith("project-config", "model.dbt_utils.orders");

        expect(openAction().args.package).toBe("dbt_utils");
      });
    });

    describe("a project renamed in a config dbt rejected", () => {
      // dbt keeps the old name, and the last rebuild's error uses it.
      beforeEach(() => useProject("renamed_shop", "jaffle_shop"));

      it("takes a file under the old name as the root project's", () => {
        failWith("manifest-rebuild", "model.jaffle_shop.orders");

        expect(openAction().args).toEqual(rootFile);
      });

      it("still names the package for a file of a package", () => {
        failWith("manifest-rebuild", "model.dbt_utils.orders");

        expect(openAction().args.package).toBe("dbt_utils");
      });

      it("doesn't read dbt_project.yml for the name", () => {
        const read = jest.spyOn(panel as any, "readProjectName");
        failWith("manifest-rebuild", "model.jaffle_shop.orders");

        expect(openAction()).toBeDefined();
        expect(read).not.toHaveBeenCalled();
      });

      it("takes the new name when the config check fails on the renamed project", () => {
        // The check read the new name, then failed on a node of the project.
        failWith("project-config", "model.renamed_shop.orders");

        expect(openAction().args).toEqual(rootFile);
      });
    });

    describe("with no name to compare", () => {
      it("still shows the banner when the integration has no name", () => {
        // Fusion reads the name from dbt_project.yml, which may have none.
        useProject(undefined, undefined);
        failWith("manifest-rebuild", "model.jaffle_shop.orders");

        expect(openAction().args).toEqual(rootFile);
      });

      it("takes a file as the root project's before the first load", () => {
        useProject(undefined, "unknown_1234");
        failWith("project-config", "model.dbt_utils.orders");

        expect(openAction().args).toEqual(rootFile);
      });
    });
  });

  it("opens a file from the package dbt names, and says so when it can't place one", async () => {
    const showTextDocument = jest.fn();
    const showErrorMessage = jest.fn();
    (window as any).showTextDocument = showTextDocument;
    (window as any).showErrorMessage = showErrorMessage;
    // Both the root project and the package have models/x.sql.
    (panel as any).fileExists = (filePath: string) =>
      [
        native("/ws/models/x.sql"),
        native("/ws/dbt_packages/dbt_utils/models/x.sql"),
      ].includes(filePath);
    (panel as any).listPackages = () => [
      { dir: "/ws/dbt_packages/dbt_utils", name: "dbt_utils" },
      { dir: "/ws/dbt_packages/audit_helper", name: "audit_helper" },
    ];

    await panel.handleCommand({
      command: "lineageBannerAction",
      args: {
        action: "openFile",
        params: { path: "models/x.sql", package: "dbt_utils" },
      },
    });
    expect(showTextDocument).toHaveBeenCalledWith(
      { fsPath: native("/ws/dbt_packages/dbt_utils/models/x.sql") },
      expect.anything(),
    );

    await panel.handleCommand({
      command: "lineageBannerAction",
      args: {
        action: "openFile",
        params: { path: "models/y.sql", package: "audit_helper" },
      },
    });
    expect(showTextDocument).toHaveBeenCalledTimes(1);
    expect(showErrorMessage).toHaveBeenCalledWith(
      expect.stringContaining(
        "models/y.sql wasn't found in the package audit_helper",
      ),
    );
    delete (window as any).showTextDocument;
    delete (window as any).showErrorMessage;
  });
});

describe("NewLineagePanel — state card", () => {
  let panel: NewLineagePanel;
  let blocking: { message: string; category: string } | undefined;
  let postMessage: jest.Mock;
  let sendTelemetryEvent: jest.Mock;
  let project: any;

  const PROFILE = "Runtime Error\n  Could not find profile named 'jaffle_shop'";
  // Native: on Windows the lookup resolves it to the current drive.
  const PROFILES_FILE = path.resolve("/ws/conf", "profiles.yml");
  const MISSING_REF =
    "Compilation Error in model orders (models/orders.sql)\n  depends on a node named 'stg_orderz' which was not found";

  const renders = () =>
    (postMessage.mock.calls as [{ command: string; args: any }][])
      .map((call) => call[0])
      .filter((message) => message.command === "render");
  const events = (name: string) =>
    sendTelemetryEvent.mock.calls.filter((call) => call[0] === name);
  const settle = () => jest.advanceTimersByTime(300);

  beforeEach(() => {
    jest.useFakeTimers();
    jest.clearAllMocks();
    blocking = undefined;
    postMessage = jest.fn();
    sendTelemetryEvent = jest.fn();
    project = {
      projectRoot: { fsPath: "/ws" },
      getBlockingDiagnostic: () => blocking,
      getProjectName: () => "jaffle_shop",
      getPythonPath: () => "/ws/.venv/bin/python",
      getProfilesDirEnv: () => "/ws/conf",
      getManifestPath: () => "/ws/target/manifest.json",
    };
    panel = Object.create(NewLineagePanel.prototype);
    Object.assign(panel as any, {
      reportedCardKinds: new Set<string>(),
      noManifestReportedProjects: new Set<string>(),
      servedNeighbours: new Map(),
      reportedErrorKinds: new Set<string>(),
      reportedErrors: new Set<string>(),
      errorEpisodes: new Map(),
      reportedRecoveries: new Set<string>(),
      setupToastShown: false,
      rebuildInProgress: false,
      renderReported: false,
      graphDrawn: false,
      noGraphShown: false,
      postedBanner: undefined,
      reparseAvailable: true,
    });
    (panel as any)._panel = { visible: true, webview: { postMessage } };
    (panel as any).telemetry = {
      sendTelemetryEvent,
      sendTelemetryError: jest.fn(),
    };
    (panel as any).queryManifestService = {
      getEventByCurrentProject: jest.fn(() => undefined),
      getProject: jest.fn(() => project),
    };
    (panel as any).dbtProjectContainer = { getProjects: () => [project] };
    (panel as any).validationProvider = {
      isAuthenticated: jest.fn().mockReturnValue(false),
    };
    (panel as any).dbtTerminal = {
      info: jest.fn(),
      debug: jest.fn(),
      error: jest.fn(),
    };
    (panel as any).terminal = { debug: jest.fn(), show: jest.fn() };
    (window as any).activeTextEditor = undefined;
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it("sends a card in place of the yellow note when an error blocks the graph", () => {
    blocking = { message: PROFILE, category: "project-config" };
    (panel as any).renderStartingNode();

    const { args } = renders()[0];
    expect(args.missingLineageMessage).toBeUndefined();
    expect(args.lineageCard).toMatchObject({
      kind: "profile-not-found",
      title: "dbt can't find the profile 'jaffle_shop'",
      detail: `dbt_project.yml uses the profile 'jaffle_shop', but it isn't in ${PROFILES_FILE}.`,
    });
  });

  it("keeps the yellow note when no error stands", () => {
    (panel as any).renderStartingNode();

    const { args } = renders()[0];
    expect(args.lineageCard).toBeUndefined();
    expect(args.missingLineageMessage.message).toContain("A valid dbt file");
  });

  it("shows the card when the interpreter can't be read", () => {
    project.getPythonPath = () => {
      throw new TypeError("no execution details yet");
    };
    blocking = { message: "No module named 'dbt'", category: "project-config" };
    (panel as any).renderStartingNode();

    expect(renders()[0].args.lineageCard.detail).toContain(
      "the selected Python environment",
    );
  });

  describe("the file a project error names", () => {
    const message = (node: string) =>
      `Compilation Error\n  Model '${node}' (models/orders.sql) depends on a node named 'x' which was not found`;
    let root: string;

    beforeEach(() => {
      root = fs.mkdtempSync(path.join(os.tmpdir(), "lineage-card-"));
      fs.writeFileSync(
        path.join(root, "dbt_project.yml"),
        "name: 'jaffle_shop'\n",
      );
      project.projectRoot = { fsPath: root };
      // A project that failed at startup never learned its name.
      project.getProjectName = () => "unknown_1234";
    });

    afterEach(() => {
      fs.rmSync(root, { recursive: true, force: true });
    });

    it("is the root project's when dbt names the root project", () => {
      blocking = {
        message: message("model.jaffle_shop.orders"),
        category: "manifest-rebuild",
      };
      (panel as any).renderStartingNode();

      expect(renders()[0].args.lineageCard.actions[0].args).toEqual({
        path: "models/orders.sql",
        line: undefined,
      });
    });

    it("is the package's when dbt names a package", () => {
      blocking = {
        message: message("model.dbt_utils.orders"),
        category: "manifest-rebuild",
      };
      (panel as any).renderStartingNode();

      expect(renders()[0].args.lineageCard.actions[0].args.package).toBe(
        "dbt_utils",
      );
    });

    it("is the root project's when the config check names a project renamed since the last load", () => {
      fs.writeFileSync(
        path.join(root, "dbt_project.yml"),
        "name: 'renamed_shop'\n",
      );
      // dbt keeps the name from the config it last loaded.
      project.getProjectName = () => "jaffle_shop";
      blocking = {
        message: `dbt configuration is invalid : ${message("model.renamed_shop.orders")}`,
        category: "project-config",
      };
      (panel as any).renderStartingNode();

      expect(renders()[0].args.lineageCard.actions[0].args).toEqual({
        path: "models/orders.sql",
        line: undefined,
      });
    });
  });

  it("adds Try again to the card once the re-parse command turns out to exist", async () => {
    jest.useRealTimers();
    (panel as any).reparseAvailable = false;
    (commands as any).getCommands = jest.fn(async () => [
      "dbtPowerUser.reparseProject",
    ]);
    blocking = { message: PROFILE, category: "project-config" };
    (panel as any).renderStartingNode();
    const ids = (index: number) =>
      renders()[index].args.lineageCard.actions.map((a: any) => a.id);
    expect(ids(0)).toEqual(["openProfiles"]);

    (panel as any).checkReparseAvailable();
    await new Promise((resolve) => setImmediate(resolve));

    expect(ids(1)).toEqual(["openProfiles", "tryAgain"]);
  });

  it("reports each kind once per session", () => {
    blocking = { message: PROFILE, category: "project-config" };
    (panel as any).renderStartingNode();
    (panel as any).renderStartingNode();
    blocking = { message: MISSING_REF, category: "manifest-rebuild" };
    (panel as any).renderStartingNode();

    expect(events("lineageStateShown").map((call) => call[1])).toEqual([
      { kind: "profile-not-found" },
      { kind: "project-error" },
    ]);
  });

  it("renders again only when the error changes", () => {
    blocking = { message: PROFILE, category: "project-config" };
    (panel as any).renderStartingNode();

    panel.changedDiagnostics();
    settle();
    expect(renders()).toHaveLength(1);

    blocking = { message: MISSING_REF, category: "manifest-rebuild" };
    panel.changedDiagnostics();
    settle();
    expect(renders()).toHaveLength(2);
    expect(renders()[1].args.lineageCard.kind).toBe("project-error");

    blocking = undefined;
    panel.changedDiagnostics();
    settle();
    expect(renders()).toHaveLength(3);
    expect(renders()[2].args.lineageCard).toBeUndefined();
  });

  it("follows an error that changes without a diagnostics event when a parse ends", () => {
    blocking = { message: PROFILE, category: "project-config" };
    (panel as any).renderStartingNode();

    blocking = { message: MISSING_REF, category: "manifest-rebuild" };
    panel.changedRebuildStatus(false);

    expect(renders()).toHaveLength(2);
  });

  it("keeps the card while a parse runs, until it ends", () => {
    blocking = { message: PROFILE, category: "project-config" };
    (panel as any).renderStartingNode();

    panel.changedRebuildStatus(true);
    blocking = undefined;
    panel.changedDiagnostics();
    settle();
    expect(renders()).toHaveLength(1);

    panel.changedRebuildStatus(false);
    expect(renders()).toHaveLength(2);
    expect(renders()[1].args.lineageCard).toBeUndefined();
  });

  it("ignores diagnostics on files outside the project", () => {
    blocking = { message: PROFILE, category: "project-config" };
    (panel as any).renderStartingNode();

    blocking = { message: MISSING_REF, category: "manifest-rebuild" };
    panel.changedDiagnostics([Uri.file("/elsewhere/a.ts")] as any);
    settle();

    expect(renders()).toHaveLength(1);
  });

  it("posts nothing to a view that has been disposed", () => {
    blocking = { message: PROFILE, category: "project-config" };
    (panel as any).renderStartingNode();
    (panel as any).forgetDrawnGraph();

    blocking = { message: MISSING_REF, category: "manifest-rebuild" };
    panel.changedDiagnostics();
    settle();
    panel.changedRebuildStatus(false);

    expect(renders()).toHaveLength(1);
  });

  describe("the setup toast", () => {
    const toast = () => window.showWarningMessage as jest.Mock;

    it("shows once per window, with the panel closed", () => {
      (panel as any)._panel = undefined;
      blocking = { message: PROFILE, category: "project-config" };

      panel.changedDiagnostics();
      settle();
      panel.changedRebuildStatus(false);
      settle();

      expect(toast()).toHaveBeenCalledTimes(1);
      expect(toast()).toHaveBeenCalledWith(
        "dbt Power User: dbt can't find the profile 'jaffle_shop', so lineage and other features can't load.",
        "Show lineage",
        "Open profiles.yml",
      );
      expect(events("lineageSetupToastShown")[0][1]).toEqual({
        kind: "profile-not-found",
      });
    });

    it("waits for a burst of changes to settle", () => {
      blocking = { message: PROFILE, category: "project-config" };
      panel.changedDiagnostics();
      panel.changedDiagnostics();
      expect(toast()).not.toHaveBeenCalled();
      settle();
      expect(toast()).toHaveBeenCalledTimes(1);
    });

    it("leaves dbt not found to its own toast", () => {
      blocking = {
        message: "No module named 'dbt'",
        category: "project-config",
      };
      panel.changedDiagnostics();
      settle();
      expect(toast()).not.toHaveBeenCalled();
    });

    it("doesn't show for a project error, and can still show for a later setup problem", () => {
      blocking = { message: MISSING_REF, category: "manifest-rebuild" };
      panel.changedDiagnostics();
      settle();
      expect(toast()).not.toHaveBeenCalled();

      blocking = { message: PROFILE, category: "project-config" };
      panel.changedDiagnostics();
      settle();
      expect(toast()).toHaveBeenCalledTimes(1);
    });

    it("finds the setup problem in any project of the window", () => {
      const healthy = { ...project, getBlockingDiagnostic: () => undefined };
      (panel as any).dbtProjectContainer = {
        getProjects: () => [healthy, project],
      };
      blocking = { message: PROFILE, category: "project-config" };
      panel.changedDiagnostics();
      settle();
      expect(toast()).toHaveBeenCalledTimes(1);
      expect(toast().mock.calls[0][0]).toContain("dbt Power User (ws):");
    });

    it("focuses the panel on Show lineage", async () => {
      toast().mockReturnValueOnce(Promise.resolve("Show lineage"));
      blocking = { message: PROFILE, category: "project-config" };
      panel.changedDiagnostics();
      settle();
      await Promise.resolve();
      await Promise.resolve();

      expect(commands.executeCommand).toHaveBeenCalledWith(
        "dbtPowerUser.Lineage.focus",
      );
      expect(events("lineageAction")[0][1]).toEqual({
        kind: "profile-not-found",
        action: "showLineage",
        from: "toast",
      });
    });

    it("runs the card's first action on the project that has the problem", async () => {
      toast().mockReturnValueOnce(Promise.resolve("Select Python interpreter"));
      blocking = {
        message: "Could not find adapter type duckdb!",
        category: "project-config",
      };
      panel.changedDiagnostics();
      settle();
      await Promise.resolve();
      await Promise.resolve();

      expect(commands.executeCommand).toHaveBeenCalledWith(
        "python.setInterpreter",
      );
      expect(events("lineageAction")[0][1]).toEqual({
        kind: "dbt-broken",
        action: "selectInterpreter",
        from: "toast",
      });
    });
  });

  describe("the card's buttons", () => {
    const press = (action: string, params?: unknown) =>
      (panel as any).handleCommand({
        command: "lineageCardAction",
        args: { kind: "packages", action, params },
      });

    it.each([
      ["selectInterpreter", "python.setInterpreter"],
      ["installDbt", "dbtPowerUser.installDbt"],
      ["showProblems", "workbench.action.problems.focus"],
      ["getStarted", "dbtPowerUser.openOnboarding"],
    ])("%s runs %s", async (action, command) => {
      await press(action);
      expect(commands.executeCommand).toHaveBeenCalledWith(command);
      expect(events("lineageAction")[0][1]).toEqual({
        kind: "packages",
        action,
        from: "card",
      });
    });

    it("runs dbt deps in the card's project, whatever the walkthrough picked", async () => {
      (window as any).withProgress = jest.fn((_options: any, task: any) =>
        task(),
      );
      project.installDeps = jest.fn();
      await press("runDeps");
      expect(project.installDeps).toHaveBeenCalledTimes(1);
      expect(commands.executeCommand).not.toHaveBeenCalled();
    });

    describe("after a dbt deps that failed", () => {
      const PACKAGES = `dbt found 1 package(s) specified in packages.yml, but only 0 package(s) installed in dbt_packages. Run "dbt deps" to install package dependencies.`;
      const failure = (automatic: boolean) => ({
        reason: "Runtime Error Could not connect to hub.getdbt.com",
        exitCode: 2,
        endedAt: Date.now(),
        automatic,
      });
      const lastCard = () => {
        const all = renders();
        return all[all.length - 1]?.args.lineageCard;
      };

      beforeEach(() => {
        blocking = { message: PACKAGES, category: "manifest-rebuild" };
        (window as any).withProgress = jest.fn((_options: any, task: any) =>
          task(),
        );
      });

      it("shows dbt's reason on the packages card", () => {
        project.getDepsFailure = () => failure(true);
        (panel as any).renderStartingNode();
        expect(lastCard()).toMatchObject({
          kind: "packages",
          variant: "depsFailed",
          dbtMessage: "Runtime Error Could not connect to hub.getdbt.com",
        });
      });

      it("reports each packages card once", () => {
        (panel as any).renderStartingNode();
        project.getDepsFailure = () => failure(true);
        (panel as any).renderStartingNode();
        (panel as any).renderStartingNode();
        expect(events("lineageStateShown").map((call) => call[1])).toEqual([
          { kind: "packages", variant: "notInstalled" },
          { kind: "packages", variant: "depsFailed" },
        ]);
      });

      it("keeps today's card on a dbt-integration that doesn't keep the failure", () => {
        delete project.getDepsFailure;
        (panel as any).renderStartingNode();
        expect(lastCard()).toMatchObject({
          kind: "packages",
          variant: "notInstalled",
        });
      });

      it("draws the card again when Run dbt deps fails, with why", async () => {
        (panel as any).renderStartingNode();
        project.installDeps = jest.fn(async () => {
          project.getDepsFailure = () => failure(false);
          return { exitCode: 2 };
        });
        await press("runDeps");
        expect(renders()).toHaveLength(2);
        expect(lastCard().variant).toBe("depsFailed");
        expect(lastCard().detail).toMatch(/^dbt deps failed at /);
      });

      it("draws the card again when Run dbt deps couldn't start, and says so", async () => {
        (window as any).showErrorMessage = jest.fn();
        (panel as any).renderStartingNode();
        project.installDeps = jest.fn(async () => {
          throw new Error("spawn EBADF");
        });
        await press("runDeps");
        expect(renders()).toHaveLength(2);
        expect(window.showErrorMessage).toHaveBeenCalledWith(
          expect.stringContaining("spawn EBADF"),
        );
      });

      it("leaves the card to the re-check when Run dbt deps installs the packages", async () => {
        (panel as any).renderStartingNode();
        project.installDeps = jest.fn(async () => ({ exitCode: 0 }));
        await press("runDeps");
        expect(renders()).toHaveLength(1);
      });
    });

    describe("a Try again that ends", () => {
      const ENV_VAR = "Env var required but not provided: 'SCHEMA'";
      // The re-parse leaves `after` standing.
      const tryAgain = async (after: typeof blocking) => {
        (commands.executeCommand as jest.Mock).mockImplementationOnce(
          async () => {
            blocking = after;
          },
        );
        await press("tryAgain");
      };
      const lastCard = () => {
        const all = renders();
        return all[all.length - 1]?.args.lineageCard;
      };

      beforeEach(() => {
        blocking = { message: ENV_VAR, category: "project-config" };
        (panel as any).renderStartingNode();
      });

      it("on the error it started on draws the card again, saying so", async () => {
        await tryAgain({ message: ENV_VAR, category: "project-config" });
        expect(renders()).toHaveLength(2);
        expect(lastCard().checked).toMatch(
          /^Checked again at .+: still the same error$/,
        );
        expect(lastCard().kind).toBe("env-var");
      });

      it("on another error leaves that error's card without the line", async () => {
        await tryAgain({ message: PROFILE, category: "project-config" });
        // The diagnostics change draws the new card.
        (panel as any).renderStartingNode();
        expect(lastCard().kind).toBe("profile-not-found");
        expect(lastCard().checked).toBeUndefined();
      });

      it("with no error draws nothing itself", async () => {
        await tryAgain(undefined);
        expect(renders()).toHaveLength(1);
      });

      it("on the same error says it only until another error shows", async () => {
        await tryAgain({ message: ENV_VAR, category: "project-config" });
        blocking = { message: PROFILE, category: "project-config" };
        (panel as any).renderStartingNode();
        blocking = { message: ENV_VAR, category: "project-config" };
        (panel as any).renderStartingNode();
        expect(lastCard().checked).toBeUndefined();
      });

      it("on the same error says it only until a graph is drawn", async () => {
        await tryAgain({ message: ENV_VAR, category: "project-config" });
        (panel as any).getStartingNode = () => ({ node: {}, aiEnabled: false });
        (panel as any).getStaleGraphBanner = () => undefined;
        (panel as any).reportLineageRendered = () => {};
        (panel as any).renderStartingNode();
        delete (panel as any).getStartingNode;
        (panel as any).renderStartingNode();
        expect(lastCard().checked).toBeUndefined();
      });

      it("from the banner, after the graph's editor closed, keeps the re-parsed project's error", async () => {
        (panel as any).noGraphShown = false;
        (panel as any).graphDrawn = true;
        (panel as any).drawnFrom = { project };
        // No active editor: the manifest service has no project.
        (panel as any).queryManifestService.getProject.mockReturnValue(
          undefined,
        );
        await (panel as any).handleCommand({
          command: "lineageBannerAction",
          args: { action: "tryAgain" },
        });
        expect(commands.executeCommand).toHaveBeenCalledWith(
          REPARSE_PROJECT_COMMAND,
          project.projectRoot,
        );
        (panel as any).queryManifestService.getProject.mockReturnValue(project);
        (panel as any).renderStartingNode();
        expect(lastCard().checked).toMatch(/still the same error$/);
      });

      it("from a card whose editor closed keeps the card's project's error", async () => {
        // The card stays up; with no editor the manifest service has no project.
        (panel as any).queryManifestService.getProject.mockReturnValue(
          undefined,
        );
        await press("tryAgain");
        expect(commands.executeCommand).toHaveBeenCalledWith(
          REPARSE_PROJECT_COMMAND,
          project.projectRoot,
        );
        // Not drawn now: it would be the note to open a file.
        expect(renders()).toHaveLength(1);
        (panel as any).queryManifestService.getProject.mockReturnValue(project);
        (panel as any).renderStartingNode();
        expect(lastCard().checked).toMatch(/still the same error$/);
      });

      it("on the same error keeps the line through the setup toast for another project", async () => {
        await tryAgain({ message: ENV_VAR, category: "project-config" });
        const other = {
          ...project,
          projectRoot: { fsPath: "/other" },
          getBlockingDiagnostic: () => ({
            message: PROFILE,
            category: "project-config",
          }),
        };
        (panel as any).dbtProjectContainer = {
          getProjects: () => [other, project],
        };
        (window as any).showWarningMessage = jest.fn(() => Promise.resolve());
        (panel as any).showSetupToast();
        expect(window.showWarningMessage).toHaveBeenCalled();
        (panel as any).renderStartingNode();
        expect(lastCard().checked).toMatch(/still the same error$/);
      });

      it("on the same error says it only until the error goes away", async () => {
        await tryAgain({ message: ENV_VAR, category: "project-config" });
        blocking = undefined;
        (panel as any).renderStartingNode();
        blocking = { message: ENV_VAR, category: "project-config" };
        (panel as any).renderStartingNode();
        expect(lastCard().checked).toBeUndefined();
      });

      it("on the same error doesn't say it on another project's card with the same error", async () => {
        await tryAgain({ message: ENV_VAR, category: "project-config" });
        (panel as any).queryManifestService.getProject.mockReturnValue({
          ...project,
          projectRoot: { fsPath: "/other" },
        });
        (panel as any).renderStartingNode();
        expect(lastCard().kind).toBe("env-var");
        expect(lastCard().checked).toBeUndefined();
      });

      it("on the same error says it only until the view closes", async () => {
        await tryAgain({ message: ENV_VAR, category: "project-config" });
        (panel as any).forgetDrawnGraph();
        (panel as any).renderStartingNode();
        expect(lastCard().checked).toBeUndefined();
      });

      it("from the banner over a graph draws nothing", async () => {
        (panel as any).noGraphShown = false;
        (panel as any).graphDrawn = true;
        await (panel as any).handleCommand({
          command: "lineageBannerAction",
          args: { action: "tryAgain" },
        });
        expect(renders()).toHaveLength(1);
      });
    });

    it("re-parses the card's project on Try again", async () => {
      await press("tryAgain");
      expect(commands.executeCommand).toHaveBeenCalledWith(
        "dbtPowerUser.reparseProject",
        project.projectRoot,
      );
    });

    it("shows the dbt output channel", async () => {
      await press("showOutput");
      expect((panel as any).terminal.show).toHaveBeenCalledWith(true);
    });

    it("opens the env var docs", async () => {
      await press("openEnvVarDocs");
      expect(env.openExternal).toHaveBeenCalledTimes(1);
    });

    it("reveals the file with a space in its name", async () => {
      (Uri as any).joinPath = (base: { fsPath: string }, rel: string) => ({
        fsPath: path.join(base.fsPath, rel),
      });
      await press("revealFile", { path: "models/a copy.sql" });
      expect(commands.executeCommand).toHaveBeenCalledWith("revealInExplorer", {
        fsPath: path.join("/ws", "models/a copy.sql"),
      });
    });

    it("opens the profiles.yml dbt reads", async () => {
      (window as any).showTextDocument = jest.fn();
      (panel as any).fileExists = () => true;
      await press("openProfiles");
      const opened = (window.showTextDocument as jest.Mock).mock.calls[0][0];
      expect((opened as Uri).fsPath).toBe(PROFILES_FILE);
    });

    it("says where it looked when that file doesn't exist", async () => {
      (window as any).showTextDocument = jest.fn();
      (window as any).showErrorMessage = jest.fn();
      (panel as any).fileExists = () => false;
      await press("openProfiles");
      expect(window.showTextDocument).not.toHaveBeenCalled();
      expect(window.showErrorMessage).toHaveBeenCalledWith(
        expect.stringContaining(`${PROFILES_FILE} wasn't found`),
      );
    });
  });
});

describe("NewLineagePanel — another Python with dbt", () => {
  const NO_DBT = "No module named 'dbt'";
  const FOUND = {
    path: "/ws/dbt-env/bin/python",
    environment: "dbt-env",
    pythonVersion: "3.12",
    dbtVersion: "1.11.2",
  };
  const flush = () => new Promise((resolve) => setImmediate(resolve));
  const savedConfiguration = (
    workspace.getConfiguration as jest.Mock
  ).getMockImplementation();

  let panel: NewLineagePanel;
  let blocking: { message: string; category: string } | undefined;
  let postMessage: jest.Mock;
  let sendTelemetryEvent: jest.Mock;
  let project: any;
  let python: string;
  let mode: string;
  let findPythonWithDbt: jest.Mock<(root: string) => Promise<unknown>>;
  let usePythonWithDbt: jest.Mock<(...args: string[]) => Promise<void>>;
  let verified: (event: { inProgress: boolean }) => void;
  let terminalEnded: (event: unknown) => void;

  const cards = () =>
    (postMessage.mock.calls as [{ command: string; args: any }][])
      .map((call) => call[0])
      .filter((message) => message.command === "render")
      .map((message) => message.args.lineageCard);
  const firstButtons = () => cards().map((card) => card?.actions[0].id);
  const events = (name: string) =>
    sendTelemetryEvent.mock.calls
      .filter((call) => call[0] === name)
      .map((call) => call[1]);
  const draw = () => (panel as any).renderStartingNode();
  const press = () =>
    (panel as any).handleCommand({
      command: "lineageCardAction",
      args: { kind: "dbt-not-found", action: "usePython" },
    });

  beforeEach(() => {
    jest.clearAllMocks();
    blocking = { message: NO_DBT, category: "project-config" };
    python = "/ws/.venv/bin/python";
    mode = "core";
    (workspace.getConfiguration as jest.Mock).mockImplementation(() => ({
      get: (key: string, fallback?: unknown) =>
        key === "dbtIntegration" ? mode : fallback,
    }));
    postMessage = jest.fn();
    sendTelemetryEvent = jest.fn();
    findPythonWithDbt = jest.fn(async () => ({
      source: "remembered",
      found: FOUND,
    }));
    usePythonWithDbt = jest.fn(async () => undefined);
    project = {
      projectRoot: { fsPath: "/ws" },
      getBlockingDiagnostic: () => blocking,
      getProjectName: () => "jaffle_shop",
      getPythonPath: () => python,
      getProfilesDirEnv: () => undefined,
    };
    (window as any).activeTextEditor = undefined;
    (window as any).showErrorMessage = jest.fn();
    (window as any).onDidEndTerminalShellExecution = (listener: any) => {
      terminalEnded = listener;
      return { dispose: jest.fn() };
    };
    const log = { info: jest.fn(), debug: jest.fn(), error: jest.fn() };
    panel = new NewLineagePanel(
      {
        onManifestChanged: () => ({ dispose: jest.fn() }),
        onDBTInstallationVerification: (listener: any) => {
          verified = listener;
          return { dispose: jest.fn() };
        },
        getProjects: () => [project],
      } as any,
      {} as any,
      { sendTelemetryEvent, sendTelemetryError: jest.fn() } as any,
      log as any,
      {} as any,
      { eventEmitter: { event: () => ({ dispose: jest.fn() }) } } as any,
      {
        getEventByCurrentProject: () => undefined,
        getProject: jest.fn(() => project),
      } as any,
      {} as any,
      {} as any,
      {} as any,
      { isAuthenticated: () => false } as any,
      { findPythonWithDbt, usePythonWithDbt } as any,
    );
    (panel as any)._panel = { visible: true, webview: { postMessage } };
  });

  afterEach(() => {
    delete (window as any).onDidEndTerminalShellExecution;
    (workspace.getConfiguration as jest.Mock).mockImplementation(
      savedConfiguration!,
    );
  });

  it("draws today's card at once, and again with the button when one is found", async () => {
    draw();
    expect(firstButtons()).toEqual(["selectInterpreter"]);

    await flush();
    expect(firstButtons()).toEqual(["selectInterpreter", "usePython"]);
    expect(cards()[1].actions[0].label).toBe(
      "Use dbt-env (Python 3.12, dbt 1.11)",
    );
    expect(findPythonWithDbt.mock.calls).toEqual([["/ws"]]);
  });

  it("leaves the card when none is found", async () => {
    findPythonWithDbt.mockResolvedValue({ source: "none" });
    draw();
    await flush();
    expect(firstButtons()).toEqual(["selectInterpreter"]);
    expect(events("lineagePythonSearch")).toEqual([
      { found: "false", source: "none" },
    ]);
  });

  it("searches once for a project and interpreter, and keeps what it found", async () => {
    draw();
    draw();
    await flush();
    draw();
    expect(findPythonWithDbt).toHaveBeenCalledTimes(1);
    expect(firstButtons()[cards().length - 1]).toBe("usePython");
    expect(events("lineagePythonSearch")).toEqual([
      { found: "true", source: "remembered" },
    ]);

    python = "/ws/other/bin/python";
    draw();
    await flush();
    expect(findPythonWithDbt).toHaveBeenCalledTimes(2);
  });

  it("counts a search that fails, and leaves the card", async () => {
    findPythonWithDbt.mockRejectedValue(new Error("EACCES /home/me"));
    draw();
    await flush();
    expect(firstButtons()).toEqual(["selectInterpreter"]);
    expect(events("lineagePythonSearch")).toEqual([
      { found: "false", source: "error" },
    ]);
  });

  it.each([
    [
      "another error stands",
      () => {
        blocking = { message: "No module named 'agate'", category: "x" };
      },
    ],
    [
      "another interpreter is selected",
      () => {
        python = "/ws/other/bin/python";
      },
    ],
    [
      "another project is active",
      () =>
        (
          (panel as any).queryManifestService.getProject as jest.Mock
        ).mockReturnValue({ ...project, projectRoot: { fsPath: "/b" } }),
    ],
  ])("offers nothing when %s by then", async (_case, change) => {
    draw();
    change();
    await flush();
    expect(firstButtons()).not.toContain("usePython");
  });

  it("waits for a parse that runs to end on the same error", async () => {
    draw();
    (panel as any).rebuildInProgress = true;
    const error = blocking;
    blocking = undefined;
    await flush();
    expect(cards()).toHaveLength(1);

    blocking = error;
    panel.changedRebuildStatus(false);
    expect(firstButtons()).toEqual(["selectInterpreter", "usePython"]);
    // Drawn once: the next parse with that error changes nothing.
    panel.changedRebuildStatus(false);
    expect(cards()).toHaveLength(2);
  });

  it.each([
    [
      "dbt is detected again, as after an install or a change of interpreter",
      () => verified({ inProgress: false }),
      2,
    ],
    ["dbt is being detected", () => verified({ inProgress: true }), 1],
    [
      "a terminal installed packages",
      () =>
        terminalEnded({
          exitCode: 0,
          execution: { commandLine: { value: "pip install dbt-duckdb" } },
        }),
      2,
    ],
    [
      "a terminal failed to install packages",
      () =>
        terminalEnded({
          exitCode: 1,
          execution: { commandLine: { value: "pip install dbt-duckdb" } },
        }),
      1,
    ],
  ])("when %s", async (_case, happen, searches) => {
    findPythonWithDbt.mockResolvedValueOnce({ source: "none" });
    draw();
    await flush();
    happen();
    await flush();
    expect(findPythonWithDbt).toHaveBeenCalledTimes(searches);
    expect(firstButtons().includes("usePython")).toBe(searches === 2);
  });

  it("doesn't draw another error's card again when dbt is detected", () => {
    blocking = { message: "No module named 'agate'", category: "x" };
    draw();
    verified({ inProgress: false });
    expect(cards()).toHaveLength(1);
  });

  it.each([
    ["core", 1],
    ["corecommand", 1],
    ["cloud", 0],
    ["fusion", 0],
  ])("in %s mode searches %i times", (value, searches) => {
    mode = value;
    draw();
    expect(findPythonWithDbt).toHaveBeenCalledTimes(searches);
  });

  it("doesn't search for another card", () => {
    blocking = { message: "No module named 'agate'", category: "x" };
    draw();
    expect(findPythonWithDbt).not.toHaveBeenCalled();
  });

  it("selects the Python it names for the card's project, and counts the click", async () => {
    draw();
    await flush();
    // The card stays up after its editor closes.
    (
      (panel as any).queryManifestService.getProject as jest.Mock
    ).mockReturnValue(undefined);
    await press();
    expect(usePythonWithDbt.mock.calls).toEqual([["/ws", FOUND.path]]);
    expect(commands.executeCommand).not.toHaveBeenCalled();
    expect(events("lineageAction")).toEqual([
      { kind: "dbt-not-found", action: "usePython", from: "card" },
    ]);
  });

  it("still selects it from a card left up after its search was dropped", async () => {
    draw();
    await flush();
    (
      (panel as any).queryManifestService.getProject as jest.Mock
    ).mockReturnValue(undefined);
    verified({ inProgress: false });
    expect(cards()).toHaveLength(2);

    await press();
    expect(usePythonWithDbt.mock.calls).toEqual([["/ws", FOUND.path]]);
  });

  it("shows why it couldn't select it", async () => {
    usePythonWithDbt.mockRejectedValue(new Error("it is gone"));
    draw();
    await flush();
    await press();
    expect(window.showErrorMessage).toHaveBeenCalledWith(
      expect.stringContaining("it is gone"),
    );
  });

  describe("over an out-of-date graph", () => {
    const banners = () =>
      (postMessage.mock.calls as [{ command: string; args: any }][]).map(
        ([{ command, args }]) =>
          command === "render" ? args.lineageBanner : args.banner,
      );
    const buttons = () =>
      banners().map((banner) => banner.actions.map((action: any) => action.id));
    const pressNotice = () =>
      (panel as any).handleCommand({
        command: "lineageBannerAction",
        args: { action: "usePython" },
      });

    beforeEach(() => {
      (panel as any).queryManifestService.getEventByCurrentProject = () => ({
        event: {
          nodeMetaMap: {
            lookupByBaseName: () => ({ unique_id: "model.p.orders" }),
            nodes: () => [],
          },
          functionMetaMap: new Map(),
          staleManifest: { manifestPath: "/ws/target/manifest.json" },
        },
      });
      (panel as any).dbtLineageService = {
        createTable: () => ({ table: "model.p.orders" }),
      };
      (panel as any).validationProvider = { isAuthenticated: () => false };
      (window as any).activeTextEditor = {
        document: {
          fileName: "/ws/models/orders.sql",
          uri: { path: "/ws/models/orders.sql" },
        },
      };
    });

    afterEach(() => {
      (window as any).activeTextEditor = undefined;
      clearInterval((panel as any).ageTimer);
    });

    it("adds the button to the notice when one is found, and selects it", async () => {
      draw();
      expect(buttons()).toEqual([["showProblems"]]);

      await flush();
      expect(buttons()).toEqual([
        ["showProblems"],
        ["usePython", "showProblems"],
      ]);
      expect(findPythonWithDbt.mock.calls).toEqual([["/ws"]]);

      await pressNotice();
      expect(usePythonWithDbt.mock.calls).toEqual([["/ws", FOUND.path]]);
      expect(events("lineageAction")).toEqual([
        { kind: "stale-graph-startup", action: "usePython", from: "banner" },
      ]);
    });

    it("searches again, without the button, when dbt is detected", async () => {
      draw();
      await flush();
      verified({ inProgress: false });
      expect(buttons().pop()).toEqual(["showProblems"]);
      await flush();
      expect(buttons().pop()).toEqual(["usePython", "showProblems"]);
      expect(findPythonWithDbt).toHaveBeenCalledTimes(2);
    });

    it("doesn't search under another error", async () => {
      blocking = { message: "No module named 'agate'", category: "x" };
      draw();
      await flush();
      expect(buttons()).toEqual([["showProblems"]]);
      expect(findPythonWithDbt).not.toHaveBeenCalled();
    });
  });

  it("selects nothing when the card offers none", async () => {
    draw();
    await press();
    expect(usePythonWithDbt).not.toHaveBeenCalled();
    expect(window.showErrorMessage).toHaveBeenCalledTimes(1);
  });
});

describe("NewLineagePanel — partial-graph notice", () => {
  let panel: NewLineagePanel;
  let blocking: { message: string; category: string } | undefined;
  let event: any;
  let postMessage: jest.Mock;
  let sendTelemetryEvent: jest.Mock;

  // dbt Fusion 2.0.12 after `ref('stg_orders')` became `ref('stg_orderz')`:
  // the error is a blocking diagnostic and marks the manifest it wrote partial.
  const BROKEN_REF =
    "[error] [DependencyNotFound (dbt1048)]: Ref 'stg_orderz' not found in project. Searched for 'jaffle_shop.stg_orderz, stg_orderz'\n  --> models/customers.sql:9:19";
  const SYNTAX =
    "[error] [MacroSyntaxInvalid (dbt1502)]: Failed to render SQL syntax error: unexpected `}`, expected end of variable block\n  --> models/customers.sql:9:40";
  const failed = (message: string) => ({
    errors: [{ filePath: native("/ws/models/customers.sql"), message }],
  });

  // A manifest whose nodes are `models`; `partialManifest` as dbtProject sets it.
  const manifest = (models: string[], partialManifest?: unknown) => ({
    event: {
      nodeMetaMap: {
        lookupByBaseName: jest.fn((name: string) =>
          models.includes(name) ? { unique_id: `model.p.${name}` } : undefined,
        ),
        nodes: () => [],
      },
      functionMetaMap: new Map(),
      ...(partialManifest ? { partialManifest } : {}),
    },
  });

  const posted = (command: string) =>
    postMessage.mock.calls
      .map((call) => call[0] as { command: string; args: any })
      .filter((message) => message.command === command);
  const lastRender = () => posted("render").slice(-1)[0].args;
  const recovered = () =>
    sendTelemetryEvent.mock.calls
      .filter((call) => call[0] === "lineageRecovered")
      .map((call) => call[1]);
  const activate = (file: string) => {
    (window as any).activeTextEditor = {
      document: {
        fileName: native(`/ws/models/${file}`),
        uri: { path: `/ws/models/${file}` },
      },
    };
  };

  beforeEach(() => {
    blocking = undefined;
    event = undefined;
    postMessage = jest.fn();
    sendTelemetryEvent = jest.fn();
    panel = Object.create(NewLineagePanel.prototype);
    Object.assign(panel as any, {
      reportedCardKinds: new Set<string>(),
      noManifestReportedProjects: new Set<string>(),
      servedNeighbours: new Map(),
      reportedErrorKinds: new Set<string>(),
      reportedErrors: new Set<string>(),
      errorEpisodes: new Map(),
      reportedRecoveries: new Set<string>(),
      setupToastShown: false,
      dbtProjectContainer: { getProjects: () => [] },
      renderReported: false,
      graphDrawn: false,
      noGraphShown: false,
      postedBanner: undefined,
      reparseAvailable: true,
    });
    (panel as any)._panel = { visible: true, webview: { postMessage } };
    (panel as any).telemetry = {
      sendTelemetryEvent,
      sendTelemetryError: jest.fn(),
    };
    (panel as any).queryManifestService = {
      getEventByCurrentProject: jest.fn(() => event),
      getProject: jest.fn(() => ({
        projectRoot: { fsPath: native("/ws") },
        getProjectName: () => "jaffle_shop",
        getBlockingDiagnostic: () => blocking,
        getManifestPath: () => "/ws/target/manifest.json",
        getPythonPath: () => undefined,
        getProfilesDirEnv: () => undefined,
      })),
    };
    (panel as any).validationProvider = {
      isAuthenticated: jest.fn().mockReturnValue(false),
    };
    (panel as any).dbtTerminal = {
      info: jest.fn(),
      debug: jest.fn(),
      error: jest.fn(),
    };
    (panel as any).dbtLineageService = {
      createTable: jest.fn((_event: unknown, _url: string, key: string) => ({
        table: key,
      })),
    };
    activate("stg_orders.sql");
  });

  afterEach(() => {
    (window as any).activeTextEditor = undefined;
    clearTimeout((panel as any).diagnosticsTimer);
    clearInterval((panel as any).ageTimer);
    jest.useRealTimers();
  });

  it("shows the partial notice, not the out-of-date one, over a partial manifest's graph", () => {
    blocking = { message: BROKEN_REF, category: "manifest-rebuild" };
    event = manifest(["stg_orders"], failed(BROKEN_REF));
    panel.eventMapChanged(new Map());

    expect(lastRender().node).toEqual({ table: "model.p.stg_orders" });
    expect(lastRender().lineageBanner).toMatchObject({
      id: "partial-graph",
      age: "customers.sql failed to parse",
      title:
        "This graph is missing parts because customers.sql failed to parse.",
      files: [
        {
          path: "models/customers.sql",
          line: 9,
          action: { id: "openFile", args: { path: "models/customers.sql" } },
        },
      ],
    });
  });

  it("keeps the out-of-date notice for a whole manifest under an error", () => {
    blocking = { message: BROKEN_REF, category: "manifest-rebuild" };
    event = manifest(["stg_orders"]);
    panel.eventMapChanged(new Map());

    expect(lastRender().lineageBanner.id).toBe("stale-graph-midsession");
    expect(lastRender().redraw).toBeUndefined();
  });

  it("keeps the notice when the diagnostics clear before the clean manifest arrives", () => {
    jest.useFakeTimers();
    blocking = { message: BROKEN_REF, category: "manifest-rebuild" };
    event = manifest(["stg_orders"], failed(BROKEN_REF));
    panel.eventMapChanged(new Map());

    // The file is fixed; the drawn graph is still the partial manifest's.
    blocking = undefined;
    panel.changedDiagnostics();
    jest.advanceTimersByTime(250);
    expect(posted("lineageBanner")).toHaveLength(0);

    event = manifest(["stg_orders"]);
    panel.eventMapChanged(new Map());
    expect(lastRender().lineageBanner).toBeUndefined();
  });

  it("redraws the canvas when the manifest turns partial and when a clean parse ends it", () => {
    event = manifest(["stg_orders"]);
    panel.eventMapChanged(new Map());
    expect(lastRender().redraw).toBeUndefined();

    blocking = { message: BROKEN_REF, category: "manifest-rebuild" };
    event = manifest(["stg_orders"], failed(BROKEN_REF));
    panel.eventMapChanged(new Map());
    expect(lastRender().redraw).toBe(true);
    // The remounted graph asks for its graph again ("init"): drawn as is.
    (panel as any).renderStartingNode();
    expect(lastRender().redraw).toBeUndefined();
    // Another manifest that misses the same file keeps the canvas.
    event = manifest(["stg_orders"], failed(SYNTAX));
    panel.eventMapChanged(new Map());
    expect(lastRender().redraw).toBeUndefined();
    // So does one with more errors in that same file.
    event = manifest(["stg_orders"], {
      errors: [...failed(BROKEN_REF).errors, ...failed(SYNTAX).errors],
    });
    panel.eventMapChanged(new Map());
    expect(lastRender().redraw).toBeUndefined();

    blocking = undefined;
    event = manifest(["stg_orders"]);
    panel.eventMapChanged(new Map());
    expect(lastRender().redraw).toBe(true);
  });

  it("doesn't redraw a new view's first graph, or a manifest that was never partial", () => {
    event = manifest(["stg_orders"], failed(BROKEN_REF));
    panel.eventMapChanged(new Map());
    expect(lastRender().redraw).toBeUndefined();

    (panel as any).forgetDrawnGraph();
    event = manifest(["stg_orders"]);
    panel.eventMapChanged(new Map());
    expect(lastRender().redraw).toBeUndefined();
    panel.eventMapChanged(new Map());
    expect(lastRender().redraw).toBeUndefined();
  });

  describe("a new manifest that moves the edges of a drawn node", () => {
    // The project's refs: each node's parents. A neighbours answer lists each
    // table with the counts its node shows on the canvas.
    let parents: Record<string, string[]>;
    const children = (key: string) =>
      Object.keys(parents).filter((child) => parents[child].includes(key));
    const table = (key: string) => ({
      table: key,
      upstreamCount: (parents[key] ?? []).length,
      downstreamCount: children(key).length,
    });
    // The canvas asks for a node's neighbours, as the graph does when it draws
    // or expands one.
    const ask = (command: "upstreamTables" | "downstreamTables", key: string) =>
      panel.handleCommand({
        command,
        args: { id: key, params: { table: key } },
      });
    const reparse = () => {
      event = manifest(["stg_orders", "orders", "customers", "payments"]);
      panel.eventMapChanged(new Map());
    };

    beforeEach(async () => {
      parents = {
        "seed.p.raw_orders": [],
        "model.p.stg_customers": [],
        "model.p.stg_orders": ["seed.p.raw_orders"],
        "model.p.customers": ["model.p.stg_customers", "model.p.stg_orders"],
        "model.p.orders": ["model.p.stg_orders"],
      };
      Object.assign((panel as any).dbtLineageService, {
        getUpstreamTables: ({ table: key }: { table: string }) => ({
          tables: (parents[key] ?? []).map(table),
        }),
        getDownstreamTables: ({ table: key }: { table: string }) => ({
          tables: children(key).map(table),
        }),
      });
      (panel as any).terminal = { debug: jest.fn() };
      jest
        .spyOn(panel as any, "changedActiveColorTheme")
        .mockImplementation(() => {});
      // stg_orders is drawn with its neighbours: raw_orders, customers, orders.
      reparse();
      await ask("upstreamTables", "model.p.stg_orders");
      await ask("downstreamTables", "model.p.stg_orders");
    });

    it("redraws when a clean parse moves a drawn model's ref, then draws the new canvas as is", async () => {
      // orders.sql now reads stg_customers instead of stg_orders.
      parents["model.p.orders"] = ["model.p.stg_customers"];
      reparse();
      expect(lastRender().redraw).toBe(true);
      expect(lastRender().node).toEqual({ table: "model.p.stg_orders" });

      // The remounted graph asks for its graph and its neighbours again.
      panel.init();
      expect(lastRender().redraw).toBeUndefined();
      await ask("upstreamTables", "model.p.stg_orders");
      await ask("downstreamTables", "model.p.stg_orders");
      reparse();
      expect(lastRender().redraw).toBeUndefined();
    });

    it("redraws when a drawn neighbour's count changes", () => {
      // A new model reads customers, which is drawn with no children.
      parents["model.p.payments"] = ["model.p.customers"];
      reparse();
      expect(lastRender().redraw).toBe(true);
    });

    it("keeps the canvas when the served neighbours are as they were", () => {
      reparse();
      expect(lastRender().redraw).toBeUndefined();
      // A ref change away from the drawn nodes keeps it too.
      parents["model.p.payments"] = ["model.p.stg_customers"];
      reparse();
      expect(lastRender().redraw).toBeUndefined();
    });

    it("forgets the neighbours it served when the graph asks for a new canvas", async () => {
      // The graph's Reset clears its canvas and asks again.
      panel.init();
      parents["model.p.orders"] = ["model.p.stg_customers"];
      reparse();
      expect(lastRender().redraw).toBeUndefined();

      // So does a view that is closed and opened again.
      await ask("downstreamTables", "model.p.stg_orders");
      (panel as any).forgetDrawnGraph();
      parents["model.p.orders"] = ["model.p.stg_orders"];
      reparse();
      expect(lastRender().redraw).toBeUndefined();
    });

    it("leaves a starting node off the canvas to the webview, which draws it on a new one", () => {
      activate("payments.sql");
      parents["model.p.orders"] = ["model.p.stg_customers"];
      reparse();
      expect(lastRender().node).toEqual({ table: "model.p.payments" });
      expect(lastRender().redraw).toBeUndefined();
      // That canvas was served nothing yet: stg_orders' change is no reason to redraw it.
      parents["model.p.orders"] = ["model.p.stg_orders"];
      reparse();
      expect(lastRender().redraw).toBeUndefined();
    });

    it("redraws when the starting node is a drawn neighbour whose edges moved", () => {
      // orders is on stg_orders' canvas, so the webview keeps that canvas for it.
      activate("orders.sql");
      parents["model.p.orders"] = ["model.p.stg_customers"];
      reparse();
      expect(lastRender().node).toEqual({ table: "model.p.orders" });
      expect(lastRender().redraw).toBe(true);
    });

    it("redraws nothing, and still renders, when the comparison fails", () => {
      Object.assign((panel as any).dbtLineageService, {
        getUpstreamTables: () => {
          throw new Error("no manifest");
        },
      });
      parents["model.p.orders"] = ["model.p.stg_customers"];
      const rendered = posted("render").length;
      reparse();
      expect(posted("render").length).toBeGreaterThan(rendered);
      expect(lastRender().node).toEqual({ table: "model.p.stg_orders" });
      expect(lastRender().redraw).toBeUndefined();
      // Logged as the redraw check, not as a lineage card detail.
      expect((panel as any).dbtTerminal.debug).toHaveBeenCalledWith(
        "Lineage:servedNeighboursChanged",
        expect.any(String),
        expect.any(Error),
      );
      expect((panel as any).dbtTerminal.debug).not.toHaveBeenCalledWith(
        "Lineage:buildCard",
        expect.anything(),
        expect.anything(),
      );
    });
  });

  it("says the active model is missing because its own file failed to parse", () => {
    blocking = { message: SYNTAX, category: "manifest-rebuild" };
    event = manifest(["stg_orders"], failed(SYNTAX));
    activate("customers.sql");
    panel.eventMapChanged(new Map());

    expect(lastRender().node).toBeUndefined();
    expect(lastRender().lineageCard).toMatchObject({
      kind: "model-not-parsed",
      title: "customers isn't in the graph",
      actions: [
        { id: "openFile", args: { path: "models/customers.sql", line: 9 } },
        { id: "showProblems" },
      ],
    });
    expect(sendTelemetryEvent).toHaveBeenCalledWith("lineageStateShown", {
      kind: "model-not-parsed",
    });
  });

  it("keeps today's card for a model missing from a manifest that isn't partial", () => {
    blocking = { message: SYNTAX, category: "manifest-rebuild" };
    event = manifest(["stg_orders"]);
    activate("customers.sql");
    panel.eventMapChanged(new Map());

    expect(lastRender().lineageCard.kind).not.toBe("model-not-parsed");
  });

  it("marks the first graph drawn from a partial manifest in lineageRendered", () => {
    blocking = { message: BROKEN_REF, category: "manifest-rebuild" };
    event = manifest(["stg_orders"], failed(BROKEN_REF));
    panel.eventMapChanged(new Map());

    expect(sendTelemetryEvent).toHaveBeenCalledWith(
      "lineageRendered",
      expect.objectContaining({
        staleManifest: "true",
        partialManifest: "true",
      }),
      undefined,
    );
  });

  it("reports no recovery while the partial notice shows, and one when a clean parse ends it", () => {
    blocking = { message: BROKEN_REF, category: "manifest-rebuild" };
    event = manifest(["stg_orders"], failed(BROKEN_REF));
    panel.eventMapChanged(new Map());

    // The diagnostics clear, and the next parse still leaves a file out.
    blocking = undefined;
    event = manifest(["stg_orders"], failed(SYNTAX));
    panel.eventMapChanged(new Map());
    expect(lastRender().lineageBanner.id).toBe("partial-graph");
    expect(recovered()).toEqual([]);

    event = manifest(["stg_orders"]);
    panel.eventMapChanged(new Map());
    expect(lastRender().lineageBanner).toBeUndefined();
    expect(recovered()).toEqual([
      expect.objectContaining({
        diagnosticCategory: "manifest-rebuild",
        graphBefore: "stale",
      }),
    ]);
  });

  it("counts the partial notice as an error shown when the error comes after the graph", () => {
    jest.useFakeTimers();
    event = manifest(["stg_orders"], failed(BROKEN_REF));
    panel.eventMapChanged(new Map());

    blocking = { message: BROKEN_REF, category: "manifest-rebuild" };
    panel.changedDiagnostics();
    jest.advanceTimersByTime(250);
    expect(posted("lineageBanner")).toHaveLength(0);

    blocking = undefined;
    event = manifest(["stg_orders"]);
    panel.eventMapChanged(new Map());
    expect(recovered()).toEqual([
      expect.objectContaining({ graphBefore: "stale" }),
    ]);
  });

  it("shows a left-out model's card with no error standing, and reports no error for it", () => {
    event = manifest(["stg_orders"], failed(SYNTAX));
    activate("customers.sql");
    panel.eventMapChanged(new Map());

    expect(lastRender().lineageCard.kind).toBe("model-not-parsed");
    expect((panel as any).telemetry.sendTelemetryError).not.toHaveBeenCalled();
    expect((panel as any).errorEpisodes.size).toBe(0);
  });

  it("opens a left-out model's file in its project after its editor closes", async () => {
    event = manifest(["stg_orders"], failed(SYNTAX));
    activate("customers.sql");
    panel.eventMapChanged(new Map());
    const open = lastRender().lineageCard.actions[0];
    expect(open.id).toBe("openFile");

    // The card stays up; with no editor the manifest service has no project.
    (window as any).activeTextEditor = undefined;
    (panel as any).queryManifestService.getProject.mockReturnValue(undefined);
    const showTextDocument = jest.fn();
    (window as any).showTextDocument = showTextDocument;
    (panel as any).fileExists = (filePath: string) =>
      filePath === native("/ws/models/customers.sql");
    (panel as any).listPackages = () => [];

    await panel.handleCommand({
      command: "lineageCardAction",
      args: { kind: "model-not-parsed", action: "openFile", params: open.args },
    });

    expect(showTextDocument).toHaveBeenCalledWith(
      { fsPath: native("/ws/models/customers.sql") },
      expect.objectContaining({ selection: expect.anything() }),
    );
    delete (window as any).showTextDocument;
  });
  it("drops a Try again's line once a left-out model's card has shown", () => {
    blocking = { message: BROKEN_REF, category: "manifest-rebuild" };
    event = manifest(["stg_orders"], failed(SYNTAX));
    // A Try again on this error ended on it.
    (panel as any).checkedAgain = {
      message: BROKEN_REF,
      root: native("/ws"),
      at: new Date(),
    };
    activate("orders.sql");
    panel.eventMapChanged(new Map());
    expect(lastRender().lineageCard.checked).toMatch(/still the same error$/);

    activate("customers.sql");
    panel.eventMapChanged(new Map());
    expect(lastRender().lineageCard.kind).toBe("model-not-parsed");

    activate("orders.sql");
    panel.eventMapChanged(new Map());
    expect(lastRender().lineageCard.checked).toBeUndefined();
  });
});
