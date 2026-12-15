import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  jest,
} from "@jest/globals";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import * as path from "path";
import { commands, EventEmitter, Uri, window, workspace } from "vscode";
import { SourceWatcherCheck } from "../../dbt_client/sourceWatcherCheck";

const DEBOUNCE_MS = 2000;
const WAIT_MS = DEBOUNCE_MS + SourceWatcherCheck.GRACE_MS;

type FakeProject = ReturnType<typeof fakeProject>;

function fakeProject(root: string, name = path.basename(root)) {
  const changed = new EventEmitter<void>();
  for (const dir of ["models", "macros", "seeds", "target", "dbt_packages"]) {
    mkdirSync(path.join(root, dir), { recursive: true });
  }
  let live = 0;
  return {
    projectRoot: Uri.file(root),
    onSourceFileChanged: (listener: () => void) => {
      const subscription = changed.event(listener);
      let disposed = false;
      live++;
      return {
        dispose: () => {
          if (!disposed) {
            disposed = true;
            live--;
            subscription.dispose();
          }
        },
      };
    },
    /** Subscriptions to `onSourceFileChanged` not disposed yet. */
    liveSubscriptions: () => live,
    /** The source watcher reports a change. */
    report: () => changed.fire(),
    hasParsedManifest: jest.fn(() => true),
    getDebounceForRebuildManifest: () => DEBOUNCE_MS,
    getModelPaths: (): string[] | undefined => [path.join(root, "models")],
    getMacroPaths: (): string[] | undefined => [path.join(root, "macros")],
    getSeedPaths: (): string[] | undefined => [path.join(root, "seeds")],
    getTargetPath: (): string | undefined => path.join(root, "target"),
    getPackageInstallPath: (): string | undefined =>
      path.join(root, "dbt_packages"),
    getProjectName: () => name,
  };
}

/** A saved document's URI (the mock's `Uri.file` has no scheme). */
const fileUri = (fsPath: string, scheme = "file") => ({ fsPath, scheme });

const flush = async () => {
  for (let i = 0; i < 5; i++) {
    await Promise.resolve();
  }
};

describe("SourceWatcherCheck", () => {
  let dir: string;
  let projects: FakeProject[];
  let globalState: Map<string, unknown>;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  type AnyMock = jest.Mock<(...args: any[]) => any>;
  let container: {
    findDBTProject: AnyMock;
    getFromGlobalState: AnyMock;
    setToGlobalState: AnyMock;
  };
  let telemetry: { sendTelemetryEvent: AnyMock };
  let terminal: { debug: AnyMock };
  let check: SourceWatcherCheck;
  let willSave: (event: {
    document: { uri: ReturnType<typeof fileUri> };
  }) => void;
  let didSave: (document: { uri: ReturnType<typeof fileUri> }) => void;
  let writes = 0;

  /** VS Code saves `file`, writing it unless `write` is false. The watcher
   * reports the change at `report` ("before": between the write and VS Code
   * saying it saved; "after": once it did), or never. */
  const save = (
    file: string,
    {
      write = true,
      report,
      scheme = "file",
    }: {
      write?: boolean;
      report?: FakeProject | ["before", FakeProject];
      scheme?: string;
    } = {},
  ) => {
    const document = { uri: fileUri(file, scheme) };
    willSave({ document });
    if (write) {
      writeFileSync(file, `select ${++writes}\n`.repeat(writes));
    }
    if (Array.isArray(report)) {
      report[1].report();
    }
    didSave(document);
    if (report !== undefined && !Array.isArray(report)) {
      report.report();
    }
    jest.advanceTimersByTime(WAIT_MS);
  };

  beforeEach(() => {
    jest.useFakeTimers();
    jest.clearAllMocks();
    dir = mkdtempSync(path.join(tmpdir(), "source-watcher-check-"));
    projects = [
      fakeProject(path.join(dir, "a")),
      fakeProject(path.join(dir, "b")),
    ];
    globalState = new Map();
    container = {
      findDBTProject: jest.fn((uri: { fsPath: string }) =>
        projects.find((project) =>
          uri.fsPath.startsWith(project.projectRoot.fsPath + path.sep),
        ),
      ),
      getFromGlobalState: jest.fn((key: string) => globalState.get(key)),
      setToGlobalState: jest.fn((key: string, value: unknown) =>
        globalState.set(key, value),
      ),
    };
    telemetry = { sendTelemetryEvent: jest.fn() };
    terminal = { debug: jest.fn() };
    check = new SourceWatcherCheck(
      container as never,
      telemetry as never,
      terminal as never,
    );
    const lastListener = (subscribe: unknown) => {
      const calls = (subscribe as jest.Mock).mock.calls;
      return calls[calls.length - 1][0];
    };
    willSave = lastListener(
      workspace.onWillSaveTextDocument,
    ) as typeof willSave;
    didSave = lastListener(workspace.onDidSaveTextDocument) as typeof didSave;
  });

  afterEach(() => {
    check.dispose();
    for (const project of projects) {
      expect(project.liveSubscriptions()).toBe(0);
    }
    jest.useRealTimers();
    rmSync(dir, { recursive: true, force: true });
  });

  const model = (project = 0, name = "a.sql") =>
    path.join(projects[project].projectRoot.fsPath, "models", name);

  it("suggests re-parsing after two saves the watcher doesn't report, once per project per session", async () => {
    save(model());
    await flush();
    expect(window.showInformationMessage).not.toHaveBeenCalled();

    save(model(0, "b.yml"));
    await flush();
    expect(window.showInformationMessage).toHaveBeenCalledTimes(1);
    expect((window.showInformationMessage as jest.Mock).mock.calls[0]).toEqual([
      expect.stringContaining("Saved changes in a aren't reaching"),
      SourceWatcherCheck.REPARSE,
      SourceWatcherCheck.DONT_SHOW_AGAIN,
    ]);
    expect(telemetry.sendTelemetryEvent).toHaveBeenCalledWith(
      "sourceWatcherSilent",
      { action: "shown" },
    );

    save(model());
    save(model());
    await flush();
    expect(window.showInformationMessage).toHaveBeenCalledTimes(1);
  });

  it("doesn't suggest while the watcher reports saves", async () => {
    for (let i = 0; i < 4; i++) {
      save(model(), { report: projects[0] });
    }
    await flush();
    expect(window.showInformationMessage).not.toHaveBeenCalled();
  });

  it("counts a change reported before VS Code says the file is saved", async () => {
    save(model(), { report: ["before", projects[0]] });
    save(model(), { report: ["before", projects[0]] });
    await flush();
    expect(window.showInformationMessage).not.toHaveBeenCalled();
  });

  it("starts counting again after a reported save", async () => {
    save(model());
    save(model(), { report: projects[0] });
    save(model());
    await flush();
    expect(window.showInformationMessage).not.toHaveBeenCalled();

    save(model());
    await flush();
    expect(window.showInformationMessage).toHaveBeenCalledTimes(1);
  });

  it("doesn't count a save that wrote nothing", async () => {
    writeFileSync(model(), "select 1\n");
    save(model(), { write: false });
    save(model(), { write: false });
    await flush();
    expect(window.showInformationMessage).not.toHaveBeenCalled();
  });

  it("only counts files the watcher watches, in a project that has parsed", async () => {
    const root = projects[0].projectRoot.fsPath;
    const unwatched = [
      path.join(root, "analyses", "x.sql"),
      path.join(root, "target", "x.sql"),
      path.join(root, "models", "notes.md"),
      path.join(root, "dbt_project.yml"),
    ];
    mkdirSync(path.join(root, "analyses"));
    for (const file of unwatched) {
      save(file);
      save(file);
    }
    save(model(), { scheme: "vscode-remote" });
    save(model(), { scheme: "vscode-remote" });
    projects[0].hasParsedManifest.mockReturnValue(false);
    save(model());
    save(model());
    await flush();
    expect(window.showInformationMessage).not.toHaveBeenCalled();
  });

  it("leaves out the target and packages paths and package-lock.yml inside a source path", async () => {
    const root = projects[0].projectRoot.fsPath;
    projects[0].getModelPaths = () => [root];
    save(path.join(root, "target", "compiled.sql"));
    save(path.join(root, "dbt_packages", "pkg.sql"));
    save(path.join(root, "package-lock.yml"));
    save(path.join(root, "package-lock.yml"));
    await flush();
    expect(window.showInformationMessage).not.toHaveBeenCalled();

    save(path.join(root, "top.sql"));
    save(path.join(root, "top.sql"));
    await flush();
    expect(window.showInformationMessage).toHaveBeenCalledTimes(1);
  });

  it("counts each project's saves separately", async () => {
    save(model(0));
    save(model(1));
    await flush();
    expect(window.showInformationMessage).not.toHaveBeenCalled();
  });

  it('re-parses the project on "Re-parse now"', async () => {
    (window.showInformationMessage as jest.Mock).mockReturnValueOnce(
      Promise.resolve(SourceWatcherCheck.REPARSE),
    );
    save(model());
    save(model());
    await flush();
    expect(commands.executeCommand).toHaveBeenCalledWith(
      "dbtPowerUser.reparseProject",
      projects[0].projectRoot,
    );
  });

  it('stops suggesting after "Don\'t show again"', async () => {
    (window.showInformationMessage as jest.Mock).mockReturnValueOnce(
      Promise.resolve(SourceWatcherCheck.DONT_SHOW_AGAIN),
    );
    save(model(0));
    save(model(0));
    await flush();
    expect(globalState.get(SourceWatcherCheck.DISMISSED_KEY)).toBe(true);

    save(model(1));
    save(model(1));
    await flush();
    expect(window.showInformationMessage).toHaveBeenCalledTimes(1);
  });

  it("lets a newer save of a file replace one that failed, even when the newer one doesn't count", async () => {
    // Two saves fail: VS Code never says they saved.
    willSave({ document: { uri: fileUri(model(0, "a.sql")) } });
    willSave({ document: { uri: fileUri(model(0, "b.sql")) } });
    const root = projects[0].projectRoot.fsPath;
    projects[0].getModelPaths = () => [path.join(root, "other_models")];
    save(model(0, "a.sql"));
    save(model(0, "b.sql"));
    await flush();
    expect(window.showInformationMessage).not.toHaveBeenCalled();
    expect(projects[0].liveSubscriptions()).toBe(0);
  });

  it("drops a save whose project is gone by the time it's decided", async () => {
    save(model());
    const document = { uri: fileUri(model()) };
    willSave({ document });
    writeFileSync(model(), "select 'last'\n");
    didSave(document);
    const [removed] = projects.splice(0, 1);
    jest.advanceTimersByTime(WAIT_MS);
    await flush();
    expect(window.showInformationMessage).not.toHaveBeenCalled();
    expect(removed.liveSubscriptions()).toBe(0);
  });

  it("decides nothing once disposed", async () => {
    save(model());
    const document = { uri: fileUri(model()) };
    willSave({ document });
    writeFileSync(model(), "select 'last'\n");
    didSave(document);
    check.dispose();
    jest.advanceTimersByTime(WAIT_MS);
    await flush();
    expect(window.showInformationMessage).not.toHaveBeenCalled();
  });
});
