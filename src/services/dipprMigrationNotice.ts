import { env, Memento, Uri, window } from "vscode";
import { AltimateRequest } from "../altimate";
import type { TelemetryService } from "../telemetry";
import { TelemetryEvents } from "../telemetry/events";
import { secureUrl } from "./dipprSignIn";

const DISMISSAL_MS = 7 * 24 * 60 * 60 * 1000;
const STATUSES = ["not_started", "running", "failed", "migrated"];
const MIGRATE_PATH = "/settings/migrate-to-dippr";

let credentialsGeneration = 0;

export const DIPPR_NOTICE_EVENTS = {
  shown: TelemetryEvents["DipprMigration/NoticeShown"],
  answered: TelemetryEvents["DipprMigration/NoticeAnswered"],
  skipped: TelemetryEvents["DipprMigration/NoticeSkipped"],
} as const;

/** Why a lookup ended without a notice. Telemetry values are only ever these names. */
export type SkipReason =
  | "noTenant"
  | "tenantInfoUnreadable"
  | "offerOff"
  | "alreadyDismissed"
  | "movedSeen"
  | "noFrontendUrl"
  | "roleUnreadable"
  | "accountChanged"
  | "error";

type Status = "not_started" | "running" | "failed" | "migrated";
type Telemetry = Pick<TelemetryService, "sendTelemetryEvent">;

/** Telemetry is best effort: a failure to send never changes what the notice does. */
function send(
  telemetry: Telemetry,
  event: string,
  properties: Record<string, string>,
): void {
  try {
    telemetry.sendTelemetryEvent(event, properties);
  } catch {
    // Ignored on purpose.
  }
}

function answerName(answer: string | undefined, action: string): string {
  if (action && answer === action) {
    return action === "Migrate" ? "migrate" : "viewWorkspaces";
  }
  return answer === "Not now" ? "notNow" : "closed";
}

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
  telemetry: Telemetry,
): Promise<void> {
  let status: Status | undefined;
  let shown = false;
  const skip = (reason: SkipReason) =>
    send(telemetry, DIPPR_NOTICE_EVENTS.skipped, {
      reason,
      ...(status && { migrationStatus: status }),
    });
  try {
    const generation = credentialsGeneration;
    const accountChanged = () => generation !== credentialsGeneration;
    const instance = request.getInstanceName();
    const apiUrl = request.getAltimateUrl();
    if (!instance) {
      return skip("noTenant");
    }
    const info = await request.fetch<{
      dipprMigration?: unknown;
      dipprMigrationStatus?: unknown;
      frontendUrl?: unknown;
    }>("auth/tenant-info", { method: "GET" });
    if (accountChanged()) {
      return skip("accountChanged");
    }
    const rawStatus = info?.dipprMigrationStatus;
    if (
      !info ||
      typeof rawStatus !== "string" ||
      !STATUSES.includes(rawStatus)
    ) {
      return skip("tenantInfoUnreadable");
    }
    status = rawStatus as Status;
    // The offer is an operator flag the move leaves alone: a moved tenant is told so even once it is off.
    if (status !== "migrated" && info.dipprMigration !== "offered") {
      return skip("offerOff");
    }
    const migrateUrl = migrateToDipprUrl(info.frontendUrl);
    if (!migrateUrl) {
      return skip("noFrontendUrl");
    }
    // Each state has its own key, so dismissing the offer does not hide a later state.
    const key = `dipprMigrationDismissed:${apiUrl}|${instance}|${status}`;
    const migrated = status === "migrated";
    const dismissedAt = globalState.get<number>(key);
    if (migrated && dismissedAt !== undefined) {
      return skip("movedSeen");
    }
    if (
      typeof dismissedAt === "number" &&
      Number.isFinite(dismissedAt) &&
      Date.now() - dismissedAt < DISMISSAL_MS
    ) {
      return skip("alreadyDismissed");
    }
    let action = "View Dippr workspaces";
    let message = "This workspace has moved to Dippr";
    const properties: Record<string, string> = {
      notice: migrated ? "moved" : "offered",
      migrationStatus: status,
    };
    if (!migrated) {
      const user = await request.fetch<{ role_title?: unknown }>("users/me");
      if (accountChanged()) {
        return skip("accountChanged");
      }
      // A user without a readable role gets nothing, rather than a guess.
      if (typeof user?.role_title !== "string") {
        return skip("roleUnreadable");
      }
      const isOwner = user.role_title === "Owner";
      properties.isOwner = String(isOwner);
      action = isOwner ? "Migrate" : "";
      message =
        "Your Altimate workspace can move to Dippr." +
        (isOwner ? "" : " Ask your Owner to move this workspace to Dippr.");
    }
    if (accountChanged()) {
      return skip("accountChanged");
    }
    if (migrated) {
      // The moved notice is shown once per account.
      await globalState.update(key, Date.now());
    }
    shown = true;
    send(telemetry, DIPPR_NOTICE_EVENTS.shown, properties);
    const answer = await window.showInformationMessage(
      message,
      ...(action ? [action] : []),
      "Not now",
    );
    const changed = accountChanged();
    send(telemetry, DIPPR_NOTICE_EVENTS.answered, {
      ...properties,
      answer: answerName(answer, action),
      accountChanged: String(changed),
    });
    if (changed) {
      return;
    }
    if (answer === "Not now" && !migrated) {
      await globalState.update(key, Date.now());
    } else if (action && answer === action) {
      await env.openExternal(Uri.parse(migrateUrl));
    }
  } catch {
    // Migration notices must never interfere with startup, including UI/storage failures.
    if (!shown) {
      skip("error");
    }
  }
}
