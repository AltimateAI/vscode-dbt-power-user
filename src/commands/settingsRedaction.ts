// Settings that hold credentials. Diagnostics output is meant to be sent to support, so their
// values never appear in it: only whether they are set.
const SECRET_SETTING = /api_?key|key$|secret|token|password/i;

export const REDACTED = "<redacted>";

/** The value diagnostics may print for a dbt.* setting. */
export function diagnosticsValue(key: string, value: unknown): unknown {
  if (!SECRET_SETTING.test(key)) {
    return value;
  }
  return value === undefined || value === null || value === ""
    ? value
    : REDACTED;
}
