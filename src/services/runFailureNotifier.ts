import { Disposable, window, workspace } from "vscode";
import { TelemetryService } from "../telemetry";
import { TelemetryEvents } from "../telemetry/events";
import { AltimateCodeChatService } from "./altimateCodeChatService";
import {
  buildCommandErrorPrompt,
  buildRunFailurePrompt,
} from "./chatPromptBuilders";
import {
  CommandFailedEvent,
  RunHistoryService,
  RunResultsEventData,
} from "./runHistoryService";

const FIX_WITH_ALTIMATE_CODE = "Fix with Altimate Code";

/**
 * Shows an error notification with a "Fix with Altimate Code" action when a
 * dbt command fails. `dbt.enableFailureNotifications` is read on every event,
 * so changing it takes effect without a reload.
 */
export class RunFailureNotifier implements Disposable {
  private disposables: Disposable[] = [];

  constructor(
    private runHistoryService: RunHistoryService,
    private altimateCodeChatService: AltimateCodeChatService,
    private telemetry: TelemetryService,
  ) {
    this.disposables.push(
      this.runHistoryService.onHistoryChanged((entry) =>
        this.onHistoryChanged(entry),
      ),
      this.runHistoryService.onCommandFailed((event) =>
        this.onCommandFailed(event),
      ),
    );
  }

  private notificationsEnabled(): boolean {
    return (
      workspace
        .getConfiguration("dbt")
        .get<boolean>("enableFailureNotifications") !== false
    );
  }

  /** A run/build/test finished with failed resources in run_results.json. */
  private async onHistoryChanged(entry: RunResultsEventData | undefined) {
    if (!entry || !this.notificationsEnabled()) {
      return;
    }
    const failed = entry.results.filter((r) => r.status === "error");
    if (failed.length === 0) {
      return;
    }
    const label =
      failed.length === 1
        ? `\`${failed[0].name}\` failed`
        : `${failed.length} failures in \`${entry.command}\``;
    const clicked = await window.showErrorMessage(
      `dbt: ${label}`,
      FIX_WITH_ALTIMATE_CODE,
    );
    if (clicked !== FIX_WITH_ALTIMATE_CODE) {
      return;
    }
    this.telemetry.sendTelemetryEvent(
      TelemetryEvents["AltimateCode/RunFailureClick"],
      {
        command: entry.command,
        modelName: failed.length === 1 ? failed[0].name : "",
      },
      { failedCount: failed.length },
    );
    await this.altimateCodeChatService.openChat({
      initialMessage: buildRunFailurePrompt(entry, failed),
      title: `Fix: ${entry.command}`,
      beside: true,
    });
  }

  /** dbt exited before writing run_results.json (compile or parse error). */
  private async onCommandFailed({ command, error }: CommandFailedEvent) {
    if (!this.notificationsEnabled()) {
      return;
    }
    const clicked = await window.showErrorMessage(
      `dbt command failed: ${command}`,
      FIX_WITH_ALTIMATE_CODE,
    );
    if (clicked !== FIX_WITH_ALTIMATE_CODE) {
      return;
    }
    this.telemetry.sendTelemetryEvent(
      TelemetryEvents["AltimateCode/CommandFailureClick"],
      { command },
    );
    await this.altimateCodeChatService.openChat({
      initialMessage: buildCommandErrorPrompt(command, error),
      title: `Fix: ${command}`,
      beside: true,
    });
  }

  dispose() {
    while (this.disposables.length) {
      this.disposables.pop()?.dispose();
    }
  }
}
