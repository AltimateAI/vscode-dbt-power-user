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
import { extensions, Uri, workspace } from "vscode";
import {
  isInFolder,
  PythonEnvironment,
} from "../../dbt_client/pythonEnvironment";
import {
  StaticRuntimePythonEnvironment,
  VSCodeRuntimePythonEnvironmentProvider,
} from "../../dbt_client/runtimePythonEnvironmentProvider";

/**
 * In a multi-root workspace each folder selects its own interpreter, and the
 * Python extension reports it per folder. Every dbt project runs on its own
 * folder's interpreter (or `dbt.dbtPythonPathOverride` set for that folder),
 * and a change of one folder's interpreter concerns only that folder's
 * projects.
 */
describe("multi-root workspace: interpreter per folder", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "multiroot-interp-"));
  const interpreter = (name: string) => {
    const file = path.join(dir, name, "bin", "python");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "");
    return file;
  };
  const pyA = interpreter("venv-a");
  const pyB = interpreter("venv-b");
  const pyB2 = interpreter("venv-b2");
  const pyOverride = interpreter("venv-override");

  const root = path.resolve(path.sep, "ws");
  const folderA = {
    uri: Uri.file(path.join(root, "proj_a")),
    name: "proj_a",
    index: 0,
  };
  const folderB = {
    uri: Uri.file(path.join(root, "proj_b")),
    name: "proj_b",
    index: 1,
  };
  const projectA = folderA.uri.fsPath;
  const projectB = path.join(folderB.uri.fsPath, "transform");
  const workspaceFile = Uri.file(path.join(root, "multi.code-workspace"));
  const WINDOW = "window";

  const saved = {
    folders: workspace.workspaceFolders,
    file: (workspace as any).workspaceFile,
    getWorkspaceFolder: workspace.getWorkspaceFolder,
    getConfiguration: (
      workspace.getConfiguration as jest.Mock
    ).getMockImplementation(),
  };
  afterEach(() => {
    (workspace as any).workspaceFolders = saved.folders;
    (workspace as any).workspaceFile = saved.file;
    (workspace as any).getWorkspaceFolder = saved.getWorkspaceFolder;
    (workspace.getConfiguration as jest.Mock).mockImplementation(
      saved.getConfiguration!,
    );
    (extensions.getExtension as jest.Mock).mockReset();
    jest.clearAllMocks();
  });

  let terminal: { debug: jest.Mock; warn: jest.Mock; info: jest.Mock };
  beforeEach(() => {
    terminal = { debug: jest.fn(), warn: jest.fn(), info: jest.fn() };
  });

  /**
   * Two folders. The Python extension selects `selected[folder]` per folder
   * and the first folder's for the workspace file, as it does;
   * `overrides[folder | WINDOW]` is `dbt.dbtPythonPathOverride` set in that
   * folder's or the workspace's settings.
   */
  function multiRootWorkspace({
    overrides = {} as Record<string, string>,
    pythonExtension = true,
  } = {}) {
    const selected: Record<string, string> = {
      [folderA.uri.fsPath]: pyA,
      [folderB.uri.fsPath]: pyB,
    };
    (workspace as any).workspaceFolders = [folderA, folderB];
    (workspace as any).workspaceFile = workspaceFile;
    (workspace as any).getWorkspaceFolder = (uri: Uri) =>
      [folderA, folderB].find((f) => isInFolder(uri.fsPath, f.uri.fsPath));
    const configurationScopes: (string | undefined)[] = [];
    (workspace.getConfiguration as jest.Mock).mockImplementation(((
      section: string,
      scope?: Uri,
    ) => ({
      get: (key: string, fallback?: unknown) => {
        if (section === "dbt" && key === "dbtPythonPathOverride") {
          configurationScopes.push(scope?.fsPath);
          // A folder inherits the workspace's value unless it sets its own.
          return (
            overrides[scope?.fsPath ?? WINDOW] ?? overrides[WINDOW] ?? fallback
          );
        }
        return fallback;
      },
    })) as any);
    const getExecutionDetails = jest.fn((resource?: Uri) => ({
      execCommand: [
        selected[resource?.fsPath ?? ""] ?? selected[folderA.uri.fsPath],
      ],
    }));
    let fireChange: (resource?: Uri) => void = () => {};
    (extensions.getExtension as jest.Mock).mockReturnValue(
      pythonExtension
        ? {
            isActive: true,
            exports: {
              ready: Promise.resolve(),
              environment: {
                getEnvironmentPaths: async () => [],
                getEnvironmentDetails: async () => ({
                  version: ["3", "12", "0"],
                }),
              },
              settings: {
                getExecutionDetails,
                onDidChangeExecutionDetails: jest.fn(
                  (listener: (resource?: Uri) => void) => {
                    fireChange = listener;
                    return { dispose: jest.fn() };
                  },
                ),
              },
            },
          }
        : undefined,
    );
    return {
      selected,
      getExecutionDetails,
      configurationScopes,
      fireChange: (resource?: Uri) => fireChange(resource),
    };
  }

  async function started() {
    const python = new PythonEnvironment(terminal as any);
    await python.initialize();
    const provider = new VSCodeRuntimePythonEnvironmentProvider(python);
    // The provider listens once the environment has initialized.
    await new Promise((resolve) => setTimeout(resolve, 0));
    return { python, provider };
  }

  /** The interpreter dbt-integration starts a project's bridge and commands
   * with: `getPythonPath(projectRoot)`, else `pythonPath`. */
  const interpreterFor = (env: any, projectRoot: string) =>
    typeof env.getPythonPath === "function"
      ? (env.getPythonPath(projectRoot) ?? env.pythonPath)
      : env.pythonPath;

  it("starts each project on its own folder's interpreter", async () => {
    multiRootWorkspace();
    const { python, provider } = await started();
    const environments = [
      provider.getCurrentEnvironment(),
      new StaticRuntimePythonEnvironment(python),
    ];

    for (const env of environments) {
      expect({
        proj_a: interpreterFor(env, projectA),
        proj_b: interpreterFor(env, projectB),
      }).toEqual({ proj_a: pyA, proj_b: pyB });
      // Checks made for no project keep the window's (the first folder's).
      expect(env.pythonPath).toBe(pyA);
    }
  });

  it("asks the Python extension for the project's folder", async () => {
    const { getExecutionDetails } = multiRootWorkspace();
    const { provider } = await started();

    interpreterFor(provider.getCurrentEnvironment(), projectB);

    const asked = getExecutionDetails.mock.calls.map((c) => c[0]?.fsPath);
    expect(asked).toContain(folderB.uri.fsPath);
  });

  it("gives a project in no workspace folder the window's interpreter", async () => {
    multiRootWorkspace();
    const { provider } = await started();

    expect(
      interpreterFor(
        provider.getCurrentEnvironment(),
        path.join(root, "elsewhere"),
      ),
    ).toBe(pyA);
  });

  it("resolves the interpreter when asked, not when the environment was made", async () => {
    const { selected } = multiRootWorkspace();
    const { provider } = await started();
    const env = provider.getCurrentEnvironment();

    selected[folderB.uri.fsPath] = pyB2;
    selected[folderA.uri.fsPath] = pyB2;

    expect(interpreterFor(env, projectB)).toBe(pyB2);
    expect(env.pythonPath).toBe(pyB2);
  });

  describe("dbt.dbtPythonPathOverride", () => {
    it("set in a folder applies to that folder's projects only", async () => {
      const { configurationScopes } = multiRootWorkspace({
        overrides: { [folderB.uri.fsPath]: pyOverride },
      });
      const { provider } = await started();
      const env = provider.getCurrentEnvironment();

      expect({
        proj_a: interpreterFor(env, projectA),
        proj_b: interpreterFor(env, projectB),
        window: env.pythonPath,
      }).toEqual({ proj_a: pyA, proj_b: pyOverride, window: pyA });
      expect(configurationScopes).toContain(folderB.uri.fsPath);
    });

    it("set for the workspace applies to every folder", async () => {
      multiRootWorkspace({ overrides: { [WINDOW]: pyOverride } });
      const { provider } = await started();
      const env = provider.getCurrentEnvironment();

      expect([
        interpreterFor(env, projectA),
        interpreterFor(env, projectB),
        env.pythonPath,
      ]).toEqual([pyOverride, pyOverride, pyOverride]);
    });

    it("that names no usable interpreter is ignored for the folder's selection, with one warning", async () => {
      const junk = '"); print(sys.executable); print("';
      multiRootWorkspace({ overrides: { [folderB.uri.fsPath]: junk } });
      const { provider } = await started();
      const env = provider.getCurrentEnvironment();

      expect(interpreterFor(env, projectB)).toBe(pyB);
      expect(interpreterFor(env, projectB)).toBe(pyB);
      const warnings = terminal.warn.mock.calls.filter((c) =>
        String(c[1]).includes("Ignoring invalid dbtPythonPathOverride"),
      );
      expect(warnings).toHaveLength(1);
      expect(warnings[0][2]).toBe(true);
    });

    it("set in a folder is that folder's interpreter without the Python extension", async () => {
      multiRootWorkspace({
        overrides: { [folderB.uri.fsPath]: pyOverride },
        pythonExtension: false,
      });
      const { provider } = await started();
      const env = provider.getCurrentEnvironment();

      expect({
        proj_a: interpreterFor(env, projectA),
        proj_b: interpreterFor(env, projectB),
        window: env.pythonPath,
      }).toEqual({ proj_a: "", proj_b: pyOverride, window: "" });
    });
  });

  describe("a change of interpreter", () => {
    async function changes() {
      const workspaceSetup = multiRootWorkspace();
      const { python, provider } = await started();
      const heard: unknown[] = [];
      provider.onEnvironmentChanged((_env, scope) => heard.push(scope));
      const settled = () => (python as any).interpreterChangeResolved;
      return { ...workspaceSetup, heard, settled };
    }

    it.each([true, false])(
      "scopes an override edit to its folder (Python extension: %s)",
      async (pythonExtension) => {
        multiRootWorkspace({ pythonExtension });
        const { python, provider } = await started();
        const heard = jest.fn();
        provider.onEnvironmentChanged(heard);
        const calls = (workspace.onDidChangeConfiguration as jest.Mock).mock
          .calls;
        const listener = calls[calls.length - 1][0] as (event: unknown) => void;
        listener({
          affectsConfiguration: (key: string, scope?: Uri) =>
            key === "dbt.dbtPythonPathOverride" &&
            (!scope || scope === folderB.uri),
        });
        await (python as any).interpreterChangeResolved;
        expect(heard).toHaveBeenCalledTimes(1);
        expect(heard).toHaveBeenCalledWith(expect.anything(), {
          workspaceFolder: folderB.uri.fsPath,
        });
      },
    );

    it("for one folder concerns only that folder's projects", async () => {
      const { fireChange, heard, settled } = await changes();

      fireChange(Uri.file(path.join(folderB.uri.fsPath, "models", "a.sql")));
      await settled();

      expect(heard).toEqual([{ workspaceFolder: folderB.uri.fsPath }]);
    });

    it("without a resource, or for one in no folder, concerns every project", async () => {
      const { fireChange, heard, settled } = await changes();

      fireChange(undefined);
      await settled();
      fireChange(workspaceFile);
      await settled();

      expect(heard).toEqual([undefined, undefined]);
    });

    it("superseded by a change for another folder concerns every project", async () => {
      const { fireChange, heard, settled } = await changes();

      fireChange(folderA.uri);
      fireChange(folderB.uri);
      await settled();

      expect(heard).toEqual([undefined]);
    });

    it("superseded by another change for the same folder still concerns that folder only", async () => {
      const { fireChange, heard, settled } = await changes();

      fireChange(folderB.uri);
      fireChange(Uri.file(path.join(folderB.uri.fsPath, "x.sql")));
      await settled();

      expect(heard).toEqual([{ workspaceFolder: folderB.uri.fsPath }]);
    });
  });
});

describe("isInFolder", () => {
  const platform = process.platform;
  const onPlatform = (value: NodeJS.Platform) =>
    Object.defineProperty(process, "platform", {
      value,
      configurable: true,
    });
  afterEach(() => {
    onPlatform(platform);
  });

  const folder = path.resolve(path.sep, "ws", "a");

  it.each<[string, string, boolean]>([
    ["the folder itself", folder, true],
    ["a project inside it", path.join(folder, "nested", "proj"), true],
    ["a sibling sharing its prefix", `${folder}b`, false],
    ["its parent", path.dirname(folder), false],
  ])("%s: %s", (_name, candidate, expected) => {
    expect(isInFolder(candidate, folder)).toBe(expected);
  });

  it("ignores case on macOS", () => {
    onPlatform("darwin");
    expect(isInFolder(path.join(folder.toUpperCase(), "proj"), folder)).toBe(
      true,
    );
  });

  it("keeps case on Linux, where it names different directories", () => {
    onPlatform("linux");
    expect(isInFolder(path.join(folder.toUpperCase(), "proj"), folder)).toBe(
      false,
    );
  });

  it("takes either separator and a trailing one, as dbt-integration does", () => {
    expect(isInFolder(`${folder}/proj`, `${folder}\\`)).toBe(true);
    expect(isInFolder(`${folder}\\proj`, `${folder}/`)).toBe(true);
    expect(isInFolder(`${folder}b\\proj`, folder)).toBe(false);
  });
});
