// Settings that hold credentials. Diagnostics output is meant to be sent to support, so their
// values never appear in it: only whether they are set.
const SECRET_SETTING = /api_?key|key$|secret|token|password/i;

export const REDACTED = "<redacted>";

/** A URL with its username and password removed; any other value as it is. */
function withoutUserinfo(value: unknown): unknown {
  if (typeof value !== "string") {
    return value;
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return value;
  }
  if (!url.username && !url.password) {
    return value;
  }
  url.username = "";
  url.password = "";
  return url.toString();
}

/** The value diagnostics may print for a dbt.* setting. */
export function diagnosticsValue(key: string, value: unknown): unknown {
  if (!SECRET_SETTING.test(key)) {
    return withoutUserinfo(value);
  }
  return value === undefined || value === null || value === ""
    ? value
    : REDACTED;
}
