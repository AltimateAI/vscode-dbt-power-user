import { afterEach, describe, expect, it, jest } from "@jest/globals";
import { extensions, workspace } from "vscode";
import { PythonEnvironment } from "../../dbt_client/pythonEnvironment";

/**
 * Several callers wait for the Python environment at startup: the dbt
 * installation check, and the Get Started wizard when it opens on first run.
 * They must share one activation of the Python extension, and a caller that
 * arrives while it is running must wait for it rather than start another.
 */
describe("PythonEnvironment.initialize", () => {
  afterEach(() => {
    jest.clearAllMocks();
  });

  const details = {
    getPythonPath: () => "/venv/bin/python",
    getEnvVars: () => ({ vars: {}, sources: {} }),
    onDidChangeExecutionDetails: jest.fn(),
  };

  function environmentWithSlowActivation() {
    const env = new PythonEnvironment({
      debug: jest.fn(),
      warn: jest.fn(),
    } as any);
    const activate = jest.fn(
      () =>
        new Promise<typeof details>((resolve) =>
          setTimeout(() => resolve(details), 20),
        ),
    );
    (env as any).activatePythonExtension = activate;
    return { env, activate };
  }

  it("activates the Python extension once for concurrent callers", async () => {
    const { env, activate } = environmentWithSlowActivation();
    await Promise.all([env.initialize(), env.initialize(), env.initialize()]);
    expect(activate).toHaveBeenCalledTimes(1);
    expect(env.pythonPath).toBe("/venv/bin/python");
  });

  it("is a no-op once the environment is ready", async () => {
    const { env, activate } = environmentWithSlowActivation();
    await env.initialize();
    await env.initialize();
    expect(activate).toHaveBeenCalledTimes(1);
  });

  it("lets a later caller retry after a failed activation", async () => {
    const env = new PythonEnvironment({
      debug: jest.fn(),
      warn: jest.fn(),
    } as any);
    const activate = jest
      .fn<() => Promise<typeof details>>()
      .mockRejectedValueOnce(new Error("Python extension failed to activate"))
      .mockResolvedValueOnce(details);
    (env as any).activatePythonExtension = activate;
    await expect(env.initialize()).rejects.toThrow("failed to activate");
    await env.initialize();
    expect(activate).toHaveBeenCalledTimes(2);
    expect(env.pythonPath).toBe("/venv/bin/python");
  });
});

/**
 * The Python version is read once for the interpreter in use then. It is only
 * that interpreter's: `dbt.dbtPythonPathOverride` can name another one.
 */
describe("PythonEnvironment.pythonVersionOf", () => {
  afterEach(() => {
    (extensions.getExtension as jest.Mock).mockReset();
    (workspace.getConfiguration as jest.Mock).mockReset();
    (workspace.getConfiguration as jest.Mock).mockReturnValue({
      get: jest.fn(),
      has: jest.fn(),
      update: jest.fn(),
    });
  });

  it("answers only for the interpreter the version was read for", async () => {
    let override = process.execPath;
    const versions: Record<string, string[]> = {
      "/venv/bin/python": ["3", "11", "9"],
      [override]: ["3", "13", "1"],
    };
    (workspace.getConfiguration as jest.Mock).mockImplementation(() => ({
      get: (key: string, fallback?: unknown) =>
        key === "dbtPythonPathOverride" ? override : fallback,
    }));
    (extensions.getExtension as jest.Mock).mockReturnValue({
      isActive: true,
      exports: {
        ready: Promise.resolve(),
        environment: {
          getEnvironmentPaths: () => Promise.resolve([]),
          getEnvironmentDetails: (interpreter: string) =>
            Promise.resolve({ version: versions[interpreter] }),
        },
        settings: {
          getExecutionDetails: () => ({ execCommand: ["/venv/bin/python"] }),
          onDidChangeExecutionDetails: jest.fn(() => ({ dispose: jest.fn() })),
        },
      },
    });
    const env = new PythonEnvironment({
      debug: jest.fn(),
      warn: jest.fn(),
      info: jest.fn(),
    } as any);

    await env.initialize();
    expect(env.pythonPath).toBe(override);
    expect(env.pythonVersionOf("/venv/bin/python")).toBe("3.11.9");
    expect(env.pythonVersionOf(override)).toBeUndefined();

    await env.refreshPythonVersion();
    expect(env.pythonVersionOf(override)).toBe("3.13.1");
    expect(env.pythonVersionOf("/venv/bin/python")).toBeUndefined();

    override = "";
    const stale = env.refreshPythonVersion();
    override = process.execPath;
    await stale;
    expect(env.pythonVersionOf(override)).toBe("3.13.1");
  });
});
