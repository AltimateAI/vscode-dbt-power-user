import { afterEach, beforeEach, describe, expect, it } from "@jest/globals";
import { commands as vscodeCommands, window, workspace } from "vscode";
import { dbtCoreVersionsFor } from "../../commands/dbtCoreVersions";
import { WalkthroughCommands } from "../../commands/walkthroughCommands";

const ALL = ["1.8", "1.9", "1.10", "1.11", "1.12"];

describe("dbtCoreVersionsFor", () => {
  it.each([
    ["3.9.6", { versions: ["1.8", "1.9", "1.10"], python: "3.9" }],
    ["3.10.14", { versions: ALL }],
    ["3.13.1", { versions: ALL }],
    ["3.14.2", { versions: ["1.12"], python: "3.14" }],
    [
      "3.15.0",
      { versions: ["1.12"], python: "3.15", supportedPythons: "3.10 to 3.14" },
    ],
    // As the Python extension reports some versions.
    ["3.14.-1", { versions: ["1.12"], python: "3.14" }],
    [
      "3.14.0.[object Object].[object Object]",
      { versions: ["1.12"], python: "3.14" },
    ],
    // Nothing to narrow the list by.
    [undefined, { versions: ALL }],
    ["", { versions: ALL }],
    ["unknown", { versions: ALL }],
    ["3.8.10", { versions: ALL }],
    ["2.7.18", { versions: ALL }],
  ])("for Python %s", (pythonVersion, expected) => {
    expect(dbtCoreVersionsFor(pythonVersion)).toEqual(expected);
  });
});

describe("Install dbt, by the selected Python", () => {
  const window_ = window as unknown as Record<string, jest.Mock>;
  const originals = {
    showQuickPick: window_.showQuickPick,
    showWarningMessage: window_.showWarningMessage,
  };
  const workspace_ = workspace as unknown as { workspaceFolders: unknown };
  const originalFolders = workspace_.workspaceFolders;
  let pipInstalls: string[][];
  let sent: [string, unknown][];

  // `refreshed` is what the Python extension says once it is asked again.
  function walkthrough(
    refreshed: string | undefined,
    { pythonPathFromOverride = false } = {},
  ) {
    const pythonEnvironment = {
      pythonPath: "/usr/bin/python3",
      pythonPathFromOverride,
      pythonVersion: "3.12.1" as string | undefined,
      refreshPythonVersion: () => {
        pythonEnvironment.pythonVersion = refreshed;
        return Promise.resolve();
      },
      getEnvironmentVariables: () => ({}),
    };
    return new (WalkthroughCommands as any)(
      { detectDBT: () => Promise.resolve(), initialize: jest.fn() },
      {
        sendTelemetryEvent: (name: string, properties: unknown) =>
          sent.push([name, properties]),
        sendTelemetryError: jest.fn(),
      },
      {
        createCommandProcessExecution: ({ args }: { args: string[] }) => ({
          completeWithTerminalOutput: () => {
            pipInstalls.push(args);
            return Promise.resolve({
              stdout: "Successfully installed dbt-core",
              stderr: "",
            });
          },
        }),
      },
      pythonEnvironment,
      { debug: jest.fn(), error: jest.fn() },
    ) as WalkthroughCommands;
  }
  const offered = () =>
    window_.showQuickPick.mock.calls[0][0].map(
      ({ label }: { label: string }) => label,
    );

  beforeEach(() => {
    pipInstalls = [];
    sent = [];
    workspace_.workspaceFolders = [
      { uri: { fsPath: "/work" }, name: "work", index: 0 },
    ];
    // The last version offered, then the first adapter.
    window_.showQuickPick = jest.fn((items: unknown[]) =>
      Promise.resolve(
        window_.showQuickPick.mock.calls.length === 1
          ? items[items.length - 1]
          : items[0],
      ),
    );
    window_.showWarningMessage = jest.fn(() => Promise.resolve(undefined));
  });
  afterEach(() => {
    Object.assign(window_, originals);
    workspace_.workspaceFolders = originalFolders;
    jest.clearAllMocks();
  });

  it("offers only dbt 1.12 on Python 3.14, and says which Python it's for", async () => {
    await walkthrough("3.14.2").installDbt("core");

    expect(offered()).toEqual(["1.12"]);
    expect(window_.showQuickPick.mock.calls[0][1].placeHolder).toBe(
      "Versions that run on Python 3.14, the selected interpreter",
    );
    expect(pipInstalls[0]).toContain("dbt-core~=1.12.0");
    expect(window_.showWarningMessage).not.toHaveBeenCalled();
  });

  it("offers every version, with no note, on a Python they all run on", async () => {
    await walkthrough("3.12.1").installDbt("core");

    expect(offered()).toEqual(ALL);
    expect(window_.showQuickPick.mock.calls[0][1].placeHolder).toBeUndefined();
  });

  it.each([
    ["Select Python interpreter", false, ["python.setInterpreter"]],
    [
      "Open setting",
      true,
      ["workbench.action.openSettings", "dbt.dbtPythonPathOverride"],
    ],
  ])(
    "offers another interpreter on Python 3.15: %s",
    async (button, pythonPathFromOverride, command) => {
      window_.showWarningMessage.mockImplementation(() =>
        Promise.resolve(button),
      );
      await walkthrough("3.15.0", { pythonPathFromOverride }).installDbt(
        "core",
      );

      expect(window_.showWarningMessage).toHaveBeenCalledWith(
        "dbt Core doesn't support Python 3.15 yet. Select an interpreter with Python 3.10 to 3.14, then install dbt.",
        button,
        "Install anyway",
      );
      expect(vscodeCommands.executeCommand).toHaveBeenCalledWith(...command);
      expect(window_.showQuickPick).not.toHaveBeenCalled();
      expect(pipInstalls).toEqual([]);
      expect(sent).toEqual([
        ["installDbtCoreUnsupportedPython", { pythonVersion: "3.15" }],
      ]);
    },
  );

  it("installs nothing on Python 3.15 when the warning is closed", async () => {
    await walkthrough("3.15.0").installDbt("core");

    expect(window_.showQuickPick).not.toHaveBeenCalled();
    expect(pipInstalls).toEqual([]);
  });

  it("installs the newest dbt on Python 3.15 on Install anyway", async () => {
    window_.showWarningMessage.mockImplementation(() =>
      Promise.resolve("Install anyway"),
    );
    await walkthrough("3.15.0").installDbt("core");

    expect(offered()).toEqual(["1.12"]);
    expect(window_.showQuickPick.mock.calls[0][1].placeHolder).toBeUndefined();
    expect(pipInstalls[0]).toContain("dbt-core~=1.12.0");
  });
});
