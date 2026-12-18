import { env, Memento, Uri, window } from "vscode";
import { AltimateRequest } from "../altimate";
import { secureUrl } from "./dipprSignIn";

const DISMISSAL_MS = 7 * 24 * 60 * 60 * 1000;
const STATUSES = ["not_started", "running", "failed", "migrated"];
const MIGRATE_PATH = "/settings/migrate-to-dippr";

let credentialsGeneration = 0;

/**
 * Records a change of Altimate key, instance or URL (sign-out included). A notice
 * started before the change shows nothing, and a prompt already open does nothing.
 */
export function noteAltimateCredentialsChanged(): void {
  credentialsGeneration++;
}

/** The migrate page on the tenant's frontend: https (http only on loopback), no userinfo. */
export function migrateToDipprUrl(frontendUrl: unknown): string | undefined {
  if (typeof frontendUrl !== "string") {
    return undefined;
  }
  let url: URL;
  try {
    url = new URL(frontendUrl.trim());
  } catch {
    return undefined;
  }
  if (!secureUrl(url) || url.username || url.password) {
    return undefined;
  }
  url.pathname = MIGRATE_PATH;
  url.search = "";
  url.hash = "";
  return url.href;
}

/** Best-effort startup notice; neither the request nor the prompt blocks activation. */
export async function showDipprMigrationNotice(
  request: AltimateRequest,
  globalState: Memento,
): Promise<void> {
  try {
    const generation = credentialsGeneration;
    const accountChanged = () => generation !== credentialsGeneration;
    const instance = request.getInstanceName();
    const apiUrl = request.getAltimateUrl();
    if (!instance) {
      return;
    }
    const info = await request.fetch<{
      dipprMigration?: unknown;
      dipprMigrationStatus?: unknown;
      frontendUrl?: unknown;
    }>("auth/tenant-info", { method: "GET" });
    if (accountChanged() || !info) {
      return;
    }
    const status = info.dipprMigrationStatus;
    if (typeof status !== "string" || !STATUSES.includes(status)) {
      return;
    }
    // The offer is an operator flag the move leaves alone: a moved tenant is told so even once it is off.
    if (status !== "migrated" && info.dipprMigration !== "offered") {
      return;
    }
    const migrateUrl = migrateToDipprUrl(info.frontendUrl);
    if (!migrateUrl) {
      return;
    }
    // Each state has its own key, so dismissing the offer does not hide a later state.
    const key = `dipprMigrationDismissed:${apiUrl}|${instance}|${status}`;
    const migrated = status === "migrated";
    const dismissedAt = globalState.get<number>(key);
    if (migrated && dismissedAt !== undefined) {
      return;
    }
    if (
      typeof dismissedAt === "number" &&
      Number.isFinite(dismissedAt) &&
      Date.now() - dismissedAt < DISMISSAL_MS
    ) {
      return;
    }
    let action = "View Dippr workspaces";
    let message = "This workspace has moved to Dippr";
    if (!migrated) {
      const user = await request.fetch<{ role_title?: unknown }>("users/me");
      // A user without a readable role gets nothing, rather than a guess.
      if (typeof user?.role_title !== "string") {
        return;
      }
      const isOwner = user.role_title === "Owner";
      action = isOwner ? "Migrate" : "";
      message =
        "Your Altimate workspace can move to Dippr." +
        (isOwner ? "" : " Ask your Owner to move this workspace to Dippr.");
    }
    if (accountChanged()) {
      return;
    }
    if (migrated) {
      // The moved notice is shown once per account.
      await globalState.update(key, Date.now());
    }
    const answer = await window.showInformationMessage(
      message,
      ...(action ? [action] : []),
      "Not now",
    );
    if (accountChanged()) {
      return;
    }
    if (answer === "Not now" && !migrated) {
      await globalState.update(key, Date.now());
    } else if (action && answer === action) {
      await env.openExternal(Uri.parse(migrateUrl));
    }
  } catch {
    // Migration notices must never interfere with startup, including UI/storage failures.
  }
}
