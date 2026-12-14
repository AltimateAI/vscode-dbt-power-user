import { env, Memento, Uri, window } from "vscode";
import { AltimateRequest } from "../altimate";

const DISMISSAL_MS = 7 * 24 * 60 * 60 * 1000;

/** Best-effort startup notice; neither the request nor the prompt blocks activation. */
export async function showDipprMigrationNotice(
  request: AltimateRequest,
  globalState: Memento,
): Promise<void> {
  try {
    const instance = request.getInstanceName();
    const apiUrl = request.getAltimateUrl();
    if (!instance) {
      return;
    }
    const key = `dipprMigrationDismissed:${apiUrl}|${instance}`;
    const info = await request.fetch<{
      dipprMigration?: unknown;
      dipprMigrationStatus?: unknown;
      frontendUrl?: unknown;
    }>("auth/tenant-info", { method: "GET" });
    if (!info || info.dipprMigration !== "offered") {
      return;
    }
    const status =
      info.dipprMigrationStatus === undefined
        ? "not_started"
        : info.dipprMigrationStatus;
    if (
      typeof status !== "string" ||
      !["not_started", "running", "failed", "migrated"].includes(status) ||
      typeof info.frontendUrl !== "string"
    ) {
      return;
    }
    const url = new URL(info.frontendUrl);
    if (!["https:", "http:"].includes(url.protocol)) {
      return;
    }
    const migrateUrl = `${info.frontendUrl.replace(/\/+$/, "")}/settings/migrate-to-dippr`;
    const dismissedAt = globalState.get<number>(key);
    if (
      typeof dismissedAt === "number" &&
      Number.isFinite(dismissedAt) &&
      Date.now() - dismissedAt < DISMISSAL_MS
    ) {
      return;
    }
    const migrated = status === "migrated";
    const isOwner =
      !migrated &&
      (await request.fetch<{ role_title?: string }>("users/me"))?.role_title ===
        "Owner";
    // The account may have changed while the requests were in flight.
    if (
      request.getInstanceName() !== instance ||
      request.getAltimateUrl() !== apiUrl
    ) {
      return;
    }
    const action = migrated ? "View Dippr workspaces" : "Migrate";
    const message = migrated
      ? "This workspace has moved to Dippr"
      : "Your Altimate workspace can move to Dippr." +
        (isOwner ? "" : " Ask your Owner to move this workspace to Dippr.");
    const answer = await window.showInformationMessage(
      message,
      ...(migrated || isOwner ? [action] : []),
      "Not now",
    );
    if (answer === "Not now") {
      await globalState.update(key, Date.now());
    } else if (answer === action && (migrated || isOwner)) {
      await env.openExternal(Uri.parse(migrateUrl));
    }
  } catch {
    // Migration notices must never interfere with startup, including UI/storage failures.
  }
}
