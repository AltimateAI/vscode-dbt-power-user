import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  jest,
} from "@jest/globals";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "fs";
import { tmpdir } from "os";
import { dirname, join } from "path";
import { ConfigurationTarget, extensions, Uri, workspace } from "vscode";
import { PythonEnvironment } from "../../dbt_client/pythonEnvironment";

// The module object itself, which the extension's calls read.
const childProcess = require("child_process") as typeof import("child_process");
const mockWorkspace = workspace as unknown as Record<string, unknown>;

/**
 * The selected interpreter exists and has no dbt. The lineage card offers
 * another Python that imports dbt, the one dbt Core last worked with first,
 * and its button selects it.
 */
describe("another Python with dbt", () => {
  let dir: string;
  let root: string;
  let selected: string;
  let execFile: jest.Mock;
  let updateActiveEnvironmentPath: jest.Mock;
  let updateSetting: jest.Mock;
  // `dbt.dbtPythonPathOverride` by the level it is set at.
  let override: {
    workspaceFolderValue?: string;
    workspaceValue?: string;
    globalValue?: string;
  };
  // What each command reports when it imports dbt.
  let withDbt: Record<string, { executable?: string; dbt?: string }>;
  const saved = {
    folders: workspace.workspaceFolders,
    getConfiguration: (
      workspace.getConfiguration as jest.Mock
    ).getMockImplementation(),
  };

  const file = (...segments: string[]) => {
    const path = join(...segments);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, "");
    return path;
  };
  // Where the extension looks for the interpreter of a virtual environment.
  const venv = (base: string, name = ".venv") => {
    file(base, name, "pyvenv.cfg");
    return process.platform === "win32"
      ? file(base, name, "Scripts", "python.exe")
      : file(base, name, "bin", "python");
  };
  const ran = () => execFile.mock.calls.map((call) => String(call[0]));

  async function environment({ pythonExtension = true } = {}) {
    const terminal = {
      debug: jest.fn(),
      info: jest.fn(),
      warn: jest.fn(),
      error: jest.fn(),
    };
    const python = new PythonEnvironment(terminal as any);
    (python as any).activatePythonExtension = async () => {
      (python as any)._pythonExtensionAvailable = pythonExtension;
      return {
        getPythonPath: () => (pythonExtension ? selected : ""),
        getEnvVars: () => ({ vars: { PATH: "/usr/bin" }, sources: {} }),
        onDidChangeExecutionDetails: () => ({ dispose: () => undefined }),
      };
    };
    await python.initialize();
    return python;
  }

  beforeEach(() => {
    dir = realpathSync.native(mkdtempSync(join(tmpdir(), "with-dbt-")));
    root = join(dir, "ws");
    selected = file(dir, "selected", "bin", "python");
    override = {};
    withDbt = {};
    execFile = jest.spyOn(childProcess, "execFile").mockImplementation(((
      command: string,
      _args: string[],
      _options: unknown,
      callback: (error: Error | null, stdout: string) => void,
    ) => {
      const found = withDbt[command];
      if (found) {
        callback(
          null,
          `3.12\n${found.executable ?? command}\n${found.dbt ?? "1.11.2"}\n`,
        );
      } else {
        callback(new Error("No module named 'dbt'"), "");
      }
      return {};
    }) as never) as unknown as jest.Mock;
    updateActiveEnvironmentPath = jest.fn(async () => undefined);
    (extensions.getExtension as jest.Mock).mockReturnValue({
      isActive: true,
      exports: { environments: { updateActiveEnvironmentPath } },
    });
    updateSetting = jest.fn(async () => undefined);
    (workspace.getConfiguration as jest.Mock).mockImplementation(() => ({
      get: (key: string, fallback?: unknown) =>
        key === "dbtPythonPathOverride"
          ? (override.workspaceFolderValue ??
            override.workspaceValue ??
            override.globalValue ??
            fallback)
          : fallback,
      inspect: () => override,
      update: updateSetting,
    }));
    mockWorkspace.workspaceFolders = [
      { uri: Uri.file(root), name: "ws", index: 0 },
    ];
    mockWorkspace.isTrusted = true;
    mockWorkspace.findFiles = jest.fn(async () => []);
  });

  afterEach(() => {
    execFile.mockRestore();
    (extensions.getExtension as jest.Mock).mockReset();
    (workspace.getConfiguration as jest.Mock).mockImplementation(
      saved.getConfiguration!,
    );
    mockWorkspace.workspaceFolders = saved.folders;
    delete mockWorkspace.isTrusted;
    delete mockWorkspace.findFiles;
    rmSync(dir, { recursive: true, force: true });
  });

  describe("the search", () => {
    it("takes the one dbt Core last worked with before the workspace's", async () => {
      const remembered = venv(join(dir, "elsewhere"), "dbt-env");
      const inWorkspace = venv(root);
      withDbt = { [remembered]: { dbt: "1.10.4" }, [inWorkspace]: {} };
      const python = await environment();
      python.rememberedInterpreter = () => remembered;

      await expect(python.findPythonWithDbt(root)).resolves.toEqual({
        source: "remembered",
        found: {
          path: remembered,
          environment: "dbt-env",
          pythonVersion: "3.12",
          dbtVersion: "1.10.4",
        },
      });
    });

    it("goes on to the workspace's when that one no longer imports dbt", async () => {
      const inWorkspace = venv(root);
      withDbt = { [inWorkspace]: {} };
      const python = await environment();
      python.rememberedInterpreter = () => join(dir, "deleted", "python");

      await expect(python.findPythonWithDbt(root)).resolves.toMatchObject({
        source: "workspaceVenv",
        found: { path: inWorkspace, environment: ".venv" },
      });
    });

    it("reads the default interpreter of the project's own folder in a window with several", async () => {
      const second = join(dir, "second");
      const inSecond = file(second, "custom", "python");
      const folder = { uri: Uri.file(second), name: "second", index: 1 };
      mockWorkspace.workspaceFolders = [
        ...(mockWorkspace.workspaceFolders as unknown[]),
        folder,
      ];
      (workspace.getWorkspaceFolder as jest.Mock).mockReturnValueOnce(folder);
      (workspace.getConfiguration as jest.Mock).mockImplementation(((
        _section: string,
        scope?: Uri,
      ) => ({
        get: (key: string, fallback?: unknown) =>
          key === "defaultInterpreterPath" && scope?.fsPath === second
            ? join("${workspaceFolder}", "custom", "python")
            : fallback,
      })) as never);
      withDbt = { [inSecond]: {} };
      const python = await environment();

      await expect(python.findPythonWithDbt(second)).resolves.toMatchObject({
        source: "defaultInterpreterPath",
        found: { path: inSecond },
      });
    });

    it("names no environment for a Python that is in none", async () => {
      const executable = file(dir, "usr", "bin", "python3");
      withDbt = { python3: { executable } };
      const python = await environment();

      const { source, found } = await python.findPythonWithDbt(root);

      expect(source).toBe("path");
      expect(found).toMatchObject({ path: executable });
      expect(found?.environment).toBeUndefined();
    });

    it("finds nothing when no other Python imports dbt", async () => {
      venv(root);
      const python = await environment();

      await expect(python.findPythonWithDbt(root)).resolves.toEqual({
        source: "none",
      });
    });

    it("runs no interpreter inside an untrusted workspace, the remembered and the selected ones included", async () => {
      const remembered = venv(root, "dbt-env");
      selected = venv(root);
      withDbt = { [remembered]: {}, [selected]: {} };
      mockWorkspace.isTrusted = false;
      const python = await environment();
      python.rememberedInterpreter = () => remembered;

      await expect(python.findPythonWithDbt(root)).resolves.toEqual({
        source: "none",
      });
      expect(ran().sort()).toEqual(["python", "python3"]);
    });

    // A link in the same folder, as `python3` next to `python`.
    (process.platform === "win32" ? it.skip : it)(
      "never finds the selected interpreter under another spelling",
      async () => {
        const alias = join(dirname(selected), "python3");
        symlinkSync("python", alias);
        symlinkSync(join(dir, "selected"), join(dir, "linked"));
        const linked = join(dir, "linked", "bin", "python");
        const python = await environment();
        for (const spelling of [
          alias,
          linked,
          `${dir}/selected/../selected/bin/python`,
        ]) {
          withDbt = { [spelling]: {} };
          python.rememberedInterpreter = () => spelling;
          await expect(python.findPythonWithDbt(root)).resolves.toEqual({
            source: "none",
          });
          expect(ran()).toContain(spelling);
        }
      },
    );

    // Virtual environments link to the Python that made them.
    (process.platform === "win32" ? it.skip : it)(
      "tells an environment from the selected one made from the same Python",
      async () => {
        const base = file(dir, "usr", "bin", "python3.12");
        const link = (name: string) => {
          const path = join(dir, name, "bin", "python");
          mkdirSync(dirname(path), { recursive: true });
          symlinkSync(base, path);
          return path;
        };
        selected = link("venv-a");
        const other = link("venv-b");
        withDbt = { [other]: {} };
        const python = await environment();
        python.rememberedInterpreter = () => other;

        await expect(python.findPythonWithDbt(root)).resolves.toMatchObject({
          source: "remembered",
          found: { path: other },
        });
      },
    );

    it("finds nothing when the selected interpreter imports dbt by now", async () => {
      withDbt = { [selected]: {}, [venv(root)]: {} };
      const python = await environment();

      await expect(python.findPythonWithDbt(root)).resolves.toEqual({
        source: "selected",
      });
    });

    it("doesn't look where nothing selects an interpreter", async () => {
      withDbt = { [venv(root)]: {} };
      const python = await environment({ pythonExtension: false });

      await expect(python.findPythonWithDbt(root)).resolves.toEqual({
        source: "none",
      });
      expect(execFile).not.toHaveBeenCalled();
    });
  });

  it("says whether an interpreter imports dbt, without running an untrusted workspace's", async () => {
    const inWorkspace = venv(root);
    withDbt = { [inWorkspace]: {} };
    const python = await environment();

    await expect(python.importsDbt(inWorkspace)).resolves.toBe(true);
    await expect(python.importsDbt(selected)).resolves.toBe(false);
    execFile.mockClear();
    mockWorkspace.isTrusted = false;
    await expect(python.importsDbt(inWorkspace)).resolves.toBe(false);
    expect(execFile).not.toHaveBeenCalled();
  });

  describe("selecting it", () => {
    let other: string;
    beforeEach(() => {
      other = venv(root);
      withDbt = { [other]: {} };
    });

    it("tells the Python extension, for the project's folder", async () => {
      const python = await environment();

      await python.usePythonWithDbt(join(root, "transform"), other);

      expect(updateActiveEnvironmentPath).toHaveBeenCalledTimes(1);
      expect(updateActiveEnvironmentPath).toHaveBeenCalledWith(
        other,
        workspace.workspaceFolders![0],
      );
      expect(updateSetting).not.toHaveBeenCalled();
    });

    it.each([
      ["workspaceFolderValue", ConfigurationTarget.WorkspaceFolder],
      ["workspaceValue", ConfigurationTarget.Workspace],
      ["globalValue", ConfigurationTarget.Global],
    ])("updates the override where it is set: %s", async (level, target) => {
      // A lower level's value doesn't apply, so it stays.
      override = { globalValue: selected, [level]: selected };
      const python = await environment();

      await python.usePythonWithDbt(root, other);

      expect(updateSetting.mock.calls).toEqual([
        ["dbtPythonPathOverride", other, target],
      ]);
      expect(updateActiveEnvironmentPath).not.toHaveBeenCalled();
    });

    it.each([
      ["workspaceFolderValue", "its folder"],
      ["workspaceValue", "every folder"],
    ])(
      "announces the change of an override set as %s, for %s",
      async (level, scope) => {
        override = { [level]: selected };
        const python = await environment();
        const calls = (workspace.onDidChangeConfiguration as jest.Mock).mock
          .calls;
        const listener = calls[calls.length - 1][0] as (event: unknown) => void;
        mockWorkspace.workspaceFolders = [
          ...workspace.workspaceFolders!,
          { uri: Uri.file(join(dir, "sibling")) },
        ];
        updateSetting.mockImplementation(async () => {
          listener({
            affectsConfiguration: (key: string, uri?: Uri) =>
              key === "dbt.dbtPythonPathOverride" &&
              (!uri || level === "workspaceValue" || uri.fsPath === root),
          });
          await new Promise((resolve) => setImmediate(resolve));
        });
        const heard: string[] = [];
        python.onPythonEnvironmentChanged((changed) =>
          heard.push(changed?.fsPath ?? "every folder"),
        );

        await python.usePythonWithDbt(root, other);
        await new Promise((resolve) => setImmediate(resolve));

        expect(heard).toEqual([scope === "its folder" ? root : scope]);
      },
    );

    it("leaves the announcement to the setting without the Python extension", async () => {
      override = { workspaceValue: selected };
      const python = await environment({ pythonExtension: false });
      const heard: string[] = [];
      python.onPythonEnvironmentChanged((changed) =>
        heard.push(changed?.fsPath ?? "every folder"),
      );

      await python.usePythonWithDbt(root, other);
      await new Promise((resolve) => setImmediate(resolve));

      expect(updateSetting).toHaveBeenCalledTimes(1);
      expect(heard).toEqual([]);
    });

    it("leaves an override that isn't in effect, and tells the Python extension", async () => {
      override = { workspaceValue: join(dir, "deleted", "python") };
      const python = await environment();

      await python.usePythonWithDbt(root, other);

      expect(updateSetting).not.toHaveBeenCalled();
      expect(updateActiveEnvironmentPath).toHaveBeenCalledTimes(1);
    });

    it.each([
      ["with the Python extension", undefined],
      ["with an override", "set"],
    ])(
      "selects nothing when it no longer imports dbt, %s",
      async (_case, set) => {
        override = set ? { workspaceValue: selected } : {};
        withDbt = {};
        const python = await environment();

        await expect(python.usePythonWithDbt(root, other)).rejects.toThrow(
          `${other} is gone, or dbt no longer loads in it`,
        );
        expect(updateActiveEnvironmentPath).not.toHaveBeenCalled();
        expect(updateSetting).not.toHaveBeenCalled();
      },
    );
  });
});
