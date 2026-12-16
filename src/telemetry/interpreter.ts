import { createHmac, randomBytes } from "crypto";
import type { Memento } from "vscode";
import { DBT_ENVIRONMENT_UNKNOWN } from "./events";

/** globalState key: the random salt of `interpreterId`, created once per install. */
export const INTERPRETER_SALT_KEY = "dbtPowerUser.interpreterSalt";

const SALT = /^[0-9a-f]{64}$/;
const ID_LENGTH = 16;

/** The install's salt, created and saved on first use. */
export function interpreterSalt(globalState: Memento): string {
  const saved = globalState.get<unknown>(INTERPRETER_SALT_KEY);
  if (typeof saved === "string" && SALT.test(saved)) {
    return saved;
  }
  const salt = randomBytes(32).toString("hex");
  // Not awaited: a salt that can't be saved still serves this window.
  globalState.update(INTERPRETER_SALT_KEY, salt).then(undefined, () => {});
  return salt;
}

/**
 * Tells one interpreter from another on this install without saying which it
 * is: a keyed hash of its path. The salt never leaves the machine, so the
 * path can't be found by hashing the usual ones.
 */
export function interpreterId(interpreterPath: string, salt: string): string {
  return createHmac("sha256", salt)
    .update(interpreterPath)
    .digest("hex")
    .slice(0, ID_LENGTH);
}

/** `major.minor` of a Python version such as "3.12.1.final.0", else unknown. */
export function pythonMinorVersion(version: string | undefined): string {
  return (
    /^\d{1,2}\.\d{1,3}(?=\.|$)/.exec(version ?? "")?.[0] ??
    DBT_ENVIRONMENT_UNKNOWN
  );
}
