import type { DBTTerminal } from "@altimateai/dbt-integration";
import { env, Memento, Uri, window } from "vscode";
import type { AltimateRequest } from "../altimate";
import type { TelemetryService } from "../telemetry";
import { TelemetryEvents } from "../telemetry/events";
import { secureUrl } from "./dipprSignIn";

const DISMISSAL_MS = 7 * 24 * 60 * 60 * 1000;
const STATUSES = ["not_started", "running", "failed", "migrated"];
const MIGRATE_PATH = "/settings/migrate-to-dippr";

let credentialsGeneration = 0;

// A workspace that moved stays moved; one that has not may move while VS Code is open.
const NOT_MOVED_RECHECK_MS = 5 * 60 * 1000;
let movedAnswer:
  | { account: string; generation: number; moved: boolean; at: number }
  | undefined;

// Called once an account is first known to have moved: SaaS-only state (credits) is dropped then.
const movedListeners: Array<() => void> = [];

/** Runs `fn` whenever the current account becomes known to have moved to Dippr. */
export function onKnownMovedToDippr(fn: () => void): void {
  movedListeners.push(fn);
}

function rememberMoved(account: string, generation: number, moved: boolean) {
  if (generation !== credentialsGeneration) {
    return;
  }
  const known = movedAnswer;
  const sameAccount =
    known?.account === account && known.generation === generation;
  // A lookup that started before the move and answered after it must not undo it.
  if (sameAccount && known.moved && !moved) {
    return;
  }
  movedAnswer = { account, generation, moved, at: Date.now() };
  if (moved && !(sameAccount && known.moved)) {
    for (const fn of movedListeners) {
      try {
        fn();
      } catch {
        // A listener never changes the answer.
      }
    }
  }
}

/** The signed-in Altimate account and the credentials generation it was read under. */
export function altimateAccount(
  request: Pick<AltimateRequest, "getInstanceName" | "getAltimateUrl">,
): { account: string; generation: number } | undefined {
  const instance = request.getInstanceName();
  if (!instance) {
    return undefined;
  }
  return {
    account: `${request.getAltimateUrl()}|${instance}`,
    generation: credentialsGeneration,
  };
}

/** Whether the credentials or the account changed since `before` was read. */
export function altimateAccountChanged(
  request: Pick<AltimateRequest, "getInstanceName" | "getAltimateUrl">,
  before: { account: string; generation: number },
): boolean {
  const now = altimateAccount(request);
  return (
    now?.account !== before.account || now.generation !== before.generation
  );
}

// One tenant-info read at a time per account and credentials generation.
const movedLookups = new Map<string, Promise<boolean>>();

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

/** Bumped by every change of Altimate key, instance or URL. */
export function altimateCredentialsGeneration(): number {
  return credentialsGeneration;
}

/** The last answer read for the current credentials: true only once it said moved. */
export function knownMovedToDippr(): boolean {
  return movedAnswer?.generation === credentialsGeneration && movedAnswer.moved;
}

/**
 * Whether the signed-in Altimate workspace has moved to Dippr (tenant-info `dipprMigrationStatus`
 * is `migrated`). False when there is no tenant or tenant-info cannot be read, so callers keep using
 * the SaaS backend as before.
 */
export async function workspaceMovedToDippr(
  request: AltimateRequest,
  log?: Pick<DBTTerminal, "debug">,
): Promise<boolean> {
  const current = altimateAccount(request);
  if (!current) {
    return false;
  }
  const { account, generation } = current;
  const known = movedAnswer;
  if (
    known?.account === account &&
    known.generation === generation &&
    (known.moved || Date.now() - known.at < NOT_MOVED_RECHECK_MS)
  ) {
    return known.moved;
  }
  const key = `${generation}|${account}`;
  let lookup = movedLookups.get(key);
  if (!lookup) {
    lookup = readMoved(request, current, log).finally(() =>
      movedLookups.delete(key),
    );
    movedLookups.set(key, lookup);
  }
  const moved = await lookup;
  // The answer belongs to the account it was read for: ask again for the one signed in now.
  if (altimateAccountChanged(request, current)) {
    return workspaceMovedToDippr(request, log);
  }
  return moved;
}

async function readMoved(
  request: AltimateRequest,
  { account, generation }: { account: string; generation: number },
  log?: Pick<DBTTerminal, "debug">,
): Promise<boolean> {
  let moved: boolean;
  try {
    const info = await request.fetch<{ dipprMigrationStatus?: unknown }>(
      "auth/tenant-info",
      { method: "GET" },
    );
    moved = info?.dipprMigrationStatus === "migrated";
  } catch (e) {
    log?.debug(
      "dipprMigration",
      `Could not read tenant-info, so this workspace is treated as not moved to Dippr: ${
        e instanceof Error ? e.message : String(e)
      }`,
    );
    return false;
  }
  rememberMoved(account, generation, moved);
  // The notice may have learned meanwhile that it moved: that answer wins.
  const known = movedAnswer;
  return (
    moved ||
    (known?.account === account &&
      known.generation === generation &&
      known.moved)
  );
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
    rememberMoved(`${apiUrl}|${instance}`, generation, status === "migrated");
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
