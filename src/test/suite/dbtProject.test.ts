import {
  Catalog,
  DBTCommandExecutionInfrastructure,
  DBTCommandFactory,
  DBTDiagnosticData,
  DBTProjectIntegrationAdapterEvents,
  DBTTerminal,
  NoCredentialsError,
  ParsedManifest,
  RunResultsEventData,
} from "@altimateai/dbt-integration";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  jest,
} from "@jest/globals";
import childProcess from "child_process";
import { EventEmitter } from "events";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as vscode from "vscode";
import { AltimateRequest } from "../../altimate";
import { DBTProject, RECHECK_WINDOW_MS } from "../../dbt_client/dbtProject";
import { DBTProjectLog } from "../../dbt_client/dbtProjectLog";
import { ManifestCacheChangedEvent } from "../../dbt_client/event/manifestCacheChangedEvent";
import { setEffectiveDbtIntegrationMode } from "../../dbt_client/integrationMode";
import { PythonEnvironment } from "../../dbt_client/pythonEnvironment";
import { VSCodeDBTTerminal } from "../../dbt_client/vscodeTerminal";
import { AltimateAuthService } from "../../services/altimateAuthService";
import { RunHistoryService } from "../../services/runHistoryService";
import { SharedStateService } from "../../services/sharedStateService";
import { TelemetryService } from "../../telemetry";
import { ValidationProvider } from "../../validation_provider";

// Mock the @altimateai/dbt-integration module
jest.mock("@altimateai/dbt-integration", () => {
  // Get the actual module to inherit constants
  const actualModule = jest.requireActual("@altimateai/dbt-integration") as any;

  return {
    // First, include all the constants that should be inherited
    DBT_PROJECT_FILE: actualModule.DBT_PROJECT_FILE || "dbt_project.yml",
    MANIFEST_FILE: actualModule.MANIFEST_FILE || "manifest.json",
    RUN_RESULTS_FILE: actualModule.RUN_RESULTS_FILE || "run_results.json",
    CATALOG_FILE: actualModule.CATALOG_FILE || "catalog.json",
    RESOURCE_TYPE_MODEL: actualModule.RESOURCE_TYPE_MODEL || "model",
    RESOURCE_TYPE_MACRO: actualModule.RESOURCE_TYPE_MACRO || "macro",
    RESOURCE_TYPE_ANALYSIS: actualModule.RESOURCE_TYPE_ANALYSIS || "analysis",
    RESOURCE_TYPE_SOURCE: actualModule.RESOURCE_TYPE_SOURCE || "source",
    RESOURCE_TYPE_EXPOSURE: actualModule.RESOURCE_TYPE_EXPOSURE || "exposure",
    RESOURCE_TYPE_SEED: actualModule.RESOURCE_TYPE_SEED || "seed",
    RESOURCE_TYPE_SNAPSHOT: actualModule.RESOURCE_TYPE_SNAPSHOT || "snapshot",
    RESOURCE_TYPE_TEST: actualModule.RESOURCE_TYPE_TEST || "test",
    RESOURCE_TYPE_METRIC: actualModule.RESOURCE_TYPE_METRIC || "semantic_model",

    // Include any other constants from the actual module
    DEFAULT_CONFIGURATION_VALUES:
      actualModule.DEFAULT_CONFIGURATION_VALUES || {},

    // Mock functions
    validateSQLUsingSqlGlot: jest.fn(),
    validateSQL: jest.fn(),

    // Keep the actual event constants but ensure they're defined
    DBTProjectIntegrationAdapterEvents:
      actualModule.DBTProjectIntegrationAdapterEvents || {
        SOURCE_FILE_CHANGED: "sourceFileChanged",
        MANIFEST_PARSED: "manifestParsed",
        RUN_RESULTS_PARSED: "runResultsParsed",
        DIAGNOSTICS_CHANGED: "diagnosticsChanged",
        PROJECT_CONFIG_CHANGED: "projectConfigChanged",
        REBUILD_MANIFEST_STATUS_CHANGE: "rebuildManifestStatusChange",
      },

    // PythonException is exported by dbt-integration (vendored bridge)
    PythonException: class PythonException extends Error {
      exception: any;
      constructor(message: string) {
        super(message);
        this.exception = { message };
      }
    },

    // Mock the error class but keep it extending Error
    NoCredentialsError: class NoCredentialsError extends Error {
      constructor(message?: string) {
        super(message);
        this.name = "NoCredentialsError";
      }
    },
  };
});

// Mock vscode module
jest.mock("vscode", () => {
  const mock = jest.requireActual("../mock/vscode");
  return mock;
});

// Mock getProjectRelativePath to avoid workspace issues
jest.mock("../../utils", () => {
  return {
    getProjectRelativePath: jest.fn(() => "test-project"),
    // The real helper: the docs tests assert its support-link suffix.
    extendErrorWithSupportLinks:
      jest.requireActual<typeof import("../../utils")>("../../utils")
        .extendErrorWithSupportLinks,
    getColumnNameByCase: jest.fn((name: string) => name),
  };
});

describe("DBTProject Test Suite", () => {
  let mockTerminal: jest.Mocked<DBTTerminal>;
  let mockTelemetry: jest.Mocked<TelemetryService>;
  let mockAltimate: jest.Mocked<AltimateRequest>;
  let mockValidationProvider: jest.Mocked<ValidationProvider>;
  let mockPythonEnvironment: jest.Mocked<PythonEnvironment>;
  let mockSharedStateService: jest.Mocked<SharedStateService>;
  let mockAltimateAuthService: jest.Mocked<AltimateAuthService>;
  let mockRunHistoryService: jest.Mocked<RunHistoryService>;
  let mockExecutionInfrastructure: jest.Mocked<DBTCommandExecutionInfrastructure>;
  let mockCommandFactory: jest.Mocked<DBTCommandFactory>;
  let mockProjectIntegration: any;
  let mockDbtProjectLog: jest.Mocked<DBTProjectLog>;
  let mockManifestChangedEmitter: jest.Mocked<
    vscode.EventEmitter<ManifestCacheChangedEvent>
  >;
  let dbtProject: DBTProject;
  let dbtProjectLogFactory: jest.Mock;

  beforeEach(() => {
    // Setup workspace configuration mock
    (vscode.workspace as any).workspaceFolders = [
      {
        uri: vscode.Uri.file("/test/workspace"),
        name: "Test Workspace",
        index: 0,
      },
    ];
    (vscode.workspace.getConfiguration as jest.Mock).mockReturnValue({
      get: jest.fn((key: string) => {
        if (key === "dbtIntegration") {
          return "core";
        }
        if (key === "queryLimit") {
          return 500;
        }
        if (key === "deferConfigPerProject") {
          return {};
        }
        return undefined;
      }),
      has: jest.fn(),
      update: jest.fn(),
    });
    // Mock DBTTerminal
    mockTerminal = {
      show: jest.fn(),
      log: jest.fn(),
      trace: jest.fn(),
      debug: jest.fn(),
      info: jest.fn(),
      error: jest.fn(),
      dispose: jest.fn(),
      logNewLine: jest.fn(),
      logLine: jest.fn(),
      logHorizontalRule: jest.fn(),
      logBlock: jest.fn(),
      warn: jest.fn(),
    } as unknown as jest.Mocked<DBTTerminal>;

    // Mock TelemetryService
    mockTelemetry = {
      sendTelemetryEvent: jest.fn(),
      sendTelemetryError: jest.fn(),
      setTelemetryCustomAttribute: jest.fn(),
      getTelemetryCustomAttribute: jest.fn(),
      deleteTelemetryCustomAttribute: jest.fn(),
      startTelemetryEvent: jest.fn(),
      endTelemetryEvent: jest.fn(),
      dispose: jest.fn(),
    } as unknown as jest.Mocked<TelemetryService>;

    // Mock AltimateRequest
    mockAltimate = {
      handlePreviewFeatures: jest.fn().mockReturnValue(true),
      enabled: jest.fn().mockReturnValue(true),
      isAuthenticated: jest.fn().mockReturnValue(true),
      validateCredentials: jest.fn(),
      getAIKey: jest.fn().mockReturnValue("test-ai-key"),
      getInstanceName: jest.fn().mockReturnValue("test-instance"),
      getAltimateUrl: jest.fn().mockReturnValue("https://test.altimate.ai"),
      dispose: jest.fn(),
    } as unknown as jest.Mocked<AltimateRequest>;

    // Mock ValidationProvider
    mockValidationProvider = {
      validateCredentialsSilently: jest.fn(),
    } as unknown as jest.Mocked<ValidationProvider>;

    // Mock PythonEnvironment
    mockPythonEnvironment = {
      pythonExtensionAvailable: true,
      pythonPath: "/usr/bin/python3",
      // Every folder selects the window's interpreter unless a test says otherwise.
      getPythonPath: jest.fn(function (this: { pythonPath: string }) {
        return this.pythonPath;
      }),
      initialize: jest.fn(() => Promise.resolve()),
      showInterpreterNotFound: jest.fn(() => Promise.resolve()),
      onPythonEnvironmentChanged: jest.fn().mockReturnValue({
        dispose: jest.fn(),
      }),
    } as unknown as jest.Mocked<PythonEnvironment>;

    // Mock SharedStateService
    mockSharedStateService = {} as unknown as jest.Mocked<SharedStateService>;

    // Mock AltimateAuthService
    mockAltimateAuthService = {} as unknown as jest.Mocked<AltimateAuthService>;

    // Mock RunHistoryService
    mockRunHistoryService = {
      addEntry: jest.fn(),
    } as unknown as jest.Mocked<RunHistoryService>;

    // Mock DBTCommandExecutionInfrastructure
    mockExecutionInfrastructure = {
      createPythonBridge: jest.fn().mockImplementation(() => ({
        ex: jest.fn(),
        lock: jest.fn(),
        pid: 1234,
        end: jest.fn(),
        disconnect: jest.fn(),
        kill: jest.fn(),
        ex_json: jest.fn(),
        exNB: jest.fn(),
        exAsync: jest.fn(),
        runJupyterKernel: jest.fn(),
        stdin: null,
        stdout: null,
        stderr: null,
        connected: true,
      })),
      closePythonBridge: jest.fn(),
    } as unknown as jest.Mocked<DBTCommandExecutionInfrastructure>;

    // Mock DBTCommandFactory
    mockCommandFactory = {
      createDocsGenerateCommand: jest.fn().mockReturnValue({
        focus: false,
        logToTerminal: false,
        showProgress: false,
      }),
    } as unknown as jest.Mocked<DBTCommandFactory>;

    // Mock DBTProjectIntegrationAdapter with EventEmitter functionality
    const integrationEventEmitter = new EventEmitter();
    mockProjectIntegration = {
      on: jest.fn().mockImplementation((event: any, listener: any) => {
        integrationEventEmitter.on(event, listener);
      }),
      emit: jest.fn().mockImplementation((event: any, ...args: any) => {
        integrationEventEmitter.emit(event, ...args);
      }),
      getCurrentProjectIntegration: jest.fn(() => mockProjectIntegration),
      cleanupConnections: jest.fn(),
      getProjectName: jest.fn().mockReturnValue("test-project"),
      getSelectedTarget: jest.fn().mockReturnValue("dev"),
      getTargetNames: jest.fn().mockReturnValue(["dev", "prod"]),
      getColumnsOfModel: jest.fn(() => Promise.resolve([])),
      getColumnsOfSource: jest.fn(() => Promise.resolve([])),
      getCatalog: jest.fn(() => Promise.resolve({})),
      unsafeCompileNode: jest.fn(),
      unsafeCompileQuery: jest.fn(),
      runQuery: jest.fn(),
      getColumnValues: jest.fn(),
      unsafeGenerateDocsImmediately: jest.fn(),
      setSelectedTarget: jest.fn(),
      getTargetPath: jest.fn().mockReturnValue("/project/target"),
      getPackageInstallPath: jest.fn().mockReturnValue("/project/dbt_packages"),
      getModelPaths: jest.fn().mockReturnValue(["/project/models"]),
      getSeedPaths: jest.fn().mockReturnValue(["/project/seeds"]),
      getMacroPaths: jest.fn().mockReturnValue(["/project/macros"]),
      getPythonBridgeStatus: jest.fn().mockReturnValue("ready"),
      getDiagnostics: jest.fn().mockReturnValue({
        pythonBridgeDiagnostics: [],
        rebuildManifestDiagnostics: [],
        projectConfigDiagnostics: [],
      }),
      initialize: jest.fn(),
      parseManifest: jest.fn(),
      rebuildManifest: jest.fn(),
      reparseProject: jest.fn(),
      createDbtCommand: jest.fn(),
      runDbtCommand: jest.fn(),
      dispose: jest.fn(),
    };

    // Mock DBTProjectLog
    mockDbtProjectLog = {
      dispose: jest.fn(),
    } as unknown as jest.Mocked<DBTProjectLog>;

    // Create factory that returns the same mock instance
    dbtProjectLogFactory = jest.fn().mockReturnValue(mockDbtProjectLog);

    // Mock EventEmitter for manifest changes
    mockManifestChangedEmitter = {
      event: jest.fn().mockReturnValue({ dispose: jest.fn() }),
      fire: jest.fn(),
      dispose: jest.fn(),
    } as unknown as jest.Mocked<vscode.EventEmitter<ManifestCacheChangedEvent>>;
  });

  afterEach(() => {
    jest.clearAllMocks();
    if (dbtProject) {
      dbtProject.dispose();
    }
  });

  describe("Constructor and Initialization", () => {
    it("should have access to constants from @altimateai/dbt-integration", () => {
      // Import the mocked module to verify constants are available
      const {
        DBT_PROJECT_FILE,
        MANIFEST_FILE,
        RESOURCE_TYPE_MODEL,
        DBTProjectIntegrationAdapterEvents,
      } = require("@altimateai/dbt-integration");

      // Verify constants are defined
      expect(DBT_PROJECT_FILE).toBe("dbt_project.yml");
      expect(MANIFEST_FILE).toBe("manifest.json");
      expect(RESOURCE_TYPE_MODEL).toBe("model");
      expect(DBTProjectIntegrationAdapterEvents.SOURCE_FILE_CHANGED).toBe(
        "sourceFileChanged",
      );
    });

    it("should create DBTProject instance with correct configuration", () => {
      const projectUri = vscode.Uri.file("/test/project");
      const projectConfig = {};

      dbtProject = new DBTProject(
        mockPythonEnvironment,
        dbtProjectLogFactory as any,
        mockCommandFactory,
        mockTerminal,
        mockSharedStateService,
        mockTelemetry,
        mockExecutionInfrastructure,
        jest.fn().mockReturnValue(mockProjectIntegration) as any,
        mockAltimate,
        mockValidationProvider,
        mockAltimateAuthService,
        mockRunHistoryService,
        projectUri,
        projectConfig,
        mockManifestChangedEmitter,
      );

      expect(dbtProject.projectRoot).toBe(projectUri);
      expect(
        mockValidationProvider.validateCredentialsSilently,
      ).toHaveBeenCalled();
      expect(mockTerminal.debug).toHaveBeenCalledWith(
        "DbtProject",
        expect.stringContaining("Created core dbt project"),
      );
    });

    it("should handle validation errors gracefully", () => {
      mockValidationProvider.validateCredentialsSilently.mockImplementation(
        () => {
          throw new NoCredentialsError();
        },
      );

      const projectUri = vscode.Uri.file("/test/project");
      const projectConfig = {};

      dbtProject = new DBTProject(
        mockPythonEnvironment,
        dbtProjectLogFactory as any,
        mockCommandFactory,
        mockTerminal,
        mockSharedStateService,
        mockTelemetry,
        mockExecutionInfrastructure,
        jest.fn().mockReturnValue(mockProjectIntegration) as any,
        mockAltimate,
        mockValidationProvider,
        mockAltimateAuthService,
        mockRunHistoryService,
        projectUri,
        projectConfig,
        mockManifestChangedEmitter,
      );

      expect(mockTerminal.error).toHaveBeenCalledWith(
        "validateCredentialsSilently",
        "Credential validation failed",
        expect.any(NoCredentialsError),
        false,
      );
    });

    it("should initialize project integration on initialize()", async () => {
      const projectUri = vscode.Uri.file("/test/project");

      dbtProject = new DBTProject(
        mockPythonEnvironment,
        dbtProjectLogFactory as any,
        mockCommandFactory,
        mockTerminal,
        mockSharedStateService,
        mockTelemetry,
        mockExecutionInfrastructure,
        jest.fn().mockReturnValue(mockProjectIntegration) as any,
        mockAltimate,
        mockValidationProvider,
        mockAltimateAuthService,
        mockRunHistoryService,
        projectUri,
        {},
        mockManifestChangedEmitter,
      );

      await dbtProject.initialize();

      expect(mockProjectIntegration.initialize).toHaveBeenCalled();
    });

    function makeProject(root = "/test/project") {
      return new DBTProject(
        mockPythonEnvironment,
        dbtProjectLogFactory as any,
        mockCommandFactory,
        mockTerminal,
        mockSharedStateService,
        mockTelemetry,
        mockExecutionInfrastructure,
        jest.fn().mockReturnValue(mockProjectIntegration) as any,
        mockAltimate,
        mockValidationProvider,
        mockAltimateAuthService,
        mockRunHistoryService,
        vscode.Uri.file(root),
        {},
        mockManifestChangedEmitter,
      );
    }

    it("names a missing Python interpreter instead of reporting an unexpected error", async () => {
      // dbt-integration's PythonInterpreterNotFound.
      const notFound = Object.assign(
        new Error(
          "Python bridge could not start: the Python interpreter /gone/.venv/bin/python was not found. It may have been moved or deleted.",
        ),
        { interpreterPath: "/gone/.venv/bin/python", errorClass: "python_env" },
      );
      mockProjectIntegration.initialize.mockRejectedValueOnce(notFound);
      dbtProject = makeProject();

      await dbtProject.initialize();

      expect(
        mockPythonEnvironment.showInterpreterNotFound,
      ).toHaveBeenCalledWith("/gone/.venv/bin/python");
      expect(vscode.window.showErrorMessage).not.toHaveBeenCalled();
    });

    describe("without the Python extension", () => {
      const getConfiguration = vscode.workspace.getConfiguration as jest.Mock;
      const defaultConfiguration = getConfiguration.getMockImplementation();
      afterEach(() => {
        getConfiguration.mockImplementation(defaultConfiguration!);
      });

      const withMode = (dbtIntegration: string) =>
        (vscode.workspace.getConfiguration as jest.Mock).mockReturnValue({
          get: jest.fn((key: string, fallback?: unknown) =>
            key === "dbtIntegration" ? dbtIntegration : fallback,
          ),
        });
      const noExtension = (pythonPath = "") =>
        Object.assign(mockPythonEnvironment, {
          pythonExtensionAvailable: false,
          pythonPath,
        });

      it("waits for the Python environment before deciding whether to hold the integration", async () => {
        withMode("core");
        let ready = false;
        Object.defineProperty(mockPythonEnvironment, "pythonPath", {
          configurable: true,
          get: () => {
            if (!ready) {
              throw new Error(
                "executionDetails is undefined, cannot retrieve environment variables",
              );
            }
            return process.execPath;
          },
        });
        Object.assign(mockPythonEnvironment, {
          pythonExtensionAvailable: false,
          initialize: jest.fn(async () => {
            await new Promise((resolve) => setTimeout(resolve, 5));
            ready = true;
          }),
        });
        dbtProject = makeProject();

        await dbtProject.initialize();

        expect(mockPythonEnvironment.initialize).toHaveBeenCalled();
        expect(mockProjectIntegration.initialize).toHaveBeenCalled();
        expect(vscode.window.showErrorMessage).not.toHaveBeenCalled();
      });

      // The installation check prompts for the extension; the integration
      // would only fail on the missing interpreter (and the dbt Cloud CLI
      // check marks dbt_project.yml with it).
      it("doesn't start the integration in cloud mode with no interpreter", async () => {
        withMode("cloud");
        noExtension();
        dbtProject = makeProject();

        await dbtProject.initialize();

        expect(mockProjectIntegration.initialize).not.toHaveBeenCalled();
        expect(vscode.window.showErrorMessage).not.toHaveBeenCalled();
      });

      it("starts the integration in fusion mode", async () => {
        withMode("fusion");
        noExtension();
        dbtProject = makeProject();

        await dbtProject.initialize();

        expect(mockProjectIntegration.initialize).toHaveBeenCalled();
      });

      it("starts the integration when dbt.dbtPythonPathOverride names an interpreter", async () => {
        withMode("cloud");
        noExtension(process.execPath);
        dbtProject = makeProject();

        await dbtProject.initialize();

        expect(mockProjectIntegration.initialize).toHaveBeenCalled();
      });

      it.each<[string, boolean]>([
        ["./src", true],
        ["src", true],
        ["project-python", false],
      ])(
        "checks %s in the project working directory",
        async (python, extensionAvailable) => {
          const root = fs.mkdtempSync(path.join(os.tmpdir(), "dbt-project-"));
          try {
            const candidate = path.join(root, python);
            fs.writeFileSync(candidate, "", { mode: 0o755 });
            if (!extensionAvailable) {
              noExtension(python);
            }
            mockPythonEnvironment.getPythonPath.mockReturnValue(python);
            mockPythonEnvironment.getEnvironmentVariables = jest.fn(() => ({
              PATH: ".",
            }));
            dbtProject = makeProject(root);
            await dbtProject.initialize();
            expect(mockProjectIntegration.initialize).toHaveBeenCalledTimes(1);

            fs.unlinkSync(candidate);
            fs.mkdirSync(candidate);
            await dbtProject.initialize();
            expect(mockProjectIntegration.initialize).toHaveBeenCalledTimes(1);
            expect(
              mockPythonEnvironment.showInterpreterNotFound,
            ).toHaveBeenCalledWith(
              python,
              expect.stringContaining(`"${candidate}" is a directory`),
            );
          } finally {
            fs.rmSync(root, { recursive: true, force: true });
          }
        },
      );

      it("reports a folder's interpreter directory before starting its bridge", async () => {
        withMode("core");
        mockPythonEnvironment.getPythonPath.mockReturnValue(os.tmpdir());
        dbtProject = makeProject();
        await dbtProject.initialize();
        expect(mockProjectIntegration.initialize).not.toHaveBeenCalled();
        expect(
          mockPythonEnvironment.showInterpreterNotFound,
        ).toHaveBeenCalledWith(
          os.tmpdir(),
          expect.stringContaining("is a directory"),
        );
      });

      it("doesn't start the integration when dbt.dbtPythonPathOverride names a missing interpreter", async () => {
        withMode("cloud");
        noExtension("/gone/.venv/bin/python");
        dbtProject = makeProject();

        await dbtProject.initialize();

        expect(mockProjectIntegration.initialize).not.toHaveBeenCalled();
      });
    });

    it("still reports any other initialization failure", async () => {
      mockProjectIntegration.initialize.mockRejectedValueOnce(
        new Error("Python bridge could not start: spawn python EACCES"),
      );
      dbtProject = makeProject();

      await dbtProject.initialize();

      expect(
        mockPythonEnvironment.showInterpreterNotFound,
      ).not.toHaveBeenCalled();
      expect(vscode.window.showErrorMessage).toHaveBeenCalledWith(
        expect.stringContaining(
          "An unexpected error occured while initializing the dbt project at",
        ),
      );
    });
  });

  describe("Project Configuration Methods", () => {
    beforeEach(() => {
      const projectUri = vscode.Uri.file("/test/project");
      dbtProject = new DBTProject(
        mockPythonEnvironment,
        dbtProjectLogFactory as any,
        mockCommandFactory,
        mockTerminal,
        mockSharedStateService,
        mockTelemetry,
        mockExecutionInfrastructure,
        jest.fn().mockReturnValue(mockProjectIntegration) as any,
        mockAltimate,
        mockValidationProvider,
        mockAltimateAuthService,
        mockRunHistoryService,
        projectUri,
        {},
        mockManifestChangedEmitter,
      );
    });

    it("re-parses through the adapter and settles when it has", async () => {
      let finish!: () => void;
      mockProjectIntegration.reparseProject.mockReturnValue(
        new Promise<void>((resolve) => (finish = resolve)),
      );
      let settled = false;
      const reparsing = dbtProject.reparseProject().then(() => {
        settled = true;
      });
      await Promise.resolve();
      expect(mockProjectIntegration.reparseProject).toHaveBeenCalledTimes(1);
      expect(settled).toBe(false);
      finish();
      await reparsing;
      expect(settled).toBe(true);
    });

    it("reads DBT_PROFILES_DIR from the project's own workspace folder", () => {
      // dbt's process gets the variables of the project's folder, which
      // include that folder's .env file.
      const folder = {
        uri: vscode.Uri.file("/test"),
        name: "test",
        index: 1,
      };
      jest
        .mocked(vscode.workspace.getWorkspaceFolder)
        .mockReturnValueOnce(folder);
      mockPythonEnvironment.getEnvironmentVariables = jest.fn(
        (workspaceFolder?: vscode.WorkspaceFolder) => ({
          DBT_PROFILES_DIR:
            workspaceFolder === folder ? "/test/conf" : "/first/conf",
        }),
      );

      expect(dbtProject.getProfilesDirEnv()).toBe("/test/conf");
      expect(vscode.workspace.getWorkspaceFolder).toHaveBeenCalledWith(
        dbtProject.projectRoot,
      );
    });

    it("should get project name", () => {
      expect(dbtProject.getProjectName()).toBe("test-project");
      expect(mockProjectIntegration.getProjectName).toHaveBeenCalled();
    });

    it("should get project root", () => {
      expect(dbtProject.getProjectRoot()).toBe("/test/project");
    });

    it("should get selected target", () => {
      expect(dbtProject.getSelectedTarget()).toBe("dev");
      expect(mockProjectIntegration.getSelectedTarget).toHaveBeenCalled();
    });

    it("should get target names", () => {
      expect(dbtProject.getTargetNames()).toEqual(["dev", "prod"]);
      expect(mockProjectIntegration.getTargetNames).toHaveBeenCalled();
    });

    it("should set selected target with progress", async () => {
      await dbtProject.setSelectedTarget("prod");

      expect(vscode.window.withProgress).toHaveBeenCalledWith(
        {
          location: vscode.ProgressLocation.Notification,
          title: "Changing target...",
          cancellable: false,
        },
        expect.any(Function),
      );
      expect(mockProjectIntegration.setSelectedTarget).toHaveBeenCalledWith(
        "prod",
      );
    });

    it("should get DBT project file path", () => {
      const { DBT_PROJECT_FILE } = require("@altimateai/dbt-integration");
      expect(dbtProject.getDBTProjectFilePath()).toBe(
        path.join("/test/project", DBT_PROJECT_FILE),
      );
    });

    it("should get manifest path", () => {
      expect(dbtProject.getManifestPath()).toBe(
        path.join("/project/target", "manifest.json"),
      );
    });

    it("should get catalog path", () => {
      expect(dbtProject.getCatalogPath()).toBe(
        path.join("/project/target", "catalog.json"),
      );
    });

    it("should return undefined for paths when target path is not available", () => {
      mockProjectIntegration.getTargetPath.mockReturnValue(undefined);
      expect(dbtProject.getManifestPath()).toBeUndefined();
      expect(dbtProject.getCatalogPath()).toBeUndefined();
    });
  });

  describe("a change of Python interpreter", () => {
    const folder = path.resolve(path.sep, "ws", "proj_b");
    const projectRoot = path.join(folder, "transform");

    async function projectListening() {
      dbtProject = new DBTProject(
        mockPythonEnvironment,
        dbtProjectLogFactory as any,
        mockCommandFactory,
        mockTerminal,
        mockSharedStateService,
        mockTelemetry,
        mockExecutionInfrastructure,
        jest.fn().mockReturnValue(mockProjectIntegration) as any,
        mockAltimate,
        mockValidationProvider,
        mockAltimateAuthService,
        mockRunHistoryService,
        vscode.Uri.file(projectRoot),
        {},
        mockManifestChangedEmitter,
      );
      // The project listens once the environment has initialized.
      await new Promise((resolve) => setTimeout(resolve, 0));
      const initialize = jest
        .spyOn(dbtProject, "initialize")
        .mockResolvedValue(undefined);
      const listener = (
        mockPythonEnvironment.onPythonEnvironmentChanged as unknown as jest.Mock
      ).mock.calls[0][0] as (folder?: vscode.Uri) => void;
      return { initialize, change: listener };
    }

    it("for the project's own workspace folder re-initializes it", async () => {
      const { initialize, change } = await projectListening();
      change(vscode.Uri.file(folder));
      expect(initialize).toHaveBeenCalledTimes(1);
    });

    it("for another workspace folder leaves it running", async () => {
      const { initialize, change } = await projectListening();
      change(vscode.Uri.file(path.resolve(path.sep, "ws", "proj_a")));
      change(vscode.Uri.file(`${folder}2`));
      expect(initialize).not.toHaveBeenCalled();
    });

    it("for no particular folder re-initializes it, as before", async () => {
      const { initialize, change } = await projectListening();
      change(undefined);
      expect(initialize).toHaveBeenCalledTimes(1);
    });

    it("is read for the project's own folder", async () => {
      const getPythonPath = jest.fn((_root: string) => "/venvs/b/bin/python");
      Object.assign(mockPythonEnvironment, { getPythonPath });
      await projectListening();
      expect(dbtProject.getPythonPath()).toBe("/venvs/b/bin/python");
      expect(getPythonPath).toHaveBeenCalledWith(projectRoot);
    });
  });

  describe("Event Handling", () => {
    beforeEach(() => {
      const projectUri = vscode.Uri.file("/test/project");
      dbtProject = new DBTProject(
        mockPythonEnvironment,
        dbtProjectLogFactory as any,
        mockCommandFactory,
        mockTerminal,
        mockSharedStateService,
        mockTelemetry,
        mockExecutionInfrastructure,
        jest.fn().mockReturnValue(mockProjectIntegration) as any,
        mockAltimate,
        mockValidationProvider,
        mockAltimateAuthService,
        mockRunHistoryService,
        projectUri,
        {},
        mockManifestChangedEmitter,
      );
    });

    it("should handle source file changed events", () => {
      const sourceFileChangedHandler = jest.fn();
      dbtProject.onSourceFileChanged(sourceFileChangedHandler);

      // Trigger the event from the integration
      const onCall = mockProjectIntegration.on.mock.calls.find(
        (call: any) =>
          call[0] === DBTProjectIntegrationAdapterEvents.SOURCE_FILE_CHANGED,
      );
      onCall![1](); // Call the handler

      expect(mockTerminal.debug).toHaveBeenCalledWith(
        "DBTProject",
        "Received sourceFileChanged event from Node.js file watchers",
      );
    });

    it("should handle manifest parsed events", () => {
      const parsedManifest: ParsedManifest = {
        nodeMetaMap: {
          lookupByBaseName: (() => undefined) as any,
          lookupByUniqueId: (() => undefined) as any,
          nodes: (() => []) as any,
        },
        macroMetaMap: new Map(),
        metricMetaMap: new Map(),
        sourceMetaMap: new Map(),
        unitTestMetaMap: new Map(),
        graphMetaMap: {
          parents: new Map(),
          children: new Map(),
          tests: new Map(),
          metrics: new Map(),
        },
        testMetaMap: new Map(),
        docMetaMap: new Map(),
        exposureMetaMap: new Map(),
        modelDepthMap: new Map(),
        functionMetaMap: new Map(),
        semanticModelMetaMap: new Map(),
      };

      // Trigger the event from the integration
      const onCall = mockProjectIntegration.on.mock.calls.find(
        (call: any) =>
          call[0] === DBTProjectIntegrationAdapterEvents.MANIFEST_PARSED,
      );
      onCall![1](parsedManifest);

      expect(mockManifestChangedEmitter.fire).toHaveBeenCalledWith({
        added: [
          expect.objectContaining({
            project: dbtProject,
            ...parsedManifest,
          }),
        ],
      });
    });

    it("passes a partial manifest's parse errors on with the manifest", () => {
      const partial = {
        errors: [
          {
            filePath: "/ws/models/customers.sql",
            message:
              "[error] [DependencyNotFound (dbt1048)]: Ref 'x' not found",
          },
        ],
      };
      const onCall = mockProjectIntegration.on.mock.calls.find(
        (call: any) =>
          call[0] === DBTProjectIntegrationAdapterEvents.MANIFEST_PARSED,
      );
      onCall![1]({ nodeMetaMap: {}, partial } as unknown as ParsedManifest);

      expect(mockManifestChangedEmitter.fire).toHaveBeenCalledWith({
        added: [expect.objectContaining({ partialManifest: partial })],
      });
    });

    it("should handle run results parsed events", () => {
      const runResultsData: RunResultsEventData = {
        id: "run-1",
        command: "dbt run",
        args: [],
        completedAt: new Date(),
        projectName: "test-project",
        elapsedTime: 0,
        results: [
          { uniqueId: "model.test.model1" } as any,
          { uniqueId: "model.test.model2" } as any,
        ],
      };

      const runResultsHandler = jest.fn();
      dbtProject.onRunResults(runResultsHandler);

      // Trigger the event from the integration
      const onCall = mockProjectIntegration.on.mock.calls.find(
        (call: any) =>
          call[0] === DBTProjectIntegrationAdapterEvents.RUN_RESULTS_PARSED,
      );
      onCall![1](runResultsData);

      expect(mockTerminal.debug).toHaveBeenCalledWith(
        "DBTProject",
        "Received runResultsParsed event from dbtIntegrationAdapter",
      );
    });
  });

  describe("Diagnostics", () => {
    beforeEach(() => {
      const projectUri = vscode.Uri.file("/test/project");
      dbtProject = new DBTProject(
        mockPythonEnvironment,
        dbtProjectLogFactory as any,
        mockCommandFactory,
        mockTerminal,
        mockSharedStateService,
        mockTelemetry,
        mockExecutionInfrastructure,
        jest.fn().mockReturnValue(mockProjectIntegration) as any,
        mockAltimate,
        mockValidationProvider,
        mockAltimateAuthService,
        mockRunHistoryService,
        projectUri,
        {},
        mockManifestChangedEmitter,
      );
    });

    it("should get all diagnostics", () => {
      const mockDiagnosticData: DBTDiagnosticData = {
        message: "Test diagnostic",
        severity: "error",
        filePath: "/test/file.sql",
        source: "dbt",
        category: "error",
        range: {
          startLine: 1,
          startColumn: 0,
          endLine: 1,
          endColumn: 10,
        },
      };

      (mockProjectIntegration.getDiagnostics as jest.Mock).mockReturnValue({
        pythonBridgeDiagnostics: [mockDiagnosticData],
        rebuildManifestDiagnostics: [],
        projectConfigDiagnostics: [],
      });

      const diagnostics = dbtProject.getAllDiagnostic();

      expect(diagnostics).toHaveLength(1);
      // Check the diagnostic properties instead of checking if constructor was called
      expect(diagnostics[0]).toMatchObject({
        message: mockDiagnosticData.message,
        severity: vscode.DiagnosticSeverity.Error,
      });
    });

    it("should update diagnostics in problems panel", () => {
      const mockDiagnosticData: DBTDiagnosticData = {
        message: "Test diagnostic",
        severity: "warning",
        filePath: "/test/file.sql",
        source: "dbt",
        category: "warning",
      };

      (mockProjectIntegration.getDiagnostics as jest.Mock).mockReturnValue({
        pythonBridgeDiagnostics: [mockDiagnosticData],
        rebuildManifestDiagnostics: [mockDiagnosticData],
        projectConfigDiagnostics: [mockDiagnosticData],
      });

      dbtProject.updateDiagnosticsInProblemsPanel();

      expect(dbtProject.pythonBridgeDiagnostics.set).toHaveBeenCalled();
      expect(dbtProject.rebuildManifestDiagnostics.set).toHaveBeenCalled();
      expect(dbtProject.projectConfigDiagnostics.set).toHaveBeenCalled();
    });
  });

  describe("Model Operations", () => {
    beforeEach(() => {
      const projectUri = vscode.Uri.file("/test/project");
      dbtProject = new DBTProject(
        mockPythonEnvironment,
        dbtProjectLogFactory as any,
        mockCommandFactory,
        mockTerminal,
        mockSharedStateService,
        mockTelemetry,
        mockExecutionInfrastructure,
        jest.fn().mockReturnValue(mockProjectIntegration) as any,
        mockAltimate,
        mockValidationProvider,
        mockAltimateAuthService,
        mockRunHistoryService,
        projectUri,
        {},
        mockManifestChangedEmitter,
      );
    });

    it("should compile node", async () => {
      mockProjectIntegration.unsafeCompileNode.mockResolvedValue(
        "-- compiled SQL",
      );

      const result = await dbtProject.compileNode("model.test.my_model");

      expect(result).toBe("-- compiled SQL");
      expect(mockProjectIntegration.unsafeCompileNode).toHaveBeenCalledWith(
        "model.test.my_model",
      );
    });

    it("should handle compile node errors", async () => {
      mockProjectIntegration.unsafeCompileNode.mockRejectedValue(
        new Error("Compile failed"),
      );

      const result = await dbtProject.compileNode("model.test.my_model");

      // When an error occurs, it returns a string with error details
      expect(result).toContain("Detailed error information:");
      // Check that error message was shown to user
      expect(vscode.window.showErrorMessage).toHaveBeenCalled();
    });

    const SUPPORT_LINK =
      " If the issue persists, please [contact us](https://www.altimate.ai/support?utm_source=dbt-power-user&utm_medium=extension) via chat or Slack";

    it("reports Fusion's unsupported docs generation as its own event", async () => {
      (vscode.workspace.getConfiguration as jest.Mock).mockReturnValue({
        get: jest.fn((key: string) =>
          key === "dbtIntegration" ? "fusion" : undefined,
        ),
      });
      mockProjectIntegration.generateDocs = jest
        .fn<() => Promise<unknown>>()
        .mockRejectedValue(
          new Error("dbt fusion does not support docs generation"),
        );

      await dbtProject.generateDocs();

      expect(vscode.window.showErrorMessage).toHaveBeenCalledWith(
        "Could not generate docs: dbt fusion does not support docs generation." +
          " To generate docs, update dbt Fusion to 2.0.9 or newer, or set dbt.dbtIntegration to core or cloud.",
      );
      expect(mockTelemetry.sendTelemetryEvent).toHaveBeenCalledWith(
        "generateDocsUnsupported",
      );
      expect(mockTelemetry.sendTelemetryError).not.toHaveBeenCalled();
      expect(mockTelemetry.sendTelemetryEvent).not.toHaveBeenCalledWith(
        "generateDocs",
      );
    });

    it("reports other docs generation failures as errors", async () => {
      const error = new Error("dbt docs generate failed");
      mockProjectIntegration.generateDocs = jest
        .fn<() => Promise<unknown>>()
        .mockRejectedValue(error);

      await dbtProject.generateDocs();

      expect(vscode.window.showErrorMessage).toHaveBeenCalledWith(
        "Could not generate docs: dbt docs generate failed." + SUPPORT_LINK,
      );
      expect(mockTelemetry.sendTelemetryError).toHaveBeenCalledWith(
        "generateDocsError",
        error,
      );
      expect(mockTelemetry.sendTelemetryEvent).not.toHaveBeenCalledWith(
        "generateDocsUnsupported",
      );
      expect(mockTelemetry.sendTelemetryEvent).not.toHaveBeenCalledWith(
        "generateDocs",
      );
    });

    it("shows the reason when docs generation rejects with a non-Error", async () => {
      mockProjectIntegration.generateDocs = jest
        .fn<() => Promise<unknown>>()
        .mockRejectedValue("dbt exited with code 2");

      await dbtProject.generateDocs();

      expect(vscode.window.showErrorMessage).toHaveBeenCalledWith(
        "Could not generate docs: dbt exited with code 2." + SUPPORT_LINK,
      );
      expect(mockTelemetry.sendTelemetryError).toHaveBeenCalledWith(
        "generateDocsError",
        "dbt exited with code 2",
      );
    });

    it("should validate SQL", async () => {
      const request = {
        sql: "SELECT * FROM table",
        dialect: "postgres",
        models: [],
      };

      // The real validateSQL requires a working python bridge; here we just
      // verify the wiring: the python bridge is created and closed around the
      // call, even when validation itself surfaces an error.
      await expect(dbtProject.validateSql(request)).rejects.toBeDefined();

      expect(mockExecutionInfrastructure.createPythonBridge).toHaveBeenCalled();
      expect(mockExecutionInfrastructure.closePythonBridge).toHaveBeenCalled();
    });

    const fusionProject = () => {
      (vscode.workspace.getConfiguration as jest.Mock).mockReturnValue({
        get: jest.fn((key: string, fallback?: unknown) =>
          key === "dbtIntegration" ? "fusion" : fallback,
        ),
      });
      const projectUri = vscode.Uri.file("/test/project");
      return new DBTProject(
        mockPythonEnvironment,
        dbtProjectLogFactory as any,
        mockCommandFactory,
        mockTerminal,
        mockSharedStateService,
        mockTelemetry,
        mockExecutionInfrastructure,
        jest.fn().mockReturnValue(mockProjectIntegration) as any,
        mockAltimate,
        mockValidationProvider,
        mockAltimateAuthService,
        mockRunHistoryService,
        projectUri,
        {},
        mockManifestChangedEmitter,
      );
    };

    it("keeps the mode it was created with when the setting changes afterwards", async () => {
      const project = fusionProject();
      // The window can be switched to another mode without the setting changing.
      // `cloud` would also demand authentication, which a Fusion project must not.
      (vscode.workspace.getConfiguration as jest.Mock).mockReturnValue({
        get: jest.fn((key: string, fallback?: unknown) =>
          key === "dbtIntegration" ? "cloud" : fallback,
        ),
      });
      (mockValidationProvider as any).throwIfNotAuthenticated = jest.fn(() => {
        throw new Error("not authenticated");
      });
      mockExecutionInfrastructure.createPythonBridge.mockClear();
      const outcome = await project
        .validateSql({ sql: "SELECT 1", dialect: "duckdb", models: [] })
        .catch((error: Error) => error);
      expect(
        mockExecutionInfrastructure.createPythonBridge,
      ).not.toHaveBeenCalled();
      expect(
        (mockValidationProvider as any).throwIfNotAuthenticated,
      ).not.toHaveBeenCalled();
      // The real library ran and failed only on the missing native module.
      expect(outcome).toBeInstanceOf(Error);
      expect((outcome as Error).message).not.toContain("not authenticated");
      expect((outcome as Error).message).toContain(
        "no Python bridge was provided",
      );
    });

    it("validates SQL in dbt Fusion mode without starting a Python bridge", async () => {
      dbtProject = fusionProject();
      // Only the bridges this validation starts count.
      mockExecutionInfrastructure.createPythonBridge.mockClear();
      mockExecutionInfrastructure.closePythonBridge.mockClear();
      const spawn = jest.spyOn(childProcess, "spawn");
      const models = [
        {
          name: "customers",
          schema: "main",
          columns: { id: { name: "id", data_type: "INTEGER" } },
        },
      ];

      // altimate-core validates without Python. Jest can't load its native
      // module, so here the library reports that instead; either way no
      // bridge is asked for.
      const outcome = await dbtProject
        .validateSql({
          sql: "SELECT id FROM customers",
          dialect: "duckdb",
          models,
        })
        .catch((error: Error) => error);

      expect(
        mockExecutionInfrastructure.createPythonBridge,
      ).not.toHaveBeenCalled();
      expect(
        mockExecutionInfrastructure.closePythonBridge,
      ).not.toHaveBeenCalled();
      expect(spawn).not.toHaveBeenCalled();
      // The real library ran (the module mock does not replace it here) and,
      // with no native altimate-core under jest, reports that it was given no
      // bridge: the Fusion call shape, seen from the library's side.
      expect(outcome).toBeInstanceOf(Error);
      expect((outcome as Error).message).toContain(
        "no Python bridge was provided",
      );
    });
  });

  describe("Query Execution", () => {
    beforeEach(() => {
      const projectUri = vscode.Uri.file("/test/project");
      dbtProject = new DBTProject(
        mockPythonEnvironment,
        dbtProjectLogFactory as any,
        mockCommandFactory,
        mockTerminal,
        mockSharedStateService,
        mockTelemetry,
        mockExecutionInfrastructure,
        jest.fn().mockReturnValue(mockProjectIntegration) as any,
        mockAltimate,
        mockValidationProvider,
        mockAltimateAuthService,
        mockRunHistoryService,
        projectUri,
        {},
        mockManifestChangedEmitter,
      );
    });

    it("should compile query", async () => {
      const mockCompiledSQL = "SELECT col1 FROM table";

      mockProjectIntegration.unsafeCompileQuery.mockResolvedValue(
        mockCompiledSQL,
      );

      const result = await dbtProject.compileQuery(
        "SELECT col1 FROM {{ ref('table') }}",
        "test_model",
      );

      expect(result).toEqual(mockCompiledSQL);
      expect(mockProjectIntegration.unsafeCompileQuery).toHaveBeenCalledWith(
        "SELECT col1 FROM {{ ref('table') }}",
        "test_model",
      );
    });

    it("should get column values", async () => {
      const mockColumnValues = ["value1", "value2"];

      mockProjectIntegration.getColumnValues.mockReturnValue(mockColumnValues);

      const result = await dbtProject.getColumnValues("model", "col");

      expect(result).toEqual(mockColumnValues);
      expect(mockProjectIntegration.getColumnValues).toHaveBeenCalledWith(
        "model",
        "col",
      );
      expect(mockProjectIntegration.cleanupConnections).toHaveBeenCalled();
    });
  });

  describe("Healthcheck", () => {
    beforeEach(() => {
      const projectUri = vscode.Uri.file("/test/project");
      dbtProject = new DBTProject(
        mockPythonEnvironment,
        dbtProjectLogFactory as any,
        mockCommandFactory,
        mockTerminal,
        mockSharedStateService,
        mockTelemetry,
        mockExecutionInfrastructure,
        jest.fn().mockReturnValue(mockProjectIntegration) as any,
        mockAltimate,
        mockValidationProvider,
        mockAltimateAuthService,
        mockRunHistoryService,
        projectUri,
        {},
        mockManifestChangedEmitter,
      );
    });

    it("should perform datapilot healthcheck", async () => {
      const mockHealthcheckResult = {
        model_insights: {
          test_model: [
            {
              original_file_path: "models/test.sql",
              path: "models/test.sql",
            },
          ],
        },
      };

      // Create a fresh mock for this test
      const pythonBridge = {
        ex: jest.fn(),
        lock: jest
          .fn()
          .mockImplementation(() => Promise.resolve(mockHealthcheckResult)),
        pid: 1234,
        end: jest.fn(),
        disconnect: jest.fn(),
        kill: jest.fn(),
        ex_json: jest.fn(),
        exNB: jest.fn(),
        exAsync: jest.fn(),
        runJupyterKernel: jest.fn(),
        stdin: null,
        stdout: null,
        stderr: null,
        connected: true,
      };

      mockExecutionInfrastructure.createPythonBridge.mockReturnValueOnce(
        pythonBridge as any,
      );

      const result = await dbtProject.performDatapilotHealthcheck({
        projectRoot: "/test/project",
        configType: "Manual",
        configPath: "/config/path",
      } as any);

      expect(result).toHaveProperty("model_insights");
      expect(result.model_insights).toEqual(
        mockHealthcheckResult.model_insights,
      );
      expect(
        mockExecutionInfrastructure.closePythonBridge,
      ).toHaveBeenCalledWith(pythonBridge);
    });

    it("should handle healthcheck with catalog generation", async () => {
      const mockHealthcheckResult = {
        model_insights: {},
      };

      // Create a fresh mock for this test
      const pythonBridge = {
        ex: jest.fn(),
        lock: jest
          .fn()
          .mockImplementation(() => Promise.resolve(mockHealthcheckResult)),
        pid: 1234,
        end: jest.fn(),
        disconnect: jest.fn(),
        kill: jest.fn(),
        ex_json: jest.fn(),
        exNB: jest.fn(),
        exAsync: jest.fn(),
        runJupyterKernel: jest.fn(),
        stdin: null,
        stdout: null,
        stderr: null,
        connected: true,
      };

      mockExecutionInfrastructure.createPythonBridge.mockReturnValueOnce(
        pythonBridge as any,
      );

      mockProjectIntegration.unsafeGenerateDocsImmediately.mockResolvedValue(
        {},
      );

      await dbtProject.performDatapilotHealthcheck({
        projectRoot: "/test/project",
        configType: "All",
        config_schema: [
          {
            files_required: ["Catalog"],
          },
        ],
      } as any);

      expect(mockCommandFactory.createDocsGenerateCommand).toHaveBeenCalled();
      expect(
        mockProjectIntegration.unsafeGenerateDocsImmediately,
      ).toHaveBeenCalled();
    });
  });

  describe("Catalog Operations", () => {
    beforeEach(() => {
      const projectUri = vscode.Uri.file("/test/project");
      dbtProject = new DBTProject(
        mockPythonEnvironment,
        dbtProjectLogFactory as any,
        mockCommandFactory,
        mockTerminal,
        mockSharedStateService,
        mockTelemetry,
        mockExecutionInfrastructure,
        jest.fn().mockReturnValue(mockProjectIntegration) as any,
        mockAltimate,
        mockValidationProvider,
        mockAltimateAuthService,
        mockRunHistoryService,
        projectUri,
        {},
        mockManifestChangedEmitter,
      );
    });

    it("should get catalog", async () => {
      const mockCatalog: Catalog = {
        nodes: {
          "model.test.my_model": {
            unique_id: "model.test.my_model",
            columns: {
              col1: { name: "col1", type: "varchar" },
            },
          },
        },
      } as any;

      // Mock getCatalog method to return the catalog
      mockProjectIntegration.getCatalog.mockImplementation(() =>
        Promise.resolve(mockCatalog),
      );

      const result = await dbtProject.getCatalog();

      expect(result).toEqual(mockCatalog);
      expect(mockProjectIntegration.getCatalog).toHaveBeenCalled();
      expect(mockProjectIntegration.cleanupConnections).toHaveBeenCalled();
    });

    it("should get columns of model", async () => {
      const mockColumns = [
        { name: "col1", type: "varchar" },
        { name: "col2", type: "integer" },
      ];

      // Mock getColumnsOfModel method returns the columns directly
      mockProjectIntegration.getColumnsOfModel.mockImplementation(() =>
        Promise.resolve(mockColumns),
      );

      const result = await dbtProject.getColumnsOfModel("model.test.my_model");

      expect(result).toEqual(mockColumns);
      expect(mockProjectIntegration.getColumnsOfModel).toHaveBeenCalledWith(
        "model.test.my_model",
      );
      expect(mockProjectIntegration.cleanupConnections).toHaveBeenCalled();
    });

    it("should get columns of source", async () => {
      const mockColumns = [{ name: "col1", type: "varchar" }];

      // Mock getColumnsOfSource method
      mockProjectIntegration.getColumnsOfSource.mockImplementation(() =>
        Promise.resolve(mockColumns),
      );

      const result = await dbtProject.getColumnsOfSource(
        "my_source",
        "my_table",
      );

      expect(result).toEqual(mockColumns);
      expect(mockProjectIntegration.getColumnsOfSource).toHaveBeenCalledWith(
        "my_source",
        "my_table",
      );
      expect(mockProjectIntegration.cleanupConnections).toHaveBeenCalled();
    });
  });

  describe("a write the extension makes (documentation editor)", () => {
    const DEBOUNCE_MS = 2000;
    const WAIT_MS = DEBOUNCE_MS + DBTProject.OWN_WRITE_GRACE_MS;
    // The source watcher reports a change, as dbt-integration does.
    const reportChange = () =>
      mockProjectIntegration.emit(
        DBTProjectIntegrationAdapterEvents.SOURCE_FILE_CHANGED,
      );

    beforeEach(() => {
      jest.useFakeTimers();
      mockProjectIntegration.getDebounceForRebuildManifest = jest
        .fn()
        .mockReturnValue(DEBOUNCE_MS);
      dbtProject = new DBTProject(
        mockPythonEnvironment,
        dbtProjectLogFactory as any,
        mockCommandFactory,
        mockTerminal,
        mockSharedStateService,
        mockTelemetry,
        mockExecutionInfrastructure,
        jest.fn().mockReturnValue(mockProjectIntegration) as any,
        mockAltimate,
        mockValidationProvider,
        mockAltimateAuthService,
        mockRunHistoryService,
        vscode.Uri.file("/test/project"),
        {},
        mockManifestChangedEmitter,
      );
      mockProjectIntegration.rebuildManifest.mockClear();
    });

    afterEach(() => {
      jest.useRealTimers();
    });

    it("rebuilds the manifest when the watcher reports no change", () => {
      dbtProject.parseUnlessWatcherReports();
      jest.advanceTimersByTime(WAIT_MS - 1);
      expect(mockProjectIntegration.rebuildManifest).not.toHaveBeenCalled();
      jest.advanceTimersByTime(1);
      expect(mockProjectIntegration.rebuildManifest).toHaveBeenCalledTimes(1);
    });

    it("leaves the rebuild to the watcher when it reports the change", () => {
      dbtProject.parseUnlessWatcherReports();
      jest.advanceTimersByTime(DEBOUNCE_MS);
      reportChange();
      jest.advanceTimersByTime(WAIT_MS);
      expect(mockProjectIntegration.rebuildManifest).not.toHaveBeenCalled();
    });

    it("waits again from a second write, and rebuilds once", () => {
      dbtProject.parseUnlessWatcherReports();
      jest.advanceTimersByTime(WAIT_MS - 1000);
      dbtProject.parseUnlessWatcherReports();
      jest.advanceTimersByTime(WAIT_MS - 1);
      expect(mockProjectIntegration.rebuildManifest).not.toHaveBeenCalled();
      jest.advanceTimersByTime(1);
      expect(mockProjectIntegration.rebuildManifest).toHaveBeenCalledTimes(1);
      jest.advanceTimersByTime(WAIT_MS);
      expect(mockProjectIntegration.rebuildManifest).toHaveBeenCalledTimes(1);
    });

    it("doesn't take a change reported before the second write for it", () => {
      dbtProject.parseUnlessWatcherReports();
      reportChange();
      dbtProject.parseUnlessWatcherReports();
      jest.advanceTimersByTime(WAIT_MS);
      expect(mockProjectIntegration.rebuildManifest).toHaveBeenCalledTimes(1);
    });

    it("does nothing once the project is disposed", async () => {
      dbtProject.parseUnlessWatcherReports();
      await dbtProject.dispose();
      jest.advanceTimersByTime(WAIT_MS);
      expect(mockProjectIntegration.rebuildManifest).not.toHaveBeenCalled();
    });
  });

  describe("Disposal", () => {
    it("should dispose all resources properly", async () => {
      const projectUri = vscode.Uri.file("/test/project");
      dbtProject = new DBTProject(
        mockPythonEnvironment,
        dbtProjectLogFactory as any,
        mockCommandFactory,
        mockTerminal,
        mockSharedStateService,
        mockTelemetry,
        mockExecutionInfrastructure,
        jest.fn().mockReturnValue(mockProjectIntegration) as any,
        mockAltimate,
        mockValidationProvider,
        mockAltimateAuthService,
        mockRunHistoryService,
        projectUri,
        {},
        mockManifestChangedEmitter,
      );

      // Initialize to ensure dbtProjectLog is added to disposables
      await dbtProject.initialize();

      const projectHealthDispose = jest.spyOn(
        dbtProject.projectHealth,
        "dispose",
      );
      const pythonBridgeDiagnosticsDispose = jest.spyOn(
        dbtProject.pythonBridgeDiagnostics,
        "dispose",
      );
      const rebuildManifestDiagnosticsDispose = jest.spyOn(
        dbtProject.rebuildManifestDiagnostics,
        "dispose",
      );
      const projectConfigDiagnosticsDispose = jest.spyOn(
        dbtProject.projectConfigDiagnostics,
        "dispose",
      );

      await dbtProject.dispose();

      expect(projectHealthDispose).toHaveBeenCalled();
      expect(pythonBridgeDiagnosticsDispose).toHaveBeenCalled();
      expect(rebuildManifestDiagnosticsDispose).toHaveBeenCalled();
      expect(projectConfigDiagnosticsDispose).toHaveBeenCalled();
      expect(mockProjectIntegration.dispose).toHaveBeenCalled();
      // dbtProjectLog is created in constructor and added to disposables in initialize
      expect(mockDbtProjectLog.dispose).toHaveBeenCalled();
    });
  });

  describe("dbtLoomConfigured telemetry in dbt Fusion mode", () => {
    let attributes: Record<string, string>;
    let sandbox: string;
    const configuredPath = process.env.DBT_LOOM_CONFIG_PATH;

    /** A project folder, with `dbt_loom.config.yml` holding `loomConfig` when given. */
    const projectWith = (name: string, loomConfig?: string) => {
      const root = path.join(sandbox, name);
      fs.mkdirSync(root, { recursive: true });
      if (loomConfig !== undefined) {
        fs.writeFileSync(path.join(root, "dbt_loom.config.yml"), loomConfig);
      }
      return root;
    };
    const UPSTREAM = "manifests:\n  - name: upstream\n    type: file\n";

    const constructAt = (root: string) =>
      new DBTProject(
        mockPythonEnvironment,
        dbtProjectLogFactory as any,
        mockCommandFactory,
        mockTerminal,
        mockSharedStateService,
        mockTelemetry,
        mockExecutionInfrastructure,
        jest.fn().mockReturnValue(mockProjectIntegration) as any,
        mockAltimate,
        mockValidationProvider,
        mockAltimateAuthService,
        mockRunHistoryService,
        vscode.Uri.file(root),
        {},
        mockManifestChangedEmitter,
      );

    beforeEach(() => {
      delete process.env.DBT_LOOM_CONFIG_PATH;
      sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "pu-dbt-loom-"));
      attributes = {};
      mockTelemetry.setTelemetryCustomAttribute.mockImplementation(
        (key: string, value: string) => {
          attributes[key] = value;
        },
      );
      mockTelemetry.getTelemetryCustomAttribute.mockImplementation(
        (key: string) => attributes[key],
      );
      setEffectiveDbtIntegrationMode("fusion");
    });

    afterEach(() => {
      setEffectiveDbtIntegrationMode(undefined);
      fs.rmSync(sandbox, { recursive: true, force: true });
      if (configuredPath !== undefined) {
        process.env.DBT_LOOM_CONFIG_PATH = configuredPath;
      }
    });

    it("stamps true for a project whose dbt-loom config names an upstream project", () => {
      dbtProject = constructAt(projectWith("loom", UPSTREAM));
      expect(attributes.dbtLoomConfigured).toBe("true");
    });

    it.each<[string, string | undefined]>([
      ["no config", undefined],
      ["no upstream project", "manifests: []\n"],
      ["entries without a name", "manifests:\n  - type: file\n"],
      ["a config that doesn't parse", "manifests: [\n"],
    ])("stamps false for a project with %s", (_, config) => {
      dbtProject = constructAt(projectWith("plain", config));
      expect(attributes.dbtLoomConfigured).toBe("false");
    });

    it("keeps true once any project in the window has a dbt-loom config", () => {
      constructAt(projectWith("loom", UPSTREAM));
      dbtProject = constructAt(projectWith("plain"));
      expect(attributes.dbtLoomConfigured).toBe("true");
    });

    it("doesn't stamp it outside dbt Fusion mode", () => {
      setEffectiveDbtIntegrationMode("corecommand");
      dbtProject = constructAt(projectWith("loom", UPSTREAM));
      expect(attributes.dbtLoomConfigured).toBeUndefined();
    });
  });

  describe('Kill Terminal on "Tasks - dbt"', () => {
    // The pty Power User gives VS Code: VS Code calls `close` when the user
    // closes the terminal (Kill Terminal).
    let pty: { close: () => void } | undefined;
    // Cancel on the progress notification.
    let cancel: (() => void) | undefined;
    let tasksTerminal: VSCodeDBTTerminal;
    const createTerminal = vscode.window.createTerminal as jest.Mock;
    const withProgress = vscode.window.withProgress as jest.Mock;
    const originals = {
      createTerminal: createTerminal.getMockImplementation(),
      withProgress: withProgress.getMockImplementation(),
    };

    const waitFor = async (condition: () => boolean) => {
      for (let i = 0; i < 100 && !condition(); i++) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    };

    /** A queued dbt command that shows "Tasks - dbt" and runs until aborted. */
    const longCommand = (name: string) => {
      const run = {
        started: false,
        shown: false,
        finished: false,
        signal: undefined as AbortSignal | undefined,
      };
      const command = {
        execute: async (signal?: AbortSignal) => {
          run.started = true;
          run.signal = signal;
          await tasksTerminal.show(true);
          run.shown = true;
          await new Promise<void>((resolve) => {
            signal?.addEventListener("abort", () => resolve());
            // dbt finishing on its own, long after the test looks.
            setTimeout(resolve, 2000);
          });
          run.finished = true;
          return { stdout: "" };
        },
        getCommandAsString: () => `dbt run --select ${name}`,
        focus: true,
        showProgress: true,
      };
      return { run, command };
    };

    const queue = (command: unknown) =>
      (dbtProject as any).addCommandToQueue("all", command);

    beforeEach(() => {
      pty = undefined;
      cancel = undefined;
      createTerminal.mockImplementation((options: any) => {
        pty = options.pty;
        return { show: jest.fn(), dispose: jest.fn() };
      });
      withProgress.mockImplementation((_options: any, task: any) =>
        task(
          { report: jest.fn() },
          {
            onCancellationRequested: (listener: () => void) => {
              cancel = listener;
              return { dispose: jest.fn() };
            },
          },
        ),
      );
      tasksTerminal = new VSCodeDBTTerminal(mockTelemetry);
      (tasksTerminal as any).outputChannel = {
        info: jest.fn(),
        debug: jest.fn(),
        warn: jest.fn(),
        error: jest.fn(),
        appendLine: jest.fn(),
      };
      dbtProject = new DBTProject(
        mockPythonEnvironment,
        dbtProjectLogFactory as any,
        mockCommandFactory,
        tasksTerminal,
        mockSharedStateService,
        mockTelemetry,
        mockExecutionInfrastructure,
        jest.fn().mockReturnValue(mockProjectIntegration) as any,
        mockAltimate,
        mockValidationProvider,
        mockAltimateAuthService,
        mockRunHistoryService,
        vscode.Uri.file("/test/project"),
        {},
        mockManifestChangedEmitter,
      );
      (dbtProject as any).createQueue("all");
      (mockRunHistoryService as any).notifyCommandFailed = jest.fn();
    });

    afterEach(() => {
      createTerminal.mockImplementation(originals.createTerminal!);
      withProgress.mockImplementation(originals.withProgress!);
    });

    const stoppedEvents = () =>
      (mockTelemetry.sendTelemetryEvent as jest.Mock).mock.calls.filter(
        (call) => call[0] === "dbtCommandsStoppedByTerminalClose",
      );

    it("stops the dbt command running in it", async () => {
      const first = longCommand("orders+");
      queue(first.command);
      await waitFor(() => first.run.shown);

      pty!.close();

      expect(first.run.signal?.aborted).toBe(true);
      await waitFor(() => first.run.finished);
      expect(stoppedEvents()).toEqual([
        ["dbtCommandsStoppedByTerminalClose", {}, { running: 1, queued: 0 }],
      ]);
    });

    it("drops the commands queued behind it", async () => {
      const first = longCommand("orders+");
      const second = longCommand("customers");
      queue(first.command);
      queue(second.command);
      await waitFor(() => first.run.shown);

      pty!.close();
      await waitFor(() => first.run.finished);
      await new Promise((resolve) => setTimeout(resolve, 50));

      expect(second.run.started).toBe(false);
      expect(stoppedEvents()).toEqual([
        ["dbtCommandsStoppedByTerminalClose", {}, { running: 1, queued: 1 }],
      ]);
    });

    it("does nothing when no command is running", async () => {
      await tasksTerminal.show(true);

      pty!.close();

      expect(stoppedEvents()).toEqual([]);
    });

    it("leaves Cancel as it was: the next queued command still runs", async () => {
      const first = longCommand("orders+");
      const second = longCommand("customers");
      queue(first.command);
      queue(second.command);
      await waitFor(() => cancel !== undefined && first.run.shown);

      cancel!();
      await waitFor(() => second.run.shown);

      expect(first.run.signal?.aborted).toBe(true);
      expect(second.run.started).toBe(true);
      expect(stoppedEvents()).toEqual([]);
      // Let the second command end: nothing else aborts it.
      pty!.close();
      await waitFor(() => second.run.finished);
    });

    it("keeps the queue going when showing a command's progress fails", async () => {
      withProgress.mockImplementationOnce(() =>
        Promise.reject(new Error("progress failed")),
      );
      const first = longCommand("orders+");
      (dbtProject as any).queues.get("all").push({
        command: first.command.execute,
        statusMessage: "dbt run --select orders+",
        focus: true,
        showProgress: true,
      });
      await expect((dbtProject as any).pickCommandToRun("all")).rejects.toThrow(
        "progress failed",
      );

      const second = longCommand("customers");
      queue(second.command);
      await waitFor(() => second.run.shown);

      expect(second.run.started).toBe(true);
      pty!.close();
      await waitFor(() => second.run.finished);
    });

    it("starts a command already waiting when showing the running one's progress fails", async () => {
      let failProgress: (error: Error) => void = () => undefined;
      withProgress.mockImplementationOnce(
        () =>
          new Promise((_, reject) => {
            failProgress = reject;
          }),
      );
      const first = longCommand("orders+");
      (dbtProject as any).queues.get("all").push({
        command: first.command.execute,
        statusMessage: "dbt run --select orders+",
        focus: true,
        showProgress: true,
      });
      const firstRun = (dbtProject as any).pickCommandToRun("all");

      // Queued while the first is still running: it waits behind it.
      const second = longCommand("customers");
      queue(second.command);
      expect(second.run.started).toBe(false);

      failProgress(new Error("progress failed"));
      await expect(firstRun).rejects.toThrow("progress failed");

      await waitFor(() => second.run.shown);
      expect(second.run.started).toBe(true);
      pty!.close();
      await waitFor(() => second.run.finished);
    });

    it("opens a new terminal for the next command after it was closed", async () => {
      await tasksTerminal.show(true);
      const closed = jest.fn();
      tasksTerminal.onDidClose(closed);

      pty!.close();
      await tasksTerminal.show(true);

      expect(closed).toHaveBeenCalledTimes(1);
      expect(createTerminal).toHaveBeenCalledTimes(2);
    });
  });

  describe("dbt Loom Integration", () => {
    beforeEach(() => {
      // Probes are shared per interpreter path across projects.
      (DBTProject as any).dbtLoomProbes.clear();
    });

    it("should check if dbt loom is installed", async () => {
      const pythonBridge = mockExecutionInfrastructure.createPythonBridge();
      (pythonBridge.ex as any).mockResolvedValue(undefined);

      const projectUri = vscode.Uri.file("/test/project");
      dbtProject = new DBTProject(
        mockPythonEnvironment,
        dbtProjectLogFactory as any,
        mockCommandFactory,
        mockTerminal,
        mockSharedStateService,
        mockTelemetry,
        mockExecutionInfrastructure,
        jest.fn().mockReturnValue(mockProjectIntegration) as any,
        mockAltimate,
        mockValidationProvider,
        mockAltimateAuthService,
        mockRunHistoryService,
        projectUri,
        {},
        mockManifestChangedEmitter,
      );

      // Wait for the async dbt loom check to complete
      await new Promise((resolve) => setTimeout(resolve, 100));

      expect(mockTelemetry.setTelemetryCustomAttribute).toHaveBeenCalledWith(
        "dbtLoomInstalled",
        "true",
      );
    });

    // Spawning the probe's interpreter can fail outside `ex` (EBADARCH on a
    // wrong-architecture binary, EPERM, ENOEXEC): the constructor must record
    // "not installed" and must not leak an unhandled rejection.
    const construct = (root = "/test/project") =>
      new DBTProject(
        mockPythonEnvironment,
        dbtProjectLogFactory as any,
        mockCommandFactory,
        mockTerminal,
        mockSharedStateService,
        mockTelemetry,
        mockExecutionInfrastructure,
        jest.fn().mockReturnValue(mockProjectIntegration) as any,
        mockAltimate,
        mockValidationProvider,
        mockAltimateAuthService,
        mockRunHistoryService,
        vscode.Uri.file(root),
        {},
        mockManifestChangedEmitter,
      );

    const captureUnhandled = async (run: () => void) => {
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown) => {
        unhandled.push(reason);
      };
      process.on("unhandledRejection", onUnhandled);
      try {
        run();
        await new Promise((resolve) => setTimeout(resolve, 100));
      } finally {
        process.off("unhandledRejection", onUnhandled);
      }
      return unhandled;
    };

    it("probes once for the projects whose folders select the same interpreter", async () => {
      const pythonBridge = mockExecutionInfrastructure.createPythonBridge();
      (pythonBridge.ex as any).mockResolvedValue(undefined);
      mockExecutionInfrastructure.createPythonBridge.mockClear();

      construct();
      construct();
      construct();
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(
        mockExecutionInfrastructure.createPythonBridge,
      ).toHaveBeenCalledTimes(1);

      // A project whose folder selects another interpreter gets its own
      // probe; the window's interpreter no longer decides.
      const otherRoot = vscode.Uri.file("/other/project").fsPath;
      const getPythonPath = jest.fn((root: string) =>
        root === otherRoot ? "/venvs/other/bin/python" : "/usr/bin/python3",
      );
      Object.assign(mockPythonEnvironment, { getPythonPath });
      construct();
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(
        mockExecutionInfrastructure.createPythonBridge,
      ).toHaveBeenCalledTimes(1);
      dbtProject = construct("/other/project");
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(getPythonPath).toHaveBeenCalledWith(otherRoot);
      expect(
        mockExecutionInfrastructure.createPythonBridge,
      ).toHaveBeenCalledTimes(2);
      expect(
        mockTelemetry.setTelemetryCustomAttribute,
      ).toHaveBeenLastCalledWith("dbtLoomInstalled", "true");
    });

    it("records dbt loom as not installed when the probe bridge cannot be spawned", async () => {
      mockExecutionInfrastructure.createPythonBridge.mockImplementationOnce(
        () => {
          throw Object.assign(new Error("spawn Unknown system error -86"), {
            code: "Unknown system error -86",
          });
        },
      );

      const unhandled = await captureUnhandled(() => {
        dbtProject = construct();
      });

      expect(unhandled).toEqual([]);
      expect(mockTelemetry.setTelemetryCustomAttribute).toHaveBeenCalledWith(
        "dbtLoomInstalled",
        "false",
      );
      expect(
        mockExecutionInfrastructure.closePythonBridge,
      ).not.toHaveBeenCalled();
    });

    it("records dbt loom as not installed when the probe bridge fails and cannot be closed", async () => {
      const pythonBridge = mockExecutionInfrastructure.createPythonBridge();
      (pythonBridge.ex as any).mockRejectedValue(new Error("spawn EPERM"));
      mockExecutionInfrastructure.createPythonBridge.mockReturnValueOnce(
        pythonBridge as any,
      );
      mockExecutionInfrastructure.closePythonBridge.mockRejectedValueOnce(
        new Error("spawn EPERM"),
      );

      const unhandled = await captureUnhandled(() => {
        dbtProject = construct();
      });

      expect(unhandled).toEqual([]);
      expect(mockTelemetry.setTelemetryCustomAttribute).toHaveBeenCalledWith(
        "dbtLoomInstalled",
        "false",
      );
      expect(mockTerminal.debug).toHaveBeenCalledWith(
        "dbtProject:isDbtLoomInstalled",
        expect.stringContaining("close"),
        expect.anything(),
      );
    });

    it("keeps the probe's answer when only closing the bridge fails", async () => {
      // dbt-loom imported fine; the bridge then fails to close. The answer
      // is "installed": the close failure is logged, nothing leaks.
      const pythonBridge = mockExecutionInfrastructure.createPythonBridge();
      (pythonBridge.ex as any).mockResolvedValue(undefined);
      mockExecutionInfrastructure.createPythonBridge.mockReturnValueOnce(
        pythonBridge as any,
      );
      mockExecutionInfrastructure.closePythonBridge.mockRejectedValueOnce(
        new Error("close failed"),
      );

      const unhandled = await captureUnhandled(() => {
        dbtProject = construct();
      });

      expect(unhandled).toEqual([]);
      expect(mockTelemetry.setTelemetryCustomAttribute).toHaveBeenCalledWith(
        "dbtLoomInstalled",
        "true",
      );
      expect(mockTerminal.debug).toHaveBeenCalledWith(
        "dbtProject:isDbtLoomInstalled",
        expect.stringContaining("close"),
        expect.anything(),
      );
    });
  });

  describe("dbt setup telemetry", () => {
    const useMode = (mode: string) => {
      (vscode.workspace.getConfiguration as jest.Mock).mockReturnValue({
        get: jest.fn((key: string) => {
          if (key === "dbtIntegration") {
            return mode;
          }
          if (key === "deferConfigPerProject") {
            return {};
          }
          return undefined;
        }),
        has: jest.fn(),
        update: jest.fn(),
      });
    };

    const construct = () =>
      new DBTProject(
        mockPythonEnvironment,
        dbtProjectLogFactory as any,
        mockCommandFactory,
        mockTerminal,
        mockSharedStateService,
        mockTelemetry,
        mockExecutionInfrastructure,
        jest.fn().mockReturnValue(mockProjectIntegration) as any,
        mockAltimate,
        mockValidationProvider,
        mockAltimateAuthService,
        mockRunHistoryService,
        vscode.Uri.file("/test/project"),
        {},
        mockManifestChangedEmitter,
      );

    const emit = (event: string, ...args: unknown[]) => {
      const onCall = mockProjectIntegration.on.mock.calls.find(
        (call: any) => call[0] === event,
      );
      onCall![1](...args);
    };

    // The value each setup property was last set to, and the properties
    // removed since.
    const stamped = () => {
      const values: Record<string, string> = {};
      for (const [key, value] of mockTelemetry.setTelemetryCustomAttribute.mock
        .calls as [string, string][]) {
        values[key] = value;
      }
      return values;
    };
    const removed = () =>
      mockTelemetry.deleteTelemetryCustomAttribute.mock.calls.map(
        (call) => call[0],
      );

    beforeEach(() => {
      mockProjectIntegration.getCloudVariantInfo = jest.fn(() => null);
      mockProjectIntegration.getAdapterType = jest.fn(() => "snowflake");
      mockProjectIntegration.getVersion = jest.fn(() => [1, 12, 6]);
    });

    it("stamps the dbt-core version and adapter of a core project", () => {
      useMode("core");
      dbtProject = construct();

      emit(DBTProjectIntegrationAdapterEvents.PROJECT_CONFIG_CHANGED);

      expect(stamped()).toMatchObject({
        dbtVersion: "1.12.6",
        dbtVersionMinor: "1.12",
        dbtAdapter: "snowflake",
      });
      expect(stamped()).not.toHaveProperty("dbtFusionVersion");
      expect(removed()).toContain("dbtFusionVersion");
    });

    it("stamps the version again after a parse", () => {
      useMode("corecommand");
      mockProjectIntegration.getVersion = jest.fn(() => [1, 10, 2]);
      dbtProject = construct();

      emit(DBTProjectIntegrationAdapterEvents.MANIFEST_PARSED, {});

      expect(stamped()).toMatchObject({
        dbtVersion: "1.10.2",
        dbtVersionMinor: "1.10",
        dbtAdapter: "snowflake",
      });
    });

    it("stamps unknown for a Fusion project that reports 0.0.0", () => {
      useMode("fusion");
      mockProjectIntegration.getVersion = jest.fn(() => [0, 0, 0]);
      dbtProject = construct();

      emit(DBTProjectIntegrationAdapterEvents.PROJECT_CONFIG_CHANGED);

      expect(stamped()).toMatchObject({
        dbtVersion: "unknown",
        dbtVersionMinor: "unknown",
        dbtFusionVersion: "unknown",
        dbtAdapter: "snowflake",
      });
      expect(removed()).not.toContain("dbtFusionVersion");
    });

    it("stamps by the mode in effect, not the raw setting, after an auto-switch", () => {
      // The setting still reads core in a window that switched itself to
      // Fusion; the stamp must follow the effective mode or Fusion windows
      // lose their dbtFusionVersion.
      useMode("core");
      setEffectiveDbtIntegrationMode("fusion");
      try {
        mockProjectIntegration.getVersion = jest.fn(() => [2, 0, 11]);
        dbtProject = construct();

        emit(DBTProjectIntegrationAdapterEvents.PROJECT_CONFIG_CHANGED);

        expect(stamped()).toMatchObject({ dbtFusionVersion: "2.0.11" });
        expect(removed()).not.toContain("dbtFusionVersion");
      } finally {
        setEffectiveDbtIntegrationMode(undefined);
      }
    });

    it("stamps the Fusion version a Fusion project reports", () => {
      useMode("fusion");
      mockProjectIntegration.getVersion = jest.fn(() => [2, 0, 9]);
      mockProjectIntegration.getAdapterType = jest.fn(() => "bigquery");
      dbtProject = construct();

      emit(DBTProjectIntegrationAdapterEvents.PROJECT_CONFIG_CHANGED);

      expect(stamped()).toMatchObject({
        dbtVersion: "2.0.9",
        dbtVersionMinor: "2.0",
        dbtFusionVersion: "2.0.9",
        dbtAdapter: "bigquery",
      });
    });

    it("stamps unknown when the integration cannot report the version or adapter", () => {
      useMode("core");
      mockProjectIntegration.getVersion = jest.fn(() => {
        throw new Error("bridge not ready");
      });
      mockProjectIntegration.getAdapterType = jest.fn(() => undefined);
      dbtProject = construct();

      expect(() =>
        emit(DBTProjectIntegrationAdapterEvents.PROJECT_CONFIG_CHANGED),
      ).not.toThrow();

      expect(stamped()).toMatchObject({
        dbtVersion: "unknown",
        dbtVersionMinor: "unknown",
        dbtAdapter: "unknown",
      });
    });

    describe("dbtParser", () => {
      afterEach(() => {
        delete mockProjectIntegration.getParserStatus;
      });

      it.each([
        [{ parser: "v2", v2Requested: true, v2Failed: false }, "v2"],
        [
          {
            parser: "v2",
            v2Requested: true,
            v2Failed: true,
            v2ErrorCodes: "dbt1005",
          },
          "v2",
        ],
        [{ parser: "v1", v2Requested: false, v2Failed: false }, "v1"],
        [
          {
            parser: "v1",
            v2Requested: true,
            v2Unsupported:
              "dbt-core 1.11.15 has no v2 parser (it arrived in dbt-core 1.12)",
            v2Failed: false,
          },
          "v2_unsupported",
        ],
      ])(
        "stamps the parser dbt-integration reports after a rebuild: %o",
        (status, label) => {
          useMode("core");
          mockProjectIntegration.getParserStatus = jest.fn(() => status);
          dbtProject = construct();

          emit(
            DBTProjectIntegrationAdapterEvents.REBUILD_MANIFEST_STATUS_CHANGE,
            { inProgress: false },
          );

          expect(stamped()).toMatchObject({
            dbtParser: label,
            dbtVersion: "1.12.6",
            dbtAdapter: "snowflake",
          });
        },
      );

      it("doesn't stamp while a rebuild is still running", () => {
        useMode("core");
        mockProjectIntegration.getParserStatus = jest.fn(() => ({
          parser: "v2",
          v2Requested: true,
          v2Failed: false,
        }));
        dbtProject = construct();

        emit(
          DBTProjectIntegrationAdapterEvents.REBUILD_MANIFEST_STATUS_CHANGE,
          { inProgress: true },
        );

        expect(stamped()).not.toHaveProperty("dbtParser");
      });

      it("stamps fusion for a Fusion project", () => {
        useMode("fusion");
        mockProjectIntegration.getVersion = jest.fn(() => [2, 0, 9]);
        mockProjectIntegration.getParserStatus = jest.fn(() => ({
          parser: "fusion",
          v2Requested: false,
          v2Failed: false,
        }));
        dbtProject = construct();

        emit(DBTProjectIntegrationAdapterEvents.PROJECT_CONFIG_CHANGED);

        expect(stamped()).toMatchObject({ dbtParser: "fusion" });
      });

      it.each([
        ["core", "unknown"],
        ["fusion", "fusion"],
      ])(
        "stamps by the mode when dbt-integration can't report the parser (%s)",
        (mode, label) => {
          useMode(mode);
          dbtProject = construct();

          emit(DBTProjectIntegrationAdapterEvents.MANIFEST_PARSED, {});

          expect(stamped()).toMatchObject({ dbtParser: label });
        },
      );

      it.each([["core"], ["fusion"]])(
        "stamps unknown when reading the parser throws (%s)",
        (mode) => {
          useMode(mode);
          mockProjectIntegration.getParserStatus = jest.fn(() => {
            throw new Error("bridge not ready");
          });
          dbtProject = construct();

          emit(DBTProjectIntegrationAdapterEvents.PROJECT_CONFIG_CHANGED);

          expect(stamped()).toMatchObject({
            dbtParser: "unknown",
            dbtVersion: "1.12.6",
            dbtAdapter: "snowflake",
          });
        },
      );

      it.each([
        ["core", { parser: "v3" }],
        ["fusion", { parser: "v3" }],
        ["fusion", "v2"],
        ["fusion", {}],
      ])(
        "stamps unknown for a status it can't read (%s, %o)",
        (mode, status) => {
          useMode(mode);
          mockProjectIntegration.getParserStatus = jest.fn(() => status);
          dbtProject = construct();

          emit(DBTProjectIntegrationAdapterEvents.PROJECT_CONFIG_CHANGED);

          expect(stamped()).toMatchObject({ dbtParser: "unknown" });
        },
      );

      it("stamps fusion in fusion mode while no parse has reported a status", () => {
        useMode("fusion");
        mockProjectIntegration.getParserStatus = jest.fn(() => undefined);
        dbtProject = construct();

        emit(DBTProjectIntegrationAdapterEvents.PROJECT_CONFIG_CHANGED);

        expect(stamped()).toMatchObject({ dbtParser: "fusion" });
      });
    });

    it("does not let a telemetry failure stop a parse from being delivered", () => {
      useMode("core");
      dbtProject = construct();
      // Once: the dbt-loom probe sets an attribute later, outside this test.
      mockTelemetry.setTelemetryCustomAttribute.mockImplementationOnce(() => {
        throw new Error("telemetry down");
      });

      expect(() =>
        emit(DBTProjectIntegrationAdapterEvents.MANIFEST_PARSED, {}),
      ).not.toThrow();
      expect(mockManifestChangedEmitter.fire).toHaveBeenCalled();
    });
  });

  describe("project check and error phase", () => {
    const PROFILE =
      "dbt configuration is invalid : Runtime Error Could not find profile named 'analytics'";
    const MISSING_REF =
      "There is a problem in your dbt project. Compilation failed: Model 'orders' depends on a node named 'stg_orderz' which was not found";
    let checkFailed: boolean;
    let projectConfigDiagnostics: object[];
    let rebuildManifestDiagnostics: object[];

    const construct = () =>
      new DBTProject(
        mockPythonEnvironment,
        dbtProjectLogFactory as any,
        mockCommandFactory,
        mockTerminal,
        mockSharedStateService,
        mockTelemetry,
        mockExecutionInfrastructure,
        jest.fn().mockReturnValue(mockProjectIntegration) as any,
        mockAltimate,
        mockValidationProvider,
        mockAltimateAuthService,
        mockRunHistoryService,
        vscode.Uri.file("/test/project"),
        {},
        mockManifestChangedEmitter,
      );

    const emit = (event: string, ...args: unknown[]) => {
      const onCall = mockProjectIntegration.on.mock.calls.find(
        (call: any) => call[0] === event,
      );
      onCall![1](...args);
    };
    const error = (message: string, category: string) => ({
      filePath: "/test/project/dbt_project.yml",
      message,
      severity: "error",
      source: "dbt-project",
      category,
    });
    // The adapter announces a check's outcome as a diagnostics change.
    const failCheck = (message?: string) => {
      checkFailed = true;
      projectConfigDiagnostics = message
        ? [error(message, "project-config")]
        : [];
      emit(DBTProjectIntegrationAdapterEvents.DIAGNOSTICS_CHANGED);
    };
    const passCheck = () => {
      checkFailed = false;
      projectConfigDiagnostics = [];
      emit(DBTProjectIntegrationAdapterEvents.DIAGNOSTICS_CHANGED);
    };
    const parse = (stale?: object) =>
      emit(DBTProjectIntegrationAdapterEvents.MANIFEST_PARSED, { stale });
    const passed = () =>
      mockTelemetry.sendTelemetryEvent.mock.calls.filter(
        (call) => call[0] === "projectCheckPassed",
      );

    beforeEach(() => {
      checkFailed = false;
      projectConfigDiagnostics = [];
      rebuildManifestDiagnostics = [];
      mockProjectIntegration.getDiagnostics = jest.fn(() => ({
        pythonBridgeDiagnostics: [],
        rebuildManifestDiagnostics,
        projectConfigDiagnostics,
      }));
      mockProjectIntegration.isProjectCheckFailed = jest.fn(() => checkFailed);
      mockProjectIntegration.getCloudVariantInfo = jest.fn(() => null);
      mockProjectIntegration.getAdapterType = jest.fn(() => "snowflake");
      mockProjectIntegration.getVersion = jest.fn(() => [1, 10, 0]);
    });

    describe("getErrorPhase", () => {
      it("is startup until the project loads, and recheck after", () => {
        dbtProject = construct();
        expect(dbtProject.getErrorPhase()).toBe("startup");

        parse();

        expect(dbtProject.getErrorPhase()).toBe("recheck");
        failCheck(PROFILE);
        expect(dbtProject.getErrorPhase()).toBe("recheck");
      });

      it("stays startup for a manifest read from disk, even where nothing says the check failed", () => {
        // An older dbt-integration, and a failure that left no diagnostic.
        delete mockProjectIntegration.isProjectCheckFailed;
        dbtProject = construct();
        parse({ manifestPath: "/test/project/target/manifest.json" });

        expect(dbtProject.getErrorPhase()).toBe("startup");
      });

      it("stays startup for a manifest parsed while the check fails", () => {
        dbtProject = construct();
        failCheck();
        parse();

        expect(dbtProject.getErrorPhase()).toBe("startup");
      });

      it("stays startup for a manifest parsed beside a parse error", () => {
        dbtProject = construct();
        rebuildManifestDiagnostics = [error(MISSING_REF, "manifest-rebuild")];
        parse();

        expect(dbtProject.getErrorPhase()).toBe("startup");
      });
    });

    describe("projectCheckPassed", () => {
      it("is sent once when a check that failed at startup passes", () => {
        dbtProject = construct();
        failCheck(PROFILE);
        emit(DBTProjectIntegrationAdapterEvents.PROJECT_CONFIG_CHANGED);
        expect(passed()).toHaveLength(0);

        passCheck();
        emit(DBTProjectIntegrationAdapterEvents.PROJECT_CONFIG_CHANGED);
        passCheck();

        expect(passed()).toEqual([
          [
            "projectCheckPassed",
            {
              errorPhase: "startup",
              errorKind: "profile",
              diagnosticCategory: "project-config",
            },
            { msSinceCheckFailed: expect.any(Number) },
          ],
        ]);
      });

      it("isn't sent for a check that never failed", () => {
        dbtProject = construct();
        emit(DBTProjectIntegrationAdapterEvents.PROJECT_CONFIG_CHANGED);
        passCheck();
        parse();

        expect(passed()).toHaveLength(0);
      });

      it("names a check that fails after the project loaded a recheck", () => {
        dbtProject = construct();
        parse();
        failCheck(PROFILE);
        passCheck();

        expect(passed()[0][1]).toMatchObject({ errorPhase: "recheck" });
      });

      it("follows a check that fails without a diagnostic, after the config refresh", () => {
        dbtProject = construct();
        checkFailed = true;
        emit(DBTProjectIntegrationAdapterEvents.PROJECT_CONFIG_CHANGED);
        checkFailed = false;
        emit(DBTProjectIntegrationAdapterEvents.PROJECT_CONFIG_CHANGED);

        expect(passed()).toHaveLength(1);
        expect(passed()[0][1]).toEqual({
          errorPhase: "startup",
          errorKind: "unknown",
          diagnosticCategory: "unknown",
        });
      });

      it("takes the check's own error over an older parse error", () => {
        dbtProject = construct();
        rebuildManifestDiagnostics = [error(MISSING_REF, "manifest-rebuild")];
        failCheck(PROFILE);
        passCheck();

        expect(passed()[0][1]).toMatchObject({
          errorKind: "profile",
          diagnosticCategory: "project-config",
        });
      });

      it("reads the project-config diagnostics with an older dbt-integration", () => {
        delete mockProjectIntegration.isProjectCheckFailed;
        dbtProject = construct();
        projectConfigDiagnostics = [error(PROFILE, "project-config")];
        emit(DBTProjectIntegrationAdapterEvents.DIAGNOSTICS_CHANGED);
        projectConfigDiagnostics = [];
        emit(DBTProjectIntegrationAdapterEvents.DIAGNOSTICS_CHANGED);

        expect(passed()).toHaveLength(1);
        expect(passed()[0][1]).toMatchObject({ errorKind: "profile" });
      });
    });
  });

  /**
   * `dbtFusionParsed`: a project's first dbt Fusion parse in the window, then
   * each change of outcome, up to a limit.
   */
  describe("dbtFusionParsed", () => {
    let mode: string;
    let target: string;
    let projectRoot: string;
    let roots = 0;
    let checkFailed: boolean;
    let rebuildManifestDiagnostics: object[];

    const construct = () =>
      new DBTProject(
        mockPythonEnvironment,
        dbtProjectLogFactory as any,
        mockCommandFactory,
        mockTerminal,
        mockSharedStateService,
        mockTelemetry,
        mockExecutionInfrastructure,
        jest.fn().mockReturnValue(mockProjectIntegration) as any,
        mockAltimate,
        mockValidationProvider,
        mockAltimateAuthService,
        mockRunHistoryService,
        vscode.Uri.file(projectRoot),
        {},
        mockManifestChangedEmitter,
      );
    const diagnostic = (severity: string, category = "manifest-rebuild") => ({
      filePath: "/home/jane.doe/shop/models/orders.sql",
      message: "Could not read /home/jane.doe/shop/models/orders.sql",
      severity,
      source: "dbt-fusion",
      category,
    });
    const CLEAN: object[] = [];
    const ERRORS = [
      diagnostic("error"),
      diagnostic("error"),
      diagnostic("warning"),
    ];
    const status = (inProgress: boolean) => {
      const onCall = mockProjectIntegration.on.mock.calls.filter(
        (call: any) =>
          call[0] ===
          DBTProjectIntegrationAdapterEvents.REBUILD_MANIFEST_STATUS_CHANGE,
      );
      onCall[onCall.length - 1][1]({ inProgress });
    };
    const writeManifest = (at = Date.now() + 1000) => {
      const manifest = path.join(target, "manifest.json");
      fs.writeFileSync(manifest, "{}");
      fs.utimesSync(manifest, at / 1000, at / 1000);
    };
    // dbt ran to its end: dbt-integration replaces the diagnostics array.
    const finish = (diagnostics: object[], manifest = true) => {
      rebuildManifestDiagnostics = [...diagnostics];
      if (manifest) {
        writeManifest();
      }
      status(false);
    };
    const parse = (diagnostics: object[], manifest = true) => {
      status(true);
      finish(diagnostics, manifest);
    };
    const sent = () =>
      mockTelemetry.sendTelemetryEvent.mock.calls
        .filter((call) => call[0] === "dbtFusionParsed")
        .map((call) => ({ ...call[1], ...call[2] }));
    const outcomes = () => sent().map(({ outcome }) => outcome);

    beforeEach(() => {
      mode = "fusion";
      target = fs.mkdtempSync(path.join(os.tmpdir(), "fusion-parsed-"));
      projectRoot = `/test/fusion-${++roots}`;
      checkFailed = false;
      rebuildManifestDiagnostics = [];
      (vscode.workspace.getConfiguration as any).mockImplementation(() => ({
        get: jest.fn((key: string, fallback?: unknown) =>
          key === "dbtIntegration" ? mode : fallback,
        ),
        update: jest.fn(),
      }));
      mockProjectIntegration.getTargetPath = jest.fn(() => target);
      mockProjectIntegration.isProjectCheckFailed = jest.fn(() => checkFailed);
      mockProjectIntegration.getDiagnostics = jest.fn(() => ({
        pythonBridgeDiagnostics: [],
        rebuildManifestDiagnostics,
        projectConfigDiagnostics: [],
      }));
    });
    afterEach(() => fs.rmSync(target, { recursive: true, force: true }));

    it.each([
      ["clean", CLEAN, { errorCount: 0, warningCount: 0 }],
      [
        "clean",
        [diagnostic("warning"), diagnostic("warning", "dbt-loom")],
        { errorCount: 0, warningCount: 1 },
      ],
      ["errors", ERRORS, { errorCount: 2, warningCount: 1 }],
      [
        "commandFailed",
        [diagnostic("error", "command-execution")],
        { errorCount: 0, warningCount: 0 },
      ],
    ])("is sent for a first parse: %s", (outcome, diagnostics, counts) => {
      dbtProject = construct();
      parse(diagnostics);
      expect(sent()).toEqual([{ outcome, ...counts }]);
    });

    it("isn't clean when no manifest was written: dbt failed without an error it logged", () => {
      writeManifest(Date.now() - 60_000);
      dbtProject = construct();
      parse(CLEAN, false);
      expect(outcomes()).toEqual(["unconfirmed"]);
    });

    it("isn't clean when there is no manifest", () => {
      dbtProject = construct();
      parse(CLEAN, false);
      expect(outcomes()).toEqual(["unconfirmed"]);
    });

    it("is sent again only when the outcome changes", () => {
      dbtProject = construct();
      parse(ERRORS);
      parse(ERRORS);
      parse([diagnostic("error")]);
      parse(CLEAN);
      parse(CLEAN);
      parse(ERRORS);
      expect(outcomes()).toEqual(["errors", "clean", "errors"]);
    });

    it("stops after a limit for a project that flips back and forth", () => {
      dbtProject = construct();
      for (let i = 0; i < 100; i++) {
        parse(i % 2 ? CLEAN : ERRORS);
      }
      expect(sent()).toHaveLength(10);
    });

    it("doesn't start over when the project is registered again", () => {
      dbtProject = construct();
      parse(ERRORS);
      dbtProject.dispose();
      dbtProject = construct();
      parse(ERRORS);
      expect(outcomes()).toEqual(["errors"]);
    });

    it("counts each project on its own", () => {
      dbtProject = construct();
      parse(ERRORS);
      dbtProject.dispose();
      projectRoot = `${projectRoot}-other`;
      dbtProject = construct();
      parse(ERRORS);
      expect(outcomes()).toEqual(["errors", "errors"]);
    });

    it("isn't sent for a first parse that was aborted", () => {
      dbtProject = construct();
      status(true);
      writeManifest();
      status(false);
      expect(sent()).toEqual([]);
    });

    it("sends the newer parse's result once when it supersedes an older one", () => {
      dbtProject = construct();
      status(true);
      status(true);
      // The older one ends first, aborted: the diagnostics stay.
      status(false);
      expect(sent()).toEqual([]);
      finish(ERRORS);
      expect(outcomes()).toEqual(["errors"]);
    });

    it("isn't sent while the project check stands failed", () => {
      dbtProject = construct();
      checkFailed = true;
      parse(CLEAN);
      expect(sent()).toEqual([]);

      checkFailed = false;
      parse(CLEAN);
      expect(outcomes()).toEqual(["clean"]);
    });

    it.each(["core", "corecommand", "cloud"])("isn't sent in %s mode", (m) => {
      mode = m;
      dbtProject = construct();
      parse(ERRORS);
      expect(sent()).toEqual([]);
    });

    it("carries no path or message", () => {
      dbtProject = construct();
      parse(ERRORS);
      expect(sent()).toHaveLength(1);
      expect(JSON.stringify(sent())).not.toMatch(/[\\/]|jane|orders/);
    });

    it("doesn't stop the rebuild status when telemetry fails", () => {
      dbtProject = construct();
      mockTelemetry.sendTelemetryEvent.mockImplementationOnce(() => {
        throw new Error("telemetry down");
      });
      const changed = jest.fn();
      (dbtProject as any)._onRebuildManifestStatusChange.fire = changed;
      status(true);
      expect(() => finish(ERRORS)).not.toThrow();
      expect(changed).toHaveBeenCalledTimes(2);
    });
  });

  describe("checking again after a change outside the project", () => {
    let checkFailed: boolean;
    let rebuildManifestDiagnostics: object[];
    let envChanged: ((folder?: vscode.Uri) => void) | undefined;
    let shellExecutionEnded: ((event: any) => void) | undefined;

    const construct = () =>
      new DBTProject(
        mockPythonEnvironment,
        dbtProjectLogFactory as any,
        mockCommandFactory,
        mockTerminal,
        mockSharedStateService,
        mockTelemetry,
        mockExecutionInfrastructure,
        jest.fn().mockReturnValue(mockProjectIntegration) as any,
        mockAltimate,
        mockValidationProvider,
        mockAltimateAuthService,
        mockRunHistoryService,
        vscode.Uri.file("/test/workspace/project"),
        {},
        mockManifestChangedEmitter,
      );
    // The listeners subscribe once the Python environment is initialized.
    const started = async () => {
      dbtProject = construct();
      await new Promise((resolve) => setImmediate(resolve));
    };
    const ended = (commandLine: string, exitCode: number | undefined) =>
      shellExecutionEnded!({
        exitCode,
        execution: { commandLine: { value: commandLine } },
      });
    const requested = () =>
      mockTelemetry.sendTelemetryEvent.mock.calls
        .filter((call) => call[0] === "projectRecheckRequested")
        .map((call) => (call[1] as { trigger: string }).trigger);
    const requestsCovered = () =>
      mockTelemetry.sendTelemetryEvent.mock.calls
        .filter((call) => call[0] === "projectRecheckRequested")
        .map((call) => (call[2] as { requests: number }).requests);
    // A check runs once its window has passed.
    const windowPassed = () => jest.advanceTimersByTime(RECHECK_WINDOW_MS);

    beforeEach(() => {
      // `started` waits on setImmediate for the listeners to subscribe.
      jest.useFakeTimers({ doNotFake: ["setImmediate", "nextTick"] });
      checkFailed = true;
      rebuildManifestDiagnostics = [];
      envChanged = undefined;
      shellExecutionEnded = undefined;
      mockProjectIntegration.isProjectCheckFailed = jest.fn(() => checkFailed);
      mockProjectIntegration.getDiagnostics = jest.fn(() => ({
        pythonBridgeDiagnostics: [],
        rebuildManifestDiagnostics,
        projectConfigDiagnostics: [],
      }));
      mockProjectIntegration.reparseProject = jest.fn(() => Promise.resolve());
      (mockPythonEnvironment as any).onEnvironmentVariablesChanged = jest.fn(
        (listener: (folder?: vscode.Uri) => void) => {
          envChanged = listener;
          return { dispose: jest.fn() };
        },
      );
      (vscode.window as any).onDidEndTerminalShellExecution = jest.fn(
        (listener: (event: any) => void) => {
          shellExecutionEnded = listener;
          return { dispose: jest.fn() };
        },
      );
    });

    afterEach(() => {
      delete (vscode.window as any).onDidEndTerminalShellExecution;
      jest.useRealTimers();
    });

    it("re-parses a project whose check failed when the environment variables change", async () => {
      await started();
      envChanged!(undefined);
      expect(mockProjectIntegration.reparseProject).not.toHaveBeenCalled();

      windowPassed();
      expect(mockProjectIntegration.reparseProject).toHaveBeenCalledTimes(1);
      expect(requested()).toEqual(["envChange"]);
      expect(requestsCovered()).toEqual([1]);
    });

    it("checks once, restarting dbt once, for a burst of changes in the same second", async () => {
      await started();
      for (let i = 0; i < 20; i++) {
        envChanged!(i % 2 ? undefined : vscode.Uri.file("/test/workspace"));
      }
      ended("pip install dbt-core", 0);
      jest.advanceTimersByTime(RECHECK_WINDOW_MS - 1);
      expect(mockProjectIntegration.reparseProject).not.toHaveBeenCalled();

      jest.advanceTimersByTime(1);
      expect(mockProjectIntegration.reparseProject).toHaveBeenCalledTimes(1);
      expect(requested()).toEqual(["envChange"]);
      expect(requestsCovered()).toEqual([21]);

      // A change after the window has run asks for a new check.
      envChanged!(undefined);
      windowPassed();
      expect(mockProjectIntegration.reparseProject).toHaveBeenCalledTimes(2);
      expect(requestsCovered()).toEqual([21, 1]);
    });

    it("keeps one window open from the first request, whatever arrives later", async () => {
      await started();
      envChanged!(undefined);
      jest.advanceTimersByTime(RECHECK_WINDOW_MS - 1);
      envChanged!(undefined);
      jest.advanceTimersByTime(1);

      expect(mockProjectIntegration.reparseProject).toHaveBeenCalledTimes(1);
      expect(requestsCovered()).toEqual([2]);
    });

    it("skips the check when the project recovered within the window", async () => {
      await started();
      envChanged!(undefined);
      checkFailed = false;
      windowPassed();

      expect(mockProjectIntegration.reparseProject).not.toHaveBeenCalled();
      expect(requested()).toEqual([]);
    });

    it("drops a scheduled check when the project is disposed", async () => {
      await started();
      envChanged!(undefined);
      await dbtProject.dispose();
      windowPassed();

      expect(mockProjectIntegration.reparseProject).not.toHaveBeenCalled();
    });

    it("re-parses for a .env change in the project's own workspace folder only", async () => {
      await started();
      envChanged!(vscode.Uri.file("/elsewhere"));
      windowPassed();
      expect(mockProjectIntegration.reparseProject).not.toHaveBeenCalled();

      envChanged!(vscode.Uri.file("/test/workspace"));
      windowPassed();
      expect(mockProjectIntegration.reparseProject).toHaveBeenCalledTimes(1);
    });

    it("re-parses a project showing a parse error, too", async () => {
      checkFailed = false;
      rebuildManifestDiagnostics = [
        {
          message: "Env var required but not provided: 'DBT_SCHEMA'",
          severity: "error",
          category: "manifest-rebuild",
        },
      ];
      await started();
      envChanged!(undefined);
      windowPassed();

      expect(mockProjectIntegration.reparseProject).toHaveBeenCalledTimes(1);
    });

    it("leaves a healthy project alone", async () => {
      checkFailed = false;
      await started();
      envChanged!(undefined);
      ended("pip install dbt-core", 0);
      windowPassed();

      expect(mockProjectIntegration.reparseProject).not.toHaveBeenCalled();
      expect(requested()).toEqual([]);
    });

    it("re-parses a project whose check failed after a package install in a terminal", async () => {
      await started();
      ended("pip install dbt-core", 0);
      windowPassed();
      // Shell integration couldn't tell how it ended.
      ended("uv add dbt-duckdb", undefined);
      windowPassed();

      expect(mockProjectIntegration.reparseProject).toHaveBeenCalledTimes(2);
      expect(requested()).toEqual(["terminalInstall", "terminalInstall"]);
    });

    it("does nothing after a failed install or another command", async () => {
      await started();
      ended("pip install dbt-cor", 1);
      ended("dbt run", 0);
      windowPassed();

      expect(mockProjectIntegration.reparseProject).not.toHaveBeenCalled();
    });

    it("never throws to the terminal event, whatever it carries", async () => {
      await started();

      expect(() => shellExecutionEnded!({ exitCode: 0 })).not.toThrow();
      windowPassed();
      expect(mockProjectIntegration.reparseProject).not.toHaveBeenCalled();
    });

    describe("with the environment variables it last checked with", () => {
      let environment: Record<string, string>;

      beforeEach(() => {
        environment = { DBT_SCHEMA: "dev" };
        (mockPythonEnvironment as any).getEnvironmentVariables = jest.fn(
          () => ({ ...environment }),
        );
      });

      it("skips a change that leaves every value as it was", async () => {
        await started();
        // The first one is checked: nothing to compare it with yet.
        envChanged!(undefined);
        windowPassed();
        expect(mockProjectIntegration.reparseProject).toHaveBeenCalledTimes(1);

        envChanged!(undefined);
        windowPassed();
        envChanged!(vscode.Uri.file("/test/workspace"));
        windowPassed();

        expect(mockProjectIntegration.reparseProject).toHaveBeenCalledTimes(1);
        expect(requested()).toEqual(["envChange"]);
      });

      it("checks again once a value is changed, added or removed", async () => {
        await started();
        envChanged!(undefined);
        windowPassed();

        environment = { DBT_SCHEMA: "prod" };
        envChanged!(undefined);
        windowPassed();
        environment = { DBT_SCHEMA: "prod", DBT_USER: "me" };
        envChanged!(undefined);
        windowPassed();
        environment = { DBT_USER: "me" };
        envChanged!(undefined);
        windowPassed();

        expect(mockProjectIntegration.reparseProject).toHaveBeenCalledTimes(4);
      });

      it("checks a change made while the project had no error, once it has one", async () => {
        await started();
        envChanged!(undefined);
        windowPassed();

        checkFailed = false;
        environment = { DBT_SCHEMA: "prod" };
        envChanged!(undefined);
        windowPassed();
        checkFailed = true;
        envChanged!(undefined);
        windowPassed();

        expect(mockProjectIntegration.reparseProject).toHaveBeenCalledTimes(2);
      });

      it("checks a value put back after a re-parse by hand failed on another", async () => {
        await started();
        envChanged!(undefined);
        windowPassed();

        environment = { DBT_SCHEMA: "prod" };
        await dbtProject.reparseProject();
        environment = { DBT_SCHEMA: "dev" };
        envChanged!(undefined);
        windowPassed();

        expect(requested()).toEqual(["envChange", "envChange"]);
      });

      it("checks after every package install, whatever the values", async () => {
        await started();
        envChanged!(undefined);
        windowPassed();
        ended("pip install dbt-core", 0);
        windowPassed();

        expect(requested()).toEqual(["envChange", "terminalInstall"]);
      });
    });

    describe("projectCheckFailed", () => {
      const failures = () =>
        mockTelemetry.sendTelemetryEvent.mock.calls
          .filter((call) => call[0] === "projectCheckFailed")
          .map((call) => call[1]);
      const settled = () => new Promise((resolve) => setImmediate(resolve));
      const showError = (message: string) => {
        rebuildManifestDiagnostics = [
          { message, severity: "error", category: "manifest-rebuild" },
        ];
      };

      it("is sent when the project still fails after the check, with what asked for it", async () => {
        await started();
        showError("Env var required but not provided: 'DBT_SCHEMA'");
        envChanged!(undefined);
        windowPassed();
        expect(failures()).toEqual([]);

        await settled();
        expect(failures()).toEqual([
          {
            trigger: "envChange",
            errorPhase: "startup",
            errorKind: "env_var",
            diagnosticCategory: "manifest-rebuild",
          },
        ]);
      });

      it("is sent once per trigger and kind of error", async () => {
        await started();
        showError("Env var required but not provided: 'DBT_SCHEMA'");
        for (let i = 0; i < 3; i++) {
          envChanged!(undefined);
          windowPassed();
          await settled();
        }
        ended("pip install dbt-core", 0);
        windowPassed();
        await settled();
        showError("Could not find profile named 'jaffle'");
        ended("pip install dbt-core", 0);
        windowPassed();
        await settled();

        expect(mockProjectIntegration.reparseProject).toHaveBeenCalledTimes(5);
        expect(
          failures().map((properties: any) => [
            properties.trigger,
            properties.errorKind,
          ]),
        ).toEqual([
          ["envChange", "env_var"],
          ["terminalInstall", "env_var"],
          ["terminalInstall", "profile"],
        ]);
      });

      it("isn't sent when the check passes, and the pass says what asked for it", async () => {
        await started();
        const onDiagnostics = mockProjectIntegration.on.mock.calls.find(
          (call: any) =>
            call[0] === DBTProjectIntegrationAdapterEvents.DIAGNOSTICS_CHANGED,
        )![1] as () => void;
        onDiagnostics();
        mockProjectIntegration.reparseProject = jest.fn(async () => {
          checkFailed = false;
          onDiagnostics();
        });
        envChanged!(undefined);
        windowPassed();
        await settled();

        expect(failures()).toEqual([]);
        expect(
          mockTelemetry.sendTelemetryEvent.mock.calls
            .filter((call) => call[0] === "projectCheckPassed")
            .map((call) => (call[1] as { trigger?: string }).trigger),
        ).toEqual(["envChange"]);
      });
    });

    describe("restart", () => {
      let order: string[];

      beforeEach(() => {
        order = [];
        (mockProjectIntegration as any).restartPythonBridge = jest.fn(() => {
          order.push("restartPythonBridge");
        });
        mockProjectIntegration.initialize = jest.fn(async () => {
          order.push("initialize");
        });
      });

      it("starts a new dbt process, then initializes the project on it", async () => {
        await started();
        await dbtProject.restart("dbtInstall");

        expect(order).toEqual(["restartPythonBridge", "initialize"]);
      });

      it("leaves the running process alone in a plain initialize", async () => {
        await started();
        await dbtProject.initialize();

        expect(order).toEqual(["initialize"]);
      });

      it("only initializes an integration that keeps no process", async () => {
        delete (mockProjectIntegration as any).restartPythonBridge;
        await started();
        await dbtProject.restart("dbtInstall");

        expect(order).toEqual(["initialize"]);
      });

      it("reports a project that still fails afterwards", async () => {
        await started();
        await dbtProject.restart("dbtInstall");

        expect(mockTelemetry.sendTelemetryEvent).toHaveBeenCalledWith(
          "projectCheckFailed",
          expect.objectContaining({ trigger: "dbtInstall" }),
        );
      });
    });

    it("starts without the terminal event in an editor that has none", async () => {
      delete (vscode.window as any).onDidEndTerminalShellExecution;
      await started();
      envChanged!(undefined);
      windowPassed();

      expect(mockProjectIntegration.reparseProject).toHaveBeenCalledTimes(1);
    });
  });
});

describe("DBTProject.getDepsFailure", () => {
  const failure = {
    reason: "Runtime Error Could not connect to hub.getdbt.com",
    exitCode: 2,
    endedAt: 1,
    automatic: true,
  };
  const read = (dbtProjectIntegration: object) =>
    DBTProject.prototype.getDepsFailure.call({
      dbtProjectIntegration,
    } as unknown as DBTProject);

  it("reads how the last dbt deps failed from dbt-integration", () => {
    expect(read({ getDepsFailure: () => failure })).toBe(failure);
    expect(read({ getDepsFailure: () => undefined })).toBeUndefined();
  });

  it("is undefined on a dbt-integration that doesn't keep it", () => {
    expect(read({})).toBeUndefined();
  });
});
