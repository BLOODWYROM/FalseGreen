// Only application-defined labels may cross the provider/runner boundary. Never use
// an exception's message, cause or stack: even JSON syntax errors can quote input.
const providerCodes = [
  "invalid_api_key", "authentication_error", "invalid_request_error", "invalid_value",
  "model_not_found", "model_decommissioned", "unsupported_parameter", "context_length_exceeded",
  "json_validate_failed", "rate_limit_exceeded", "insufficient_quota", "server_error",
] as const;

type Code = typeof providerCodes[number] | "unknown" | "request_failed" | "timeout"
  | "invalid_provider_json" | "invalid_json" | "empty" | "truncated" | "refused"
  | "invalid_response" | "invalid_selection" | "invalid_proposal" | "invalid_context"
  | "invalid_settings" | "budget_exhausted" | "read_failed" | "write_failed" | "failed";
type Stage = "provider_http" | "provider_transport" | "model_response" | "scout_selection"
  | "reviewer_proposal" | "checkpoint" | "workflow" | "configuration" | "input";

export class Diagnostic extends Error {
  readonly detail: string;
  agent?: "scout" | "reviewer";

  constructor(stage: Stage, code: Code, status?: number) {
    const detail = `stage=${stage} code=${code}` + (status === undefined ? "" : ` status=${status}`);
    super(detail);
    this.detail = detail;
  }
}

export async function httpFailure(response: Response): Promise<Diagnostic> {
  // Discard the whole error envelope except exact matches from our own vocabulary.
  let code: Code = "unknown";
  try {
    const { error } = await response.json();
    code = providerCodes.find(value => value === error?.code)
      ?? providerCodes.find(value => value === error?.type) ?? "unknown";
  } catch {
    // An HTML or malformed error body is still an HTTP failure.
  }
  return new Diagnostic("provider_http", code, response.status);
}
