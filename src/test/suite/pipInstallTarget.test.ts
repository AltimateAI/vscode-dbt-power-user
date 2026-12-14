import { afterEach, beforeEach, describe, expect, it } from "@jest/globals";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { dirname, join } from "path";
import { window, workspace } from "vscode";
import { PIP_PROBE, pipInstallTarget } from "../../commands/pipInstallTarget";
import { WalkthroughCommands } from "../../commands/walkthroughCommands";

describe("pipInstallTarget", () => {
  it.each([
    // [virtual environment, pip, EXTERNALLY-MANAGED marker]
    ["pip-probe 0 1 0\n", "ready"],
    ["pip-probe 1 1 0\r\n", "ready"],
    // A venv made from a Homebrew or uv Python: pip ignores the marker there.
    ["pip-probe 1 1 1\n", "ready"],
    ["pip-probe 0 1 1\n", "externallyManaged"],
    ["pip-probe 1 0 0\n", "venvWithoutPip"],
    ["pip-probe 1 0 1\n", "venvWithoutPip"],
    ["pip-probe 0 0 0\n", "noPip"],
    ["pip-probe 0 0 1\n", "noPip"],
    // Something in the environment prints at startup.
    ["activating...\npip-probe 0 1 1\n", "externallyManaged"],
    ["", "unknown"],
    ["Python was not found; run without arguments to install", "unknown"],
  ])("reads %j as %s", (output, expected) => {
    expect(pipInstallTarget(output)).toBe(expected);
  });
});

describe("Install dbt, by what pip can do in the selected Python", () => {
  const SELECTED = "/opt/python/bin/python3";
  const CREATE = "Create virtual environment";
  const window_ = window as unknown as Record<string, jest.Mock>;
  const workspace_ = workspace as unknown as Record<string, unknown>;
  const originals = {
    showQuickPick: window_.showQuickPick,
    showErrorMessage: window_.showErrorMessage,
    showInformationMessage: window_.showInformationMessage,
  };
  const originalWorkspace = {
    getConfiguration: workspace_.getConfiguration,
    workspaceFolders: workspace_.workspaceFolders,
  };
  let workspaceDir: string;
  let venvDir: string;
  let venvPython: string;
  // What each interpreter's probe prints; ensurepip turns its pip on.
  let probes: Record<string, string>;
  let ran: string[];
  let makeVenv: () => { stdout?: string; stderr?: string; exitCode: number };
  let ensurePip: () => { stderr?: string; exitCode: number };
  let telemetry: {
    sendTelemetryEvent: jest.Mock;
    sendTelemetryError: jest.Mock;
  };

  const putVenv = (probe: string) => {
    mkdirSync(dirname(venvPython), { recursive: true });
    writeFileSync(venvPython, "");
    probes[venvPython] = probe;
  };
  const name = (python: string) => (python === SELECTED ? "selected" : ".venv");

  function walkthrough() {
    const run = (command: string, args: string[]) => {
      if (args[0] === "-c") {
        expect(args[1]).toBe(PIP_PROBE);
        return { stdout: probes[command] ?? "", exitCode: 0 };
      }
      ran.push(`${name(command)}: ${args[1]}`);
      switch (args[1]) {
        case "venv":
          return makeVenv();
        case "ensurepip":
          return ensurePip();
        default:
          return { stdout: "Successfully installed dbt-core", exitCode: 0 };
      }
    };
    const execution = ({
      command,
      args,
    }: {
      command: string;
      args: string[];
    }) => {
      const complete = () =>
        Promise.resolve({ stdout: "", stderr: "", ...run(command, args) });
      return { complete, completeWithTerminalOutput: complete };
    };
    return new (WalkthroughCommands as any)(
      { detectDBT: () => Promise.resolve(), initialize: jest.fn() },
      telemetry,
      { createCommandProcessExecution: execution },
      {
        pythonPath: SELECTED,
        pythonVersion: "3.12.0",
        refreshPythonVersion: () => Promise.resolve(),
        getEnvironmentVariables: () => ({}),
      },
      { debug: jest.fn(), error: jest.fn() },
    ) as WalkthroughCommands;
  }

  beforeEach(() => {
    workspaceDir = mkdtempSync(join(tmpdir(), "dbt-pip-target-"));
    venvDir = join(workspaceDir, ".venv");
    venvPython =
      process.platform === "win32"
        ? join(venvDir, "Scripts", "python.exe")
        : join(venvDir, "bin", "python");
    probes = {};
    ran = [];
    makeVenv = () => {
      putVenv("pip-probe 1 1 0\n");
      return { exitCode: 0 };
    };
    ensurePip = () => ({ exitCode: 0 });
    telemetry = {
      sendTelemetryEvent: jest.fn(),
      sendTelemetryError: jest.fn(),
    };
    const picks = [{ label: "1.11" }, { label: "duckdb" }];
    window_.showQuickPick = jest.fn(() => Promise.resolve(picks.shift()));
    window_.showErrorMessage = jest.fn(() => Promise.resolve(CREATE));
    window_.showInformationMessage = jest.fn(() => Promise.resolve());
    workspace_.workspaceFolders = [
      { uri: { fsPath: workspaceDir }, name: "proj", index: 0 },
    ];
    workspace_.getConfiguration = jest.fn(() => ({
      get: jest.fn((_key: string, fallback: unknown) => fallback),
      update: jest.fn(() => Promise.resolve()),
    }));
  });
  afterEach(() => {
    rmSync(workspaceDir, { recursive: true, force: true });
    Object.assign(window_, originals);
    Object.assign(workspace_, originalWorkspace);
    jest.clearAllMocks();
  });

  it("installs straight away when pip can", async () => {
    probes[SELECTED] = "pip-probe 0 1 0\n";
    await walkthrough().installDbt("core");

    expect(ran).toEqual(["selected: pip"]);
    expect(window_.showErrorMessage).not.toHaveBeenCalled();
    expect(telemetry.sendTelemetryEvent).toHaveBeenCalledWith(
      "installDbtCore",
      expect.objectContaining({ installTarget: "ready" }),
    );
  });

  it.each([
    [
      "externallyManaged",
      "pip-probe 0 1 1\n",
      "it is externally managed (PEP 668)",
      [CREATE, "Install anyway"],
    ],
    ["noPip", "pip-probe 0 0 0\n", "it has no pip", [CREATE]],
  ])(
    "offers a venv without running pip first: %s",
    async (installTarget, probe, why, buttons) => {
      probes[SELECTED] = probe;
      await walkthrough().installDbt("core");

      expect(window_.showErrorMessage).toHaveBeenCalledTimes(1);
      expect(window_.showErrorMessage).toHaveBeenCalledWith(
        `dbt can't be installed into the selected Python interpreter (${SELECTED}): ${why}. Create a virtual environment in this workspace and install dbt there instead?`,
        ...buttons,
      );
      expect(ran).toEqual(["selected: venv", ".venv: pip"]);
      expect(telemetry.sendTelemetryEvent).toHaveBeenCalledWith(
        "installDbtCore",
        expect.objectContaining({ installTarget }),
      );
      expect(telemetry.sendTelemetryError).not.toHaveBeenCalled();
    },
  );

  it("adds pip to a selected virtual environment that has none", async () => {
    probes[SELECTED] = "pip-probe 1 0 0\n";
    await walkthrough().installDbt("core");

    expect(ran).toEqual(["selected: ensurepip", "selected: pip"]);
    expect(window_.showErrorMessage).not.toHaveBeenCalled();
  });

  it("says why when pip can't be added", async () => {
    probes[SELECTED] = "pip-probe 1 0 0\n";
    ensurePip = () => ({ stderr: "No module named ensurepip", exitCode: 1 });
    await walkthrough().installDbt("core");

    expect(ran).toEqual(["selected: ensurepip"]);
    expect(window_.showErrorMessage.mock.calls[0][0]).toContain(
      "No module named ensurepip",
    );
  });

  it("adds pip to the workspace's .venv when that has none", async () => {
    probes[SELECTED] = "pip-probe 0 1 1\n";
    putVenv("pip-probe 1 0 0\n");
    await walkthrough().installDbt("core");

    expect(ran).toEqual([".venv: ensurepip", ".venv: pip"]);
    expect(telemetry.sendTelemetryError).not.toHaveBeenCalled();
  });

  it("removes the half-made .venv of a failed creation and shows the advice", async () => {
    probes[SELECTED] = "pip-probe 0 0 1\n";
    makeVenv = () => {
      putVenv("pip-probe 1 0 0\n");
      return {
        stdout: "install the python3-venv package",
        stderr: "a warning",
        exitCode: 1,
      };
    };
    await walkthrough().installDbt("core");

    expect(ran).toEqual(["selected: venv"]);
    expect(existsSync(venvDir)).toBe(false);
    expect(window_.showErrorMessage).toHaveBeenLastCalledWith(
      "Could not install dbt into a virtual environment: install the python3-venv package\na warning",
    );
  });

  it("shows why the creation failed when the half-made .venv can't be removed", async () => {
    probes[SELECTED] = "pip-probe 0 1 1\n";
    const remove = jest
      .spyOn(jest.requireActual<typeof import("fs")>("fs"), "rmSync")
      .mockImplementation(() => {
        throw new Error("EBUSY: resource busy or locked");
      });
    makeVenv = () => {
      putVenv("pip-probe 1 0 0\n");
      return { stdout: "no space left", exitCode: 1 };
    };
    try {
      await walkthrough().installDbt("core");
      expect(remove).toHaveBeenCalledTimes(1);
    } finally {
      remove.mockRestore();
    }

    expect(window_.showErrorMessage).toHaveBeenLastCalledWith(
      "Could not install dbt into a virtual environment: no space left",
    );
  });

  it("leaves a .venv folder that was there before alone", async () => {
    probes[SELECTED] = "pip-probe 0 1 1\n";
    mkdirSync(venvDir);
    writeFileSync(join(venvDir, "keep.txt"), "");
    makeVenv = () => ({ stdout: "no space left", exitCode: 1 });
    await walkthrough().installDbt("core");

    expect(existsSync(join(venvDir, "keep.txt"))).toBe(true);
  });
});
