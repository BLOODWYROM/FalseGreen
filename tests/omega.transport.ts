// Preloaded only in test subprocesses. Exercise the actual Omega Chat Completions adapter offline.
import { appendFileSync } from "node:fs";

globalThis.fetch = async (_url, init) => {
  const { messages, tools, max_tokens, max_completion_tokens, response_format, reasoning_effort, temperature } =
    JSON.parse(String(init?.body));
  const scout = messages[0].content.includes("highest-priority");
  const call = { messages, tools, max_tokens, max_completion_tokens, response_format, reasoning_effort, temperature, pid: process.pid };
  appendFileSync("calls.jsonl", JSON.stringify(call) + "\n");
  const scenario = process.env.SCENARIO;
  const secret = process.env.OMEGA_API_KEY;
  const retry = messages[0].content.includes("Retry:");
  if ((scenario === "groq-scout" && scout && !retry) || (scenario === "groq-reviewer" && !scout && !retry)
      || scenario === "groq-exhaust" || scenario === "groq-other-status" || scenario === "other-provider") {
    return Response.json({ error: { code: "json_validate_failed", failed_generation: "PRIVATE_INVALID_JSON" } },
      { status: scenario === "groq-other-status" ? 403 : 400 });
  }
  if (scenario === "http" || scenario === "unsafe-code") {
    const code = scenario === "http" ? "rate_limit_exceeded" : secret;
    return Response.json({ error: { code, message: secret } }, { status: 429 });
  }
  if (scenario === "malformed") return new Response(`not json ${secret}`);
  if (!scout && process.env.SCENARIO === "crash") process.kill(process.pid, "SIGKILL");
  if (process.env.SCENARIO === "error") throw new Error(`private failure: ${process.env.OMEGA_API_KEY}`);
  const answer = scout ? {
    mutation_id: process.env.SCENARIO === "unknown" ? "invalid" : JSON.parse(messages[1].content)[0].mutation_id,
    gap: "SCOUT_PRIVATE Check a distinct test file, not just a directory.",
  } : scenario === "insufficient" ? { kind: "insufficient", reason: "REVIEWER_PRIVATE" } : {
    kind: "case", inputs: ["demo.py", scenario === "directory" ? "tests"
      : scenario === "same-target" ? "demo.py" : "tests/test_demo.py"],
    expected: scenario === "wrong-expectation" || scenario === "same-target" ? "ValueError" : "accepted",
  };
  let content = JSON.stringify(answer);
  if (scenario === "invalid-json") content = `not json ${secret}`;
  if (!scout && scenario === "invalid-case") content = JSON.stringify({ kind: "case", expected: secret });
  const finish_reason = scenario === "length" ? "length" : "stop";
  return Response.json({
    choices: [{ message: { role: "assistant", content }, finish_reason }],
  });
};
