import {
  CommandProcessExecutionFactory,
  DBTCloudDetection,
  DBTCoreDetection,
} from "@altimateai/dbt-integration";
import { afterEach, beforeEach, describe, expect, it } from "@jest/globals";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { commands, extensions, window, workspace } from "vscode";
import { dbtSetupDiagnostics } from "../../commands/diagnosticsSetup";
import {
  awaitingPythonExtension,
  DBTClient,
  interpreterExists,
} from "../../dbt_client";
import {
  executableCandidates,
  executableProblem,
} from "../../dbt_client/executable";
import { PythonEnvironment } from "../../dbt_client/pythonEnvironment";
import { StaticRuntimePythonEnvironment } from "../../dbt_client/runtimePythonEnvironmentProvider";
import { VSCodeDBTTerminal } from "../../dbt_client/vscodeTerminal";

/**
 * Power User for dbt works without the Python extension in the modes that
 * don't run dbt through Python (fusion, cloud).
 *
 * Before, the Python extension was a hard extension dependency,
 * `PythonEnvironment.initialize` dereferenced it unconditionally, a missing
 * dbt Fusion was reported as a missing Python interpreter, and the
 * diagnostics command stopped at "Python is not installed" in every mode.
 */

type Settings = Record<string, unknown>;

function useSettings(settings: Settings) {
  (workspace.getConfiguration as jest.Mock).mockImplementation(() => ({
    get: (key: string, fallback?: unknown) =>
      key in settings ? settings[key] : fallback,
    has: jest.fn(),
    update: jest.fn(),
    inspect: jest.fn(),
  }));
}

const terminal = () =>
  ({
    debug: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    info: jest.fn(),
    log: jest.fn(),
  }) as any;

beforeEach(() => {
  jest.clearAllMocks();
  (extensions.getExtension as jest.Mock).mockReturnValue(undefined);
  useSettings({});
});

afterEach(() => {
  (workspace.getConfiguration as jest.Mock).mockReset();
  (workspace.getConfiguration as jest.Mock).mockReturnValue({
    get: jest.fn(),
    has: jest.fn(),
    update: jest.fn(),
  });
});

describe("package.json", () => {
  it("does not require the Python extension", () => {
    const manifest = JSON.parse(
      fs.readFileSync(path.join(__dirname, "../../../package.json"), "utf8"),
    );
    expect(manifest.extensionDependencies).not.toContain("ms-python.python");
    expect(manifest.extensionPack ?? []).not.toContain("ms-python.python");
  });
});

describe("PythonEnvironment without the Python extension", () => {
  it("initializes with no interpreter and the process environment", async () => {
    const env = new PythonEnvironment(terminal());
    await expect(env.initialize()).resolves.toBeUndefined();
    expect(env.pythonExtensionAvailable).toBe(false);
    expect(env.pythonPath).toBe("");
    expect(env.allPythonPaths).toEqual([]);
    // Windows spells the variable `Path`; Node's `process.env` resolves the
    // name case-insensitively, a copied plain object does not.
    const pathKey =
      Object.keys(process.env).find((key) => key.toUpperCase() === "PATH") ??
      "PATH";
    expect(env.getEnvironmentVariables()[pathKey]).toBe(process.env[pathKey]);
    const subscription = env.onPythonEnvironmentChanged(() => {});
    expect(typeof subscription.dispose).toBe("function");
  });

  it("uses dbt.dbtPythonPathOverride when one is set", async () => {
    useSettings({ dbtPythonPathOverride: process.execPath });
    const env = new PythonEnvironment(terminal());
    await env.initialize();
    expect(env.pythonPath).toBe(process.execPath);
  });

  it("says whether the interpreter comes from dbt.dbtPythonPathOverride", async () => {
    const env = new PythonEnvironment(terminal());
    await env.initialize();
    expect(env.pythonPathFromOverride).toBe(false);
    useSettings({ dbtPythonPathOverride: "python" });
    expect(env.pythonPathFromOverride).toBe(true);
    useSettings({ dbtPythonPathOverride: process.execPath });
    expect(env.pythonPathFromOverride).toBe(true);
    // An override that is not a usable interpreter is ignored.
    useSettings({ dbtPythonPathOverride: "python; echo hi" });
    expect(env.pythonPathFromOverride).toBe(false);
    expect(env.pythonPath).toBe("");
  });

  it("merges terminal.integrated.env into the environment", async () => {
    useSettings({ "integrated.env": { linux: { FUSION_TEST_VAR: "on" } } });
    const env = new PythonEnvironment(terminal());
    await env.initialize();
    expect(env.getEnvironmentVariables().FUSION_TEST_VAR).toBe("on");
  });

  it("continues without the Python extension when it fails to activate", async () => {
    (extensions.getExtension as jest.Mock).mockReturnValue({
      isActive: false,
      activate: jest.fn(() => Promise.reject(new Error("activation failed"))),
    });
    const env = new PythonEnvironment(terminal());
    await expect(env.initialize()).resolves.toBeUndefined();
    expect(env.pythonExtensionAvailable).toBe(false);
  });
});

describe("interpreter commands without the Python extension", () => {
  let bin: string;
  let savedPath: string | undefined;
  beforeEach(() => {
    bin = fs.mkdtempSync(path.join(os.tmpdir(), "pu-interp-"));
    fs.writeFileSync(path.join(bin, "py-on-path"), "#!/bin/sh\n", {
      mode: 0o755,
    });
    savedPath = process.env.PATH;
    process.env.PATH = bin + path.delimiter + (savedPath ?? "");
  });
  afterEach(() => {
    process.env.PATH = savedPath;
    fs.rmSync(bin, { recursive: true, force: true });
  });

  it("finds a bare command on PATH and an absolute path on disk, nothing else", () => {
    expect(interpreterExists("py-on-path")).toBe(true);
    expect(interpreterExists(path.join(bin, "py-on-path"))).toBe(true);
    expect(interpreterExists("py-not-on-path")).toBe(false);
    expect(interpreterExists(path.join(bin, "gone"))).toBe(false);
    expect(interpreterExists("")).toBe(false);
    expect(interpreterExists(undefined)).toBe(false);
  });

  it("reads `Path` as the search path on Windows only", () => {
    expect(interpreterExists("py-on-path", { PATH: bin })).toBe(true);
    expect(interpreterExists("py-on-path", { Path: bin })).toBe(
      process.platform === "win32",
    );
    expect(interpreterExists("py-on-path", { OTHER: bin })).toBe(false);
  });

  if (process.platform !== "win32") {
    it("preserves symlink traversal in absolute and relative PATH entries", () => {
      const target = path.join(bin, "target");
      fs.mkdirSync(path.join(target, "sub"), { recursive: true });
      fs.symlinkSync(path.join(target, "sub"), path.join(bin, "link"));
      fs.mkdirSync(path.join(bin, "python"));
      fs.writeFileSync(path.join(target, "python"), "", { mode: 0o755 });

      for (const PATH of [`${bin}/link/..`, "link/.."]) {
        const candidates = executableCandidates("python", { PATH }, bin);
        expect(candidates).toEqual([`${bin}/link/../python`]);
        expect(executableProblem(candidates)).toBeUndefined();
      }
    });

    it("searches the launch directory for empty POSIX PATH entries only when PATH is set", () => {
      const command = "python";
      const local = path.join(bin, command);
      const other = path.join(bin, "other");
      fs.mkdirSync(path.join(other, command), { recursive: true });
      fs.writeFileSync(local, "", { mode: 0o755 });
      for (const PATH of ["", `:${other}`, `${other}:`, `${other}::${other}`]) {
        const candidates = executableCandidates(command, { PATH }, bin);
        expect(candidates).toContain(local);
        expect(executableProblem(candidates)).toBeUndefined();
      }
      expect(executableCandidates(command, {}, bin)).toEqual([]);
    });
  }

  it("searches the Windows launch directory before PATH", () => {
    const platform = process.platform;
    const cwd = path.join(bin, "project");
    fs.mkdirSync(cwd);
    fs.mkdirSync(path.join(bin, "python"));
    try {
      Object.defineProperty(process, "platform", { value: "win32" });
      const candidates = executableCandidates("python", { PATH: bin }, cwd);
      expect(executableProblem(candidates)).toContain("is a directory");
      const local = path.join(cwd, "python.EXE");
      fs.writeFileSync(local, "", { mode: 0o755 });
      expect(executableProblem(candidates)).toBeUndefined();
      expect(candidates.indexOf(local)).toBeLessThan(
        candidates.indexOf(path.join(bin, "python")),
      );
    } finally {
      Object.defineProperty(process, "platform", { value: platform });
    }
  });

  it.each(["python", "python.custom"])(
    "checks every Windows Path spelling and native suffix for %s",
    (command) => {
      const platform = process.platform;
      const later = path.join(bin, "later");
      fs.mkdirSync(later);
      fs.mkdirSync(path.join(bin, command));
      try {
        Object.defineProperty(process, "platform", { value: "win32" });
        const env = { Path: bin, PATH: later, PathExt: ".PY" };
        const explicit = path.join(bin, command);
        expect(executableProblem(explicit, env)).toContain("is a directory");
        expect(executableProblem(command, env)).toContain("is a directory");
        fs.writeFileSync(path.join(later, command + ".PY"), "", {
          mode: 0o755,
        });
        fs.writeFileSync(explicit + ".PY", "", { mode: 0o755 });
        expect(executableProblem(command, env)).toContain("is a directory");
        expect(executableProblem(explicit, env)).toContain("is a directory");
        fs.writeFileSync(path.join(later, command + ".COM"), "", {
          mode: 0o755,
        });
        expect(executableProblem(command, env)).toBeUndefined();
        fs.unlinkSync(path.join(later, command + ".COM"));
        fs.writeFileSync(path.join(later, command + ".EXE"), "", {
          mode: 0o755,
        });
        expect(
          executableProblem(command, { PATH: bin, Path: later }),
        ).toBeUndefined();
        fs.writeFileSync(explicit + ".EXE", "", { mode: 0o755 });
        expect(executableProblem(explicit, env)).toBeUndefined();
        expect(executableCandidates("./" + command, env, bin)).toContain(
          explicit + ".EXE",
        );
      } finally {
        Object.defineProperty(process, "platform", { value: platform });
      }
    },
  );

  it("doesn't hold core mode for a dbt.dbtPythonPathOverride command found on PATH", async () => {
    useSettings({ dbtPythonPathOverride: "py-on-path" });
    const env = new PythonEnvironment(terminal());
    await env.initialize();
    expect(env.pythonPath).toBe("py-on-path");
    expect(awaitingPythonExtension("core", env)).toBe(false);
    expect(awaitingPythonExtension("cloud", env)).toBe(false);
  });

  (process.platform === "win32" ? it.skip : it)(
    "reports the only match on PATH when it is not executable",
    async () => {
      const file = path.join(bin, "py-no-execute");
      fs.writeFileSync(file, "", { mode: 0o644 });
      useSettings({ dbtPythonPathOverride: "py-no-execute" });
      const dbt = new DBTClient(new PythonEnvironment(terminal()), () => ({
        detectDBT: async () => false,
      }));
      await dbt.detectDBT();
      expect(window.showErrorMessage).toHaveBeenCalledWith(
        expect.stringContaining(`"${file}" is not executable`),
        "Open setting",
      );
    },
  );

  it("uses a runnable interpreter after a directory on PATH", async () => {
    const name = path.basename(process.execPath);
    fs.mkdirSync(path.join(bin, name));
    useSettings({
      dbtPythonPathOverride: name,
      "integrated.env": {
        linux: {
          PATH: [bin, path.dirname(process.execPath)].join(path.delimiter),
        },
      },
    });
    const dbt = new DBTClient(new PythonEnvironment(terminal()), () => ({
      detectDBT: async () => true,
    }));
    await dbt.detectDBT();
    expect(dbt.dbtInstalled).toBe(true);
    expect(window.showErrorMessage).not.toHaveBeenCalled();
  });

  it("finds an override command on the PATH of terminal.integrated.env, not only the process PATH", async () => {
    const termBin = fs.mkdtempSync(path.join(os.tmpdir(), "pu-term-"));
    fs.writeFileSync(path.join(termBin, "py-term-only"), "#!/bin/sh\n", {
      mode: 0o755,
    });
    try {
      useSettings({
        dbtPythonPathOverride: "py-term-only",
        "integrated.env": {
          linux: { PATH: termBin + path.delimiter + (process.env.PATH ?? "") },
        },
      });
      const env = new PythonEnvironment(terminal());
      await env.initialize();
      expect(interpreterExists("py-term-only")).toBe(false);
      expect(
        interpreterExists("py-term-only", env.getEnvironmentVariables()),
      ).toBe(true);
      expect(awaitingPythonExtension("core", env)).toBe(false);
    } finally {
      fs.rmSync(termBin, { recursive: true, force: true });
    }
  });

  it("holds core mode for an override command that isn't on PATH", async () => {
    useSettings({ dbtPythonPathOverride: "py-not-on-path" });
    const env = new PythonEnvironment(terminal());
    await env.initialize();
    expect(awaitingPythonExtension("core", env)).toBe(true);
    expect(awaitingPythonExtension("fusion", env)).toBe(false);
  });

  it("re-runs detection when dbt.dbtPythonPathOverride changes", async () => {
    const env = new PythonEnvironment(terminal());
    await env.initialize();
    const calls = (workspace.onDidChangeConfiguration as jest.Mock).mock.calls;
    expect(calls.length).toBeGreaterThan(0);
    const listener = calls[calls.length - 1][0] as (event: {
      affectsConfiguration: (section: string) => boolean;
    }) => void;
    const changed = jest.fn();
    env.onPythonEnvironmentChanged(changed);
    // The change is announced once the interpreter it names is resolved.
    const resolved = () => new Promise((resolve) => setImmediate(resolve));
    listener({ affectsConfiguration: () => false });
    await resolved();
    expect(changed).not.toHaveBeenCalled();
    listener({
      affectsConfiguration: (section) =>
        section === "dbt.dbtPythonPathOverride",
    });
    await resolved();
    expect(changed).toHaveBeenCalledTimes(1);
  });
});

describe("DBTClient without the Python extension", () => {
  let detections = 0;
  async function client(dbtInstalled: boolean) {
    detections = 0;
    const env = new PythonEnvironment(terminal());
    const dbtClient = new DBTClient(env, () => ({
      detectDBT: () => {
        detections++;
        return Promise.resolve(dbtInstalled);
      },
    }));
    await dbtClient.detectDBT();
    return dbtClient;
  }

  const messages = () =>
    (window.showErrorMessage as jest.Mock).mock.calls.map((call) => call[0]);

  it.each([
    ["core", "directory"],
    ["corecommand", "directory"],
    ["cloud", "directory"],
    ...(process.platform === "win32"
      ? []
      : [
          ["core", "file"],
          ["cloud", "file"],
        ]),
  ])("explains a %s launch failure for a %s", async (mode, kind) => {
    const bin = fs.mkdtempSync(path.join(os.tmpdir(), "dbt-bin-"));
    try {
      const python = path.join(bin, "python");
      const command = mode === "cloud" ? path.join(bin, "dbt") : python;
      if (mode === "cloud") {
        fs.writeFileSync(python, "", { mode: 0o755 });
      }
      if (kind === "directory") {
        fs.mkdirSync(command);
      } else {
        fs.writeFileSync(command, "", { mode: 0o644 });
      }
      useSettings({ dbtIntegration: mode, dbtPythonPathOverride: python });
      (window.createOutputChannel as jest.Mock).mockReturnValueOnce(terminal());
      const log = new VSCodeDBTTerminal({
        sendTelemetryError: jest.fn(),
        sendTelemetryEvent: jest.fn(),
      } as any);
      log.debug = jest.fn();
      const env = new PythonEnvironment(log);
      const runtime = new StaticRuntimePythonEnvironment(env);
      const factory = new CommandProcessExecutionFactory(log);
      const notice = {
        notInstalledShown: jest.fn(),
        heldWithoutPython: () => undefined,
        notifyHeldWithoutDbtCore: async () => false,
      };
      const dbt = new DBTClient(
        env,
        () =>
          mode === "cloud"
            ? new DBTCloudDetection(factory, runtime, log)
            : new DBTCoreDetection(runtime, factory, log),
        notice,
      );
      (window.showErrorMessage as jest.Mock).mockResolvedValueOnce(
        "Open setting",
      );
      await dbt.detectDBT();
      await dbt.showErrorIfDbtOrPythonNotInstalled();
      expect(messages()).toEqual([expect.stringContaining(command)]);
      expect(messages()[0]).toContain(
        kind === "directory" ? "is a directory" : "is not executable",
      );
      expect(notice.notInstalledShown).toHaveBeenCalledTimes(1);
      if (mode === "cloud") {
        expect(messages()[0]).toContain("PATH");
        expect(notice.notInstalledShown).toHaveBeenCalledWith(
          "dbtCloudCliNotFound",
        );
      } else {
        expect(notice.notInstalledShown).toHaveBeenCalledWith(
          "interpreterNotFound",
          python,
        );
        expect(messages()[0]).toContain("dbt.dbtPythonPathOverride");
        expect(commands.executeCommand).toHaveBeenCalledWith(
          "workbench.action.openSettings",
          "dbt.dbtPythonPathOverride",
        );
      }
    } finally {
      fs.rmSync(bin, { recursive: true, force: true });
    }
  });

  it("reports an unusable Cloud interpreter even with the Python extension active", async () => {
    useSettings({ dbtIntegration: "cloud", dbtPythonPathOverride: "." });
    const env = new PythonEnvironment(terminal());
    jest.spyOn(env, "pythonExtensionAvailable", "get").mockReturnValue(true);
    const detectDBT = jest.fn(async () => true);
    const dbt = new DBTClient(env, () => ({ detectDBT }));
    await dbt.detectDBT();
    expect(detectDBT).not.toHaveBeenCalled();
    expect(dbt.dbtInstalled).toBe(false);
    expect(messages()).toEqual([expect.stringContaining('"." is a directory')]);
  });

  it("checks the adjacent Cloud CLI directory even when detection returns only false", async () => {
    const bin = fs.mkdtempSync(path.join(os.tmpdir(), "dbt-cloud-"));
    try {
      const python = path.join(bin, "python");
      fs.writeFileSync(python, "", { mode: 0o755 });
      const dbt = path.join(bin, "dbt.exe");
      fs.mkdirSync(dbt);
      for (const dir of [bin, path.relative(process.cwd(), bin)]) {
        useSettings({
          dbtIntegration: "cloud",
          dbtPythonPathOverride: path.join(dir, "python"),
        });
        (window.showErrorMessage as jest.Mock).mockClear();
        await client(false);
        expect(messages()).toEqual([
          expect.stringContaining(
            `"${path.join(dir, "dbt.exe")}" is a directory`,
          ),
        ]);
      }
      useSettings({ dbtIntegration: "cloud", dbtPythonPathOverride: python });
      fs.renameSync(dbt, path.join(bin, "dbt"));
      fs.writeFileSync(dbt, "", { mode: 0o755 });
      (window.showErrorMessage as jest.Mock).mockClear();
      await client(false);
      expect(messages()).toEqual(["Please ensure dbt cloud cli is installed."]);
    } finally {
      fs.rmSync(bin, { recursive: true, force: true });
    }
  });

  it("skips adjacent Cloud CLI lookup for a bare Python command", async () => {
    useSettings({
      dbtIntegration: "cloud",
      dbtPythonPathOverride: path.basename(process.execPath),
      "integrated.env": { linux: { PATH: path.dirname(process.execPath) } },
    });
    const dirname = jest.spyOn(require("path"), "dirname");
    try {
      await client(false);
      expect(dirname).not.toHaveBeenCalledWith(path.basename(process.execPath));
    } finally {
      dirname.mockRestore();
    }
  });

  it("diagnoses a bare failed command on the merged PATH", async () => {
    const bin = fs.mkdtempSync(path.join(os.tmpdir(), "dbt-env-"));
    try {
      const dir = path.join(bin, "dbt");
      fs.mkdirSync(dir);
      useSettings({
        dbtIntegration: "cloud",
        dbtPythonPathOverride: process.execPath,
        "integrated.env": { linux: { PATH: bin } },
      });
      (window.createOutputChannel as jest.Mock).mockReturnValueOnce(terminal());
      const log = new VSCodeDBTTerminal({
        sendTelemetryError: jest.fn(),
      } as any);
      const dbt = new DBTClient(new PythonEnvironment(terminal()), () => ({
        detectDBT: async () => {
          log.error("CommandProcessExecutionError", "Command errored", {
            code: "EACCES",
            path: "dbt",
          });
          return false;
        },
      }));
      await dbt.detectDBT();
      expect(messages()).toEqual([
        expect.stringContaining(`"${dir}" is a directory`),
      ]);
    } finally {
      fs.rmSync(bin, { recursive: true, force: true });
    }
  });

  it.each([
    ["detection", "latest"],
    ["version refresh", "latest"],
    ["detection", "superseded"],
    ["version refresh", "superseded"],
  ])(
    "discards a check superseded during %s when the %s check finishes first",
    async (stage, finishesFirst) => {
      useSettings({ dbtPythonPathOverride: process.execPath });
      const env = new PythonEnvironment(terminal());
      let release!: () => void;
      const pending = new Promise<void>((resolve) => {
        release = resolve;
      });
      if (stage === "version refresh") {
        jest.spyOn(env, "refreshPythonVersion").mockReturnValueOnce(pending);
      }
      const dbt = new DBTClient(env, () => ({
        detectDBT: async () => {
          if (stage === "detection") {
            await pending;
          }
          return true;
        },
      }));
      const installed = jest.fn();
      dbt.onDBTInstallationVerification(installed);
      const first = dbt.detectDBT();
      await new Promise((resolve) => setImmediate(resolve));
      useSettings({ dbtPythonPathOverride: "." });
      if (finishesFirst === "superseded") {
        let finish!: () => void;
        jest.spyOn(env, "refreshPythonVersion").mockReturnValueOnce(
          new Promise<void>((resolve) => {
            finish = resolve;
          }),
        );
        const resumed = jest.fn();
        void first.then(resumed);
        const latest = dbt.detectDBT();
        await new Promise((resolve) => setImmediate(resolve));
        release();
        await new Promise((resolve) => setImmediate(resolve));
        expect(resumed).not.toHaveBeenCalled();
        finish();
        await latest;
      } else {
        await dbt.detectDBT();
        release();
      }
      await first;
      expect(dbt.dbtInstalled).toBe(false);
      expect(dbt.pythonInstalled).toBe(false);
      expect(installed.mock.calls).toEqual([
        [{ inProgress: true }],
        [{ inProgress: true }],
        [{ inProgress: false, installed: false }],
      ]);
      expect(commands.executeCommand).not.toHaveBeenCalledWith(
        "setContext",
        "dbtPowerUser.dbtInstalled",
        true,
      );
      expect(messages()).toEqual([expect.stringContaining("is a directory")]);
    },
  );

  it("points to a working Fusion binary when a candidate is a directory", async () => {
    useSettings({ dbtIntegration: "fusion" });
    (window.createOutputChannel as jest.Mock).mockReturnValueOnce(terminal());
    const log = new VSCodeDBTTerminal({ sendTelemetryError: jest.fn() } as any);
    const env = new PythonEnvironment(terminal());
    const dbt = new DBTClient(env, () => ({
      detectDBT: async () => {
        log.error("CommandProcessExecutionError", "Command errored", {
          code: "EACCES",
          path: os.tmpdir(),
        });
        return false;
      },
    }));
    await dbt.detectDBT();
    expect(messages()).toEqual([
      expect.stringContaining(`"${os.tmpdir()}" is a directory`),
    ]);
    expect(messages()[0]).toContain("dbt Fusion");
    expect(messages()[0]).not.toContain("Python");
  });

  it("explains a dot override as a directory", async () => {
    useSettings({ dbtPythonPathOverride: "." });
    await client(false);
    expect(messages()).toEqual([expect.stringContaining('"." is a directory')]);
  });

  it("reports a missing dbt Fusion, not a missing interpreter, in fusion mode", async () => {
    useSettings({ dbtIntegration: "fusion" });
    await client(false);
    await new Promise((resolve) => setImmediate(resolve));
    expect(messages()).toEqual([
      expect.stringContaining("dbt Fusion was not found"),
    ]);
    expect(window.showErrorMessage).toHaveBeenCalledWith(
      expect.any(String),
      "Install dbt Fusion",
      "Troubleshoot",
    );
  });

  it("shows nothing in fusion mode when dbt Fusion is installed", async () => {
    useSettings({ dbtIntegration: "fusion" });
    const dbtClient = await client(true);
    expect(detections).toBe(1);
    expect(dbtClient.dbtInstalled).toBe(true);
    expect(window.showErrorMessage).not.toHaveBeenCalled();
  });

  // The dbt Cloud CLI runs from the interpreter's environment, as on master.
  it("offers to install the Python extension in cloud mode too", async () => {
    useSettings({ dbtIntegration: "cloud" });
    (window.showErrorMessage as jest.Mock).mockReturnValueOnce(
      Promise.resolve("Install Python extension"),
    );
    await client(false);
    await new Promise((resolve) => setImmediate(resolve));
    expect(messages()).toEqual([
      expect.stringMatching(
        /^The dbt Cloud CLI runs through the Python extension, which is not installed\./,
      ),
    ]);
    expect(commands.executeCommand).toHaveBeenCalledWith(
      "workbench.extensions.installExtension",
      "ms-python.python",
    );
  });

  // The dbt Cloud CLI is found on PATH without an interpreter, but every
  // command then needs one: until the extension is there dbt is not
  // installed, without running the detection.
  it("reports dbt as not installed in cloud mode without the Python extension, and prompts once", async () => {
    useSettings({ dbtIntegration: "cloud" });
    const detectDBT = jest.fn(() => Promise.resolve(true));
    const installed = jest.fn();
    const dbtClient = new DBTClient(new PythonEnvironment(terminal()), () => ({
      detectDBT,
    }));
    dbtClient.onDBTInstallationVerification(installed);
    await dbtClient.detectDBT();
    await new Promise((resolve) => setImmediate(resolve));

    expect(detectDBT).not.toHaveBeenCalled();
    expect(dbtClient.dbtInstalled).toBe(false);
    // The status bar reads this event: "dbt cloud is not installed".
    expect(installed).toHaveBeenLastCalledWith({
      inProgress: false,
      installed: false,
    });
    expect(commands.executeCommand).toHaveBeenCalledWith(
      "setContext",
      "dbtPowerUser.dbtInstalled",
      false,
    );
    expect(messages()).toEqual([
      expect.stringContaining("Python extension, which is not installed"),
    ]);
    expect(window.showErrorMessage).toHaveBeenCalledWith(
      expect.any(String),
      "Install Python extension",
      "Troubleshoot",
    );
    // A command's own check afterwards doesn't prompt again.
    await expect(dbtClient.showErrorIfDbtOrPythonNotInstalled()).resolves.toBe(
      false,
    );
    expect(messages()).toHaveLength(1);
  });

  it.each(["cloud", "core"])(
    "still detects dbt in %s mode when dbt.dbtPythonPathOverride names an interpreter",
    async (dbtIntegration) => {
      useSettings({
        dbtIntegration,
        dbtPythonPathOverride: process.execPath,
      });
      const detectDBT = jest.fn(() => Promise.resolve(true));
      const dbtClient = new DBTClient(
        new PythonEnvironment(terminal()),
        () => ({
          detectDBT,
        }),
      );
      await dbtClient.detectDBT();
      await new Promise((resolve) => setImmediate(resolve));

      expect(detectDBT).toHaveBeenCalled();
      expect(dbtClient.dbtInstalled).toBe(true);
      expect(window.showErrorMessage).not.toHaveBeenCalled();
    },
  );

  it("doesn't detect the dbt Cloud CLI when dbt.dbtPythonPathOverride names a missing interpreter", async () => {
    useSettings({
      dbtIntegration: "cloud",
      dbtPythonPathOverride: "/gone/.venv/bin/python",
    });
    const detectDBT = jest.fn(() => Promise.resolve(true));
    const dbtClient = new DBTClient(new PythonEnvironment(terminal()), () => ({
      detectDBT,
    }));
    await dbtClient.detectDBT();
    await new Promise((resolve) => setImmediate(resolve));

    expect(detectDBT).not.toHaveBeenCalled();
    expect(dbtClient.dbtInstalled).toBe(false);
    expect(messages()).toEqual([
      expect.stringContaining("Python extension, which is not installed"),
    ]);
  });

  it("offers to install the Python extension in core mode", async () => {
    useSettings({ dbtIntegration: "core" });
    (window.showErrorMessage as jest.Mock).mockReturnValueOnce(
      Promise.resolve("Install Python extension"),
    );
    await client(false);
    await new Promise((resolve) => setImmediate(resolve));
    expect(messages()).toEqual([
      expect.stringMatching(
        /^dbt Core runs through the Python extension, which is not installed\./,
      ),
    ]);
    expect(commands.executeCommand).toHaveBeenCalledWith(
      "workbench.extensions.installExtension",
      "ms-python.python",
    );
  });
});

describe("dbtSetupDiagnostics", () => {
  const base = {
    pythonPath: "",
    pythonExtensionAvailable: false,
    pythonInstalled: false,
    env: {},
    cwd: "/projects/jaffle",
  };

  it("reports the dbt Fusion binary and version without Python", async () => {
    const findBinary = jest.fn(() =>
      Promise.resolve({
        path: "/home/user/.local/bin/dbt",
        version: [2, 0, 9],
        location: "installer" as const,
      }),
    );
    const report = await dbtSetupDiagnostics(
      { ...base, dbtIntegrationMode: "fusion", dbtInstalled: true },
      findBinary,
    );
    expect(report).toEqual({
      lines: [
        "dbt Fusion binary=/home/user/.local/bin/dbt",
        "dbt Fusion version=2.0.9",
        "Python is not needed in fusion mode",
        "DBT is installed",
      ],
      proceed: true,
    });
    expect(findBinary).toHaveBeenCalledWith(
      expect.objectContaining({ cwd: "/projects/jaffle", skipScripts: false }),
    );
  });

  it("says dbt Fusion was not found", async () => {
    const report = await dbtSetupDiagnostics(
      { ...base, dbtIntegrationMode: "fusion", dbtInstalled: false },
      () => Promise.resolve(undefined),
    );
    expect(report.proceed).toBe(false);
    expect(report.lines[0]).toMatch(/^dbt Fusion binary=not found/);
    expect(report.lines).not.toContain("Python is not installed");
  });

  it("stops in core mode without the Python extension", async () => {
    const findBinary = jest.fn(() => Promise.resolve(undefined));
    const report = await dbtSetupDiagnostics(
      { ...base, dbtIntegrationMode: "core", dbtInstalled: false },
      findBinary,
    );
    expect(report).toEqual({
      lines: [
        "The Python extension is not installed",
        "Can't proceed further: dbt core mode needs the Python extension",
      ],
      proceed: false,
    });
    expect(findBinary).not.toHaveBeenCalled();
  });

  it("stops in cloud mode without the Python extension, like core", async () => {
    const findBinary = jest.fn(() => Promise.resolve(undefined));
    const report = await dbtSetupDiagnostics(
      { ...base, dbtIntegrationMode: "cloud", dbtInstalled: false },
      findBinary,
    );
    expect(report).toEqual({
      lines: [
        "The Python extension is not installed",
        "Can't proceed further: dbt cloud mode needs the Python extension",
      ],
      proceed: false,
    });
    expect(findBinary).not.toHaveBeenCalled();
  });

  it("keeps today's lines in core mode with Python", async () => {
    const report = await dbtSetupDiagnostics(
      {
        ...base,
        pythonPath: "/venv/bin/python",
        pythonExtensionAvailable: true,
        pythonInstalled: true,
        dbtIntegrationMode: "core",
        dbtInstalled: true,
      },
      () => Promise.resolve(undefined),
    );
    expect(report).toEqual({
      lines: ["Python is installed", "DBT is installed"],
      proceed: true,
    });
  });
});
