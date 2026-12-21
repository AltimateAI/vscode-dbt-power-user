import { DBTTerminal, TestMetaData } from "@altimateai/dbt-integration";
import { existsSync, readFileSync } from "fs";
import { inject } from "inversify";
import {
  CancellationToken,
  Range,
  WebviewView,
  WebviewViewResolveContext,
  window,
  workspace,
} from "vscode";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { AltimateRequest } from "../altimate";
import { ConversationProvider } from "../comment_provider/conversationProvider";
import { DBTProjectContainer } from "../dbt_client/dbtProjectContainer";
import { ManifestCacheChangedEvent } from "../dbt_client/event/manifestCacheChangedEvent";
import { AltimateAuthService } from "../services/altimateAuthService";
import { AltimateCodeChatService } from "../services/altimateCodeChatService";
import { ConversationService } from "../services/conversationService";
import { DbtTestService } from "../services/dbtTestService";
import { DocGenService } from "../services/docGenService";
import { QueryManifestService } from "../services/queryManifestService";
import { SharedStateService } from "../services/sharedStateService";
import { UsersService } from "../services/usersService";
import { TelemetryService } from "../telemetry";
import {
  AltimateWebviewProvider,
  HandleCommandProps,
  SharedStateEventEmitterProps,
} from "./altimateWebviewProvider";
import { DbtDocsView } from "./DbtDocsView";
import { DocsGenPanelView } from "./docsEditPanel";

export class NewDocsGenPanel
  extends AltimateWebviewProvider
  implements DocsGenPanelView
{
  public static readonly viewType = "dbtPowerUser.DocsEdit";
  protected viewPath = "/docs-generator";
  protected panelDescription = "Generate documentation for your models";

  public constructor(
    dbtProjectContainer: DBTProjectContainer,
    protected altimateRequest: AltimateRequest,
    telemetry: TelemetryService,
    private docGenService: DocGenService,
    protected emitterService: SharedStateService,
    protected queryManifestService: QueryManifestService,
    @inject("DBTTerminal")
    protected dbtTerminal: DBTTerminal,
    private dbtTestService: DbtTestService,
    protected userService: UsersService,
    private dbtDocsView: DbtDocsView,
    private conversationProvider: ConversationProvider,
    private conversationService: ConversationService,
    protected altimateAuthService: AltimateAuthService,
    altimateCodeChatService: AltimateCodeChatService,
  ) {
    super(
      dbtProjectContainer,
      altimateRequest,
      telemetry,
      emitterService,
      dbtTerminal,
      queryManifestService,
      userService,
      altimateAuthService,
      altimateCodeChatService,
    );
  }

  protected onManifestCacheChanged(event: ManifestCacheChangedEvent): void {
    super.onManifestCacheChanged(event);
  }

  protected onWebviewReady() {
    super.onWebviewReady();
    this.transmitConversationsData();
  }

  private transmitConversationsData() {
    const conversations = this.conversationService.getConversations();
    if (!conversations) {
      return;
    }
    Object.entries(conversations).forEach(([shareId, conversationGroups]) => {
      this.sendResponseToWebview({
        command: "conversations:updates",
        shareId,
        conversationGroups,
      });
    });
  }

  resolveWebview(
    panel: WebviewView,
    context: WebviewViewResolveContext<unknown>,
    token: CancellationToken,
  ): void {
    super.resolveWebviewView(panel, context, token);
  }

  private getDbtTestCode(test: TestMetaData, modelName: string) {
    const { path: testPath, column_name } = test;
    this.dbtTerminal.debug(
      "getDbtTestCode",
      "getting sql and config",
      testPath,
      column_name,
      modelName,
    );

    return {
      sql: testPath?.endsWith(".sql")
        ? readFileSync(testPath, { encoding: "utf-8" })
        : undefined,
      config: this.dbtTestService.getConfigByTest(test, modelName, column_name),
    };
  }

  private async createConversation({
    comment,
    ...params
  }: {
    meta?: Record<string, unknown>;
    comment?: string;
  }) {
    if (!window.activeTextEditor?.document.uri) {
      throw new Error("Invalid file");
    }
    if (!comment) {
      throw new Error("Invalid comment");
    }

    const result = await this.conversationProvider.saveConversation(
      comment as string,
      window.activeTextEditor.document.uri,

      params.meta,
      new Range(0, 0, 0, 0),
      "documentation-editor",
    );
    if (!result?.shareId) {
      return;
    }
    return {
      [result.shareId]:
        await this.conversationService.loadConversationsByShareId(
          result.shareId,
        ),
    };
  }

  async handleCommand(message: HandleCommandProps): Promise<void> {
    const { command, syncRequestId, ...args } = message;

    switch (command) {
      case "refetchConversations":
        this.emitterService.fire({ command, payload: args });
        break;
      case "createConversation":
        this.handleSyncRequestFromWebview(
          syncRequestId,
          async () => {
            return this.createConversation(args);
          },
          command,
        );
        break;
      case "getTestCode":
        this.handleSyncRequestFromWebview(
          syncRequestId,
          async () => {
            return this.getDbtTestCode(
              args.test as TestMetaData,
              args.model as string,
            );
          },
          command,
        );
        break;

      case "getUnitTestCode":
        this.handleSyncRequestFromWebview(
          syncRequestId,
          async () => {
            const filePath = args.path as string | undefined;
            const testName = args.name as string | undefined;
            if (!filePath || !existsSync(filePath)) {
              return { error: "Unit test file not found" };
            }
            const raw = readFileSync(filePath, { encoding: "utf-8" });
            if (!testName) {
              return { yaml: raw };
            }
            try {
              const parsed = parseYaml(raw) as Record<string, any>;
              const unitTests: any[] = parsed?.unit_tests ?? [];
              const match = unitTests.find((t: any) => t.name === testName);
              return { yaml: match ? stringifyYaml(match) : raw };
            } catch {
              return { yaml: raw };
            }
          },
          command,
        );
        break;

      case "getDistinctColumnValues":
        this.handleSyncRequestFromWebview(
          syncRequestId,
          async () => {
            const result = await this.queryManifestService
              .getProject()
              ?.getColumnValues(args.model as string, args.column as string);
            return result;
          },
          command,
          true,
        );

        break;

      case "getCurrentModelDocumentation": {
        if (!this._panel) {
          return;
        }

        const { documentation, message: missingDocumentationMessage } =
          await this.docGenService.getUncompiledDocumentationForCurrentActiveFile();
        this.sendResponseToWebview({
          command: "renderDocumentation",
          docs: documentation,
          missingDocumentationMessage,
          tests: await this.dbtTestService.getTestsForCurrentModel(),
          unitTests: await this.dbtTestService.getUnitTestsForCurrentModel(),
          project: this.queryManifestService.getProject()?.getProjectName(),
          collaborationEnabled: workspace
            .getConfiguration("dbt")
            .get<boolean>("enableCollaboration", false),
        });
        break;
      }

      case "getColumnsOfSources":
        this.handleSyncRequestFromWebview(
          syncRequestId,
          async () => {
            const columnsFromSources = await this.queryManifestService
              .getProject()
              ?.getColumnsOfSource(args.source as string, args.table as string);
            return {
              columns: columnsFromSources
                ? columnsFromSources.map((c) => c.column)
                : [],
            };
          },
          command,
          true,
        );
        break;

      case "getColumnsOfModel":
        this.handleSyncRequestFromWebview(
          syncRequestId,
          async () => {
            const columns = await this.queryManifestService
              .getProject()
              ?.getColumnsOfModel(args.model as string);
            return {
              columns: columns ? columns.map((c) => c.column) : [],
            };
          },
          command,
          true,
        );
        break;

      case "getSourcesInProject":
        this.handleSyncRequestFromWebview(
          syncRequestId,
          async () => {
            const sources = this.queryManifestService.getSourcesInProject(
              window.activeTextEditor?.document.uri,
            );

            return {
              sources,
            };
          },
          command,
          true,
        );
        break;

      case "getModelsInProject":
        this.handleSyncRequestFromWebview(
          syncRequestId,
          async () => {
            const models = this.queryManifestService.getModelsInProject(
              window.activeTextEditor?.document.uri,
            );

            return {
              models,
            };
          },
          command,
        );
        break;

      case "showRegenerateQuickPick":
        this.handleSyncRequestFromWebview(
          syncRequestId,
          async () => {
            const { entityName, entityType } = args as {
              entityName: string;
              entityType: string;
            };
            const REGEN_OPTIONS = [
              {
                label: "Regenerate",
                instruction: "Regenerate the description",
              },
              { label: "Make it shorter", instruction: "Make it shorter" },
              { label: "Make it longer", instruction: "Make it longer" },
              { label: "Make it fun", instruction: "Make it fun" },
              {
                label: "Generate for business user",
                instruction: "Generate for business user",
              },
            ];
            const picked = await window.showQuickPick(
              REGEN_OPTIONS.map((o) => o.label),
              {
                placeHolder: `How would you like to regenerate documentation for ${entityType} "${entityName}"?`,
                title: "Regenerate Documentation",
              },
            );
            if (!picked) {
              return null;
            }
            return {
              instruction: REGEN_OPTIONS.find((o) => o.label === picked)!
                .instruction,
            };
          },
          command,
        );
        break;

      case "openAltimateCodeChatForDocReview": {
        // Sent when generating docs fails, not by a click, so ask before
        // opening the chat: opening it can install Altimate Code.
        const clicked = await window.showErrorMessage(
          "Could not generate documentation.",
          "Fix with Altimate Code",
        );
        if (clicked !== "Fix with Altimate Code") {
          break;
        }
        await this.altimateCodeChatService.openChat({
          initialMessage: args.initialMessage as string,
          title: args.title as string,
          beside: true,
        });
        break;
      }

      case "openAltimateCodeChatForUnitTest":
      case "openAltimateCodeChatForCustomTest":
        await this.altimateCodeChatService.openChat({
          initialMessage: args.initialMessage as string,
          title: args.title as string,
          beside: true,
        });
        break;

      default:
        super.handleCommand(message);
        break;
    }
  }

  protected async onEvent({ command, payload }: SharedStateEventEmitterProps) {
    switch (command) {
      case "viewConversation":
        this.sendResponseToWebview({ command, ...payload });
        break;
      case "conversations:updates":
        this.sendResponseToWebview({ command, ...payload });
        break;
      case "docgen:insert":
      case "testgen:insert":
        this.sendResponseToWebview({
          command,
          ...payload,
        });
        break;
      default:
        break;
    }
  }
}
