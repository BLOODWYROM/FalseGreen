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

export type ProposalIssue = "unsupported_function" | "not_object" | "invalid_kind"
  | "missing_inputs" | "missing_expected" | "missing_reason" | "unexpected_fields"
  | "invalid_reason" | "inputs_not_array" | "input_count" | "target_path" | "test_path"
  | "selection_expected" | "retry_limit" | "outcome_name" | "retries_used" | "retry_expected"
  | "timeout_limit" | "remaining_seconds" | "timeout_expected" | "missing_review" | "noncanonical_review";

export class Diagnostic extends Error {
  readonly detail: string;
  readonly retryableJson: boolean;
  agent?: "scout" | "reviewer";

  constructor(stage: Stage, code: Code, status?: number, issue?: ProposalIssue) {
    const detail = `stage=${stage} code=${code}` + (status === undefined ? "" : ` status=${status}`)
      + (issue === undefined ? "" : ` reason=${issue}`);
    super(detail);
    this.detail = detail;
    this.retryableJson = stage === "provider_http" && code === "json_validate_failed" && status === 400;
  }
}

export class ProposalError extends Diagnostic {
  readonly issue: ProposalIssue;

  constructor(issue: ProposalIssue) {
    super("reviewer_proposal", "invalid_proposal", undefined, issue);
    this.issue = issue;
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
