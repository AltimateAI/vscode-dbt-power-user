// A minimal Connect protocol client (https://connectrpc.com/docs/protocol) for Dippr's gateway RPCs:
// JSON unary calls with a bearer token. It covers only what the extension
// calls, so it does not need @connectrpc/connect and generated code.

/** A Connect error: its code (canonical snake_case, as on the wire) and Dippr's message. */
export class ConnectError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "ConnectError";
  }
}

// The code a non-Connect HTTP answer stands for: the Connect spec's HTTP-to-code table, except 429.
// The spec maps 429 to unavailable, but a bare 429 in front of Dippr's gateway (its rate limiter or
// a proxy's) means "too many requests": resource_exhausted, which the docs flow waits out and
// retries instead of failing. A Connect error body, when there is one, still decides the code.
const HTTP_CODES: Record<number, string> = {
  400: "internal",
  401: "unauthenticated",
  403: "permission_denied",
  404: "unimplemented",
  429: "resource_exhausted",
  502: "unavailable",
  503: "unavailable",
  504: "unavailable",
};

export type ConnectCall = {
  /** The service's origin, such as https://acme.app.example.com. */
  origin: string;
  /** "/package.Service/Method". */
  procedure: string;
  token: string;
  timeoutMs: number;
  fetchFn?: typeof fetch;
};

const record = (v: unknown): Record<string, unknown> | undefined =>
  v && typeof v === "object" && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : undefined;

/** A Connect error object ({code, message}) as a ConnectError; undefined when it is not one. */
function errorFrom(v: unknown): ConnectError | undefined {
  const e = record(v);
  if (typeof e?.code !== "string") {
    return undefined;
  }
  return new ConnectError(
    e.code,
    typeof e.message === "string" ? e.message : "",
  );
}

/** A failed HTTP answer: its Connect error body, else the code its status stands for. */
async function httpError(resp: Response): Promise<ConnectError> {
  let body: unknown;
  try {
    body = JSON.parse(await resp.text());
  } catch {
    body = undefined;
  }
  return (
    errorFrom(body) ??
    new ConnectError(
      HTTP_CODES[resp.status] ?? "unknown",
      `HTTP ${resp.status}`,
    )
  );
}

function post(
  call: ConnectCall,
  contentType: string,
  body: string | Uint8Array,
) {
  const fetchFn = call.fetchFn ?? fetch;
  return fetchFn(new URL(call.procedure, call.origin), {
    method: "POST",
    headers: {
      "Content-Type": contentType,
      "Connect-Protocol-Version": "1",
      "Connect-Timeout-Ms": String(call.timeoutMs),
      Authorization: `Bearer ${call.token}`,
    },
    body,
    signal: AbortSignal.timeout(call.timeoutMs),
  });
}

/** A unary call with the JSON codec. */
export async function connectUnary<Res>(
  call: ConnectCall,
  request: unknown,
): Promise<Res> {
  const resp = await post(call, "application/json", JSON.stringify(request));
  if (!resp.ok) {
    throw await httpError(resp);
  }
  return (await resp.json()) as Res;
}
