import { afterEach, beforeEach, describe, expect, it } from "@jest/globals";
import { window, workspace, WorkspaceConfiguration } from "vscode";
import { AltimateCodeChatService } from "../../services/altimateCodeChatService";
import { RunFailureNotifier } from "../../services/runFailureNotifier";
import { RunHistoryService } from "../../services/runHistoryService";
import { TelemetryService } from "../../telemetry";
import { TelemetryEvents } from "../../telemetry/events";
import { createEntry, createResult } from "../fixtures/runHistory";

const FIX = "Fix with Altimate Code";

/** The notifier's handlers are async; let their awaits settle. */
const flush = () => new Promise((resolve) => setImmediate(resolve));

describe("RunFailureNotifier", () => {
  let getConfiguration: jest.SpiedFunction<typeof workspace.getConfiguration>;
  let setting: boolean | undefined;
  let runHistoryService: RunHistoryService;
  let chatService: { openChat: jest.Mock };
  let telemetry: { sendTelemetryEvent: jest.Mock };
  let notifier: RunFailureNotifier;
  let showErrorMessage: jest.Mock;

  const failedEntry = (id = "inv-1") =>
    createEntry({
      id,
      command: "dbt run --select my_model",
      results: [
        createResult({ name: "my_model", status: "error", message: "boom" }),
        createResult({ name: "ok_model", status: "success" }),
      ],
    });

  beforeEach(() => {
    setting = undefined;
    getConfiguration = jest
      .spyOn(workspace, "getConfiguration")
      .mockReturnValue({
        get: (key: string) =>
          key === "enableFailureNotifications" ? setting : undefined,
      } as unknown as WorkspaceConfiguration);
    showErrorMessage = window.showErrorMessage as unknown as jest.Mock;
    showErrorMessage.mockReset();
    showErrorMessage.mockResolvedValue(undefined);

    runHistoryService = new RunHistoryService();
    chatService = { openChat: jest.fn() };
    telemetry = { sendTelemetryEvent: jest.fn() };
    notifier = new RunFailureNotifier(
      runHistoryService,
      chatService as unknown as AltimateCodeChatService,
      telemetry as unknown as TelemetryService,
    );
  });

  afterEach(() => {
    notifier.dispose();
    runHistoryService.dispose();
    getConfiguration.mockRestore();
  });

  describe("run failures (run_results.json)", () => {
    it("shows the notification when the setting is unset", async () => {
      runHistoryService.addEntry(failedEntry());
      await flush();
      expect(showErrorMessage).toHaveBeenCalledWith(
        "dbt: `my_model` failed",
        FIX,
      );
    });

    it("shows the notification when the setting is true", async () => {
      setting = true;
      runHistoryService.addEntry(failedEntry());
      await flush();
      expect(showErrorMessage).toHaveBeenCalledTimes(1);
    });

    it("shows no notification when the setting is false", async () => {
      setting = false;
      runHistoryService.addEntry(failedEntry());
      await flush();
      expect(showErrorMessage).not.toHaveBeenCalled();
    });

    it("still records the failure in Run History when the setting is false", async () => {
      setting = false;
      runHistoryService.addEntry(failedEntry());
      await flush();
      expect(runHistoryService.entries).toHaveLength(1);
      expect(runHistoryService.entries[0].results[0].status).toBe("error");
    });

    it("counts failures when more than one resource failed", async () => {
      runHistoryService.addEntry(
        createEntry({
          command: "dbt build",
          results: [
            createResult({ name: "a", status: "error" }),
            createResult({ name: "b", status: "error" }),
          ],
        }),
      );
      await flush();
      expect(showErrorMessage).toHaveBeenCalledWith(
        "dbt: 2 failures in `dbt build`",
        FIX,
      );
    });

    it("shows nothing for a successful run or a cleared history", async () => {
      runHistoryService.addEntry(createEntry({ command: "dbt run" }));
      runHistoryService.clear();
      await flush();
      expect(showErrorMessage).not.toHaveBeenCalled();
    });

    it("opens Altimate Code and sends telemetry on click", async () => {
      showErrorMessage.mockResolvedValue(FIX);
      runHistoryService.addEntry(failedEntry());
      await flush();
      expect(telemetry.sendTelemetryEvent).toHaveBeenCalledWith(
        TelemetryEvents["AltimateCode/RunFailureClick"],
        { command: "dbt run --select my_model", modelName: "my_model" },
        { failedCount: 1 },
      );
      expect(chatService.openChat).toHaveBeenCalledWith(
        expect.objectContaining({
          title: "Fix: dbt run --select my_model",
          beside: true,
        }),
      );
      const { initialMessage } = chatService.openChat.mock.calls[0][0];
      expect(initialMessage).toContain("dbt run --select my_model");
      expect(initialMessage).toContain("`my_model`: boom");
      expect(initialMessage).toContain("**Errors (1):**");
      expect(initialMessage).not.toContain("ok_model");
    });
  });

  describe("command failures (no run_results.json)", () => {
    it("shows the notification when the setting is unset", async () => {
      runHistoryService.notifyCommandFailed("dbt run", "parse error");
      await flush();
      expect(showErrorMessage).toHaveBeenCalledWith(
        "dbt command failed: dbt run",
        FIX,
      );
    });

    it("shows no notification when the setting is false", async () => {
      setting = false;
      runHistoryService.notifyCommandFailed("dbt run", "parse error");
      await flush();
      expect(showErrorMessage).not.toHaveBeenCalled();
    });

    it("opens Altimate Code and sends telemetry on click", async () => {
      showErrorMessage.mockResolvedValue(FIX);
      runHistoryService.notifyCommandFailed("dbt run", "parse error");
      await flush();
      expect(telemetry.sendTelemetryEvent).toHaveBeenCalledWith(
        TelemetryEvents["AltimateCode/CommandFailureClick"],
        { command: "dbt run" },
      );
      expect(chatService.openChat).toHaveBeenCalledWith(
        expect.objectContaining({ title: "Fix: dbt run", beside: true }),
      );
      const { initialMessage } = chatService.openChat.mock.calls[0][0];
      expect(initialMessage).toContain("dbt command `dbt run` failed");
      expect(initialMessage).toContain("parse error");
    });

    it("does nothing when the notification is dismissed", async () => {
      runHistoryService.notifyCommandFailed("dbt run", "parse error");
      await flush();
      expect(telemetry.sendTelemetryEvent).not.toHaveBeenCalled();
      expect(chatService.openChat).not.toHaveBeenCalled();
    });
  });

  it("follows a setting change without re-creating the notifier", async () => {
    setting = false;
    runHistoryService.addEntry(failedEntry("inv-1"));
    runHistoryService.notifyCommandFailed("dbt run", "parse error");
    await flush();
    expect(showErrorMessage).not.toHaveBeenCalled();

    setting = true;
    runHistoryService.addEntry(failedEntry("inv-2"));
    runHistoryService.notifyCommandFailed("dbt run", "parse error");
    await flush();
    expect(showErrorMessage).toHaveBeenCalledTimes(2);
  });

  it("stops listening after dispose", async () => {
    notifier.dispose();
    runHistoryService.addEntry(failedEntry());
    runHistoryService.notifyCommandFailed("dbt run", "parse error");
    await flush();
    expect(showErrorMessage).not.toHaveBeenCalled();
  });
});
