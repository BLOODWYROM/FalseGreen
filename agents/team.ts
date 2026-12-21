import {
  ChatCompletionsCompatibleProvider, defineTeam, type ModelProvider, type ModelRequest,
} from "@future-agi/omega-core";
import { InMemoryMemoryStore } from "@future-agi/omega-memory";
import { agent, createOmega } from "@future-agi/omega-sdk";
import { brief, checkpointBrief, proposal, selection, type Candidate } from "./contracts.ts";
import { Diagnostic, httpFailure } from "./diagnostics.ts";

const model = "falsegreen";
const scout = agent({
  name: "Scout", model, tools: [], memory: "session",
  instructions: "Choose the highest-priority test gap among the supplied surviving comparison mutations. Prefer meaningful, testable boundaries. A survivor is not proof of a defect. Return only JSON: {\"mutation_id\":\"one supplied ID\",\"gap\":\"brief rationale\"}.",
});
// Override only the outgoing message. Preserve the Omega agent specifications
// used in workflow fingerprints and never include a previous response on retry.
const scoutInstructions = `Choose the highest-priority test gap from the supplied comparison mutations.
Return exactly one JSON object with two fields: "mutation_id" (copy one supplied ID verbatim as a string)
and "gap" (one short, nonblank sentence, at most 500 characters, describing a testable boundary).
A survivor is not proof of a defect. Do not include code, Markdown, extra fields or surrounding prose.`;
const reviewerInstructions = `Use only the supplied public signature, contract and testInterface.
Propose one boundary case within the permitted fixture, not every input the function can handle.
Return one JSON object, with exactly one of these two sets of fields:
- "kind": "case", "inputs": a nonempty positional JSON array, "expected": the single JSON value specified by testInterface.
- "kind": "insufficient", "reason": a nonblank string of at most 500 characters, if no supported case can be justified.
For a case, use the exact array length, order, types, spelling and allowed values in testInterface.
Do not use named arguments, wrap expected in an object, add explanations or extra fields, or output code or Markdown.`;

// Omega fingerprints the whole agent spec. Keep this graph marker stable for saved
// workflows. The provider adapter replaces it with reviewerInstructions before inference.
const reviewer = agent({
  name: "Reviewer", model, tools: [], memory: false,
  instructions: "Use only the public contract, signature and permitted interface. Propose a boundary regression case as JSON {\"kind\":\"case\",\"inputs\":[],\"expected\":...} or {\"kind\":\"insufficient\",\"reason\":\"why\"}. No code or markdown.",
});
const agents = [scout, reviewer];
export const team = defineTeam({ name: "FalseGreen", agents, handoff: "previous" });
export const scoutStep = team.nodes.find(node => node.config?.agentId === scout.spec.id)!.id;

export type Decisions = {
  scout?: ReturnType<typeof selection>;
  reviewer?: ReturnType<typeof proposal>;
};

function chatTransport(groqQwen: boolean): typeof fetch {
  return async (input, init) => {
    const options: RequestInit = { ...init, redirect: "error" };
    if (groqQwen) {
      // Omega 1.8 sends max_tokens and has no json_object option on this adapter.
      const { max_tokens, ...body } = JSON.parse(String(init?.body));
      if (max_tokens !== 512) throw new Diagnostic("configuration", "invalid_settings");
      options.body = JSON.stringify({
        ...body, max_completion_tokens: max_tokens, response_format: { type: "json_object" },
        temperature: 0,
      });
    }
    const response = await fetch(input, options).catch(() => {
      throw new Diagnostic("provider_transport", options.signal?.aborted ? "timeout" : "request_failed");
    });
    if (!response.ok) throw await httpFailure(response);
    return response;
  };
}

function liveProvider() {
  const { OMEGA_MODEL, OMEGA_BASE_URL, OMEGA_API_KEY } = process.env;
  const url = OMEGA_BASE_URL && URL.parse(OMEGA_BASE_URL);
  if (!OMEGA_MODEL || !OMEGA_API_KEY || !url || url.protocol !== "https:"
    || url.username || url.password || url.search || url.hash) {
    throw new Diagnostic("configuration", "invalid_settings");
  }
  const baseUrl = url.href.replace(/\/$/, "");
  const groqQwen = baseUrl === "https://api.groq.com/openai/v1" && OMEGA_MODEL === "qwen/qwen3.8-27b";
  const provider = new ChatCompletionsCompatibleProvider({
    id: model, model: OMEGA_MODEL, baseUrl, apiKey: OMEGA_API_KEY,
    timeoutMs: 25_000, totalTimeoutMs: 30_000,
    ...(groqQwen ? { reasoningEffort: "none" } : {}),
    fetch: chatTransport(groqQwen),
  });
  return { provider, groqQwen };
}

function reviewerRequest(request: ModelRequest, selected: Decisions["scout"]): ModelRequest {
  // Fail closed if a change to handoffs or memory would reveal anything else.
  const [system, user] = request.messages;
  if (!selected || request.messages.length !== 2 || system?.role !== "system"
    || system.content !== reviewer.spec.instructions || user?.role !== "user"
    || user.content !== checkpointBrief(selected.candidate)) {
    throw new Diagnostic("workflow", "invalid_context");
  }
  return { ...request, messages: [
    { ...system, content: reviewerInstructions },
    { ...user, content: brief(selected.candidate) },
  ] };
}

async function answer(live: ModelProvider, request: ModelRequest) {
  const reply = await live.generate({ ...request, maxOutputTokens: 512 }).catch(error => {
    if (error instanceof Diagnostic) throw error;
    if (error instanceof SyntaxError) throw new Diagnostic("model_response", "invalid_provider_json");
    throw new Diagnostic("model_response", "invalid_response");
  });
  // Non-streaming Chat Completions in Omega 1.8 leaves finish_reason on raw.choices.
  const raw = reply.raw as { choices?: { finish_reason?: unknown }[] } | undefined;
  if (reply.truncation || raw?.choices?.[0]?.finish_reason === "length") {
    throw new Diagnostic("model_response", "truncated");
  }
  if (reply.decline) throw new Diagnostic("model_response", "refused");
  if (typeof reply.content !== "string" || reply.content.length > 4096 || reply.toolCalls?.length) {
    throw new Diagnostic("model_response", "invalid_response");
  }
  if (!reply.content.trim()) throw new Diagnostic("model_response", "empty");
  return reply.content;
}

function modelFailure(role: keyof Decisions, error: unknown) {
  if (error instanceof Diagnostic) return error;
  if (error instanceof SyntaxError) return new Diagnostic("model_response", "invalid_json");
  return role === "scout" ? new Diagnostic("scout_selection", "invalid_selection")
    : new Diagnostic("reviewer_proposal", "invalid_proposal");
}

// A separate, memory-free request. Only the public fixture categories constrain
// the choice; no prior messages, expected value, Scout data or outcomes are sent.
export async function independentReview(candidate: Candidate, categories: string[], charge: () => void) {
  const { provider: live } = liveProvider();
  const request: ModelRequest = {
    agent: reviewer.spec, tools: [], modalities: ["text"],
    messages: [
      { role: "system", content: reviewerInstructions },
      { role: "user", content: JSON.stringify({ ...JSON.parse(brief(candidate)),
        scope: "Choose only from these fixture categories or return insufficient.", categories }) },
    ],
  };
  charge();
  try {
    return proposal(await answer(live, request), candidate);
  } catch (error) {
    throw modelFailure("reviewer", error);
  }
}

function structuredRequest(task: ModelRequest, role: keyof Decisions, retry: boolean): ModelRequest {
  const instruction = role === "scout" ? scoutInstructions : reviewerInstructions;
  const reminder = retry ? "\nRetry: emit one compact JSON object only. Use double quotes and no trailing commas." : "";
  return { ...task, messages: [{ role: "system", content: instruction + reminder }, ...task.messages.slice(1)] };
}

export function createTeam(
  rows: Candidate[], decisions: Decisions,
  record: (role: keyof Decisions, event: "calling" | "completed" | Diagnostic) => void,
  retry: (role: keyof Decisions) => boolean,
) {
  const { provider: live, groqQwen } = liveProvider();
  async function boundedAnswer(role: keyof Decisions, task: ModelRequest) {
    record(role, "calling");
    try {
      return await answer(live, structuredRequest(task, role, false));
    } catch (error) {
      if (!groqQwen || !(error instanceof Diagnostic) || !error.retryableJson || !retry(role)) throw error;
      return answer(live, structuredRequest(task, role, true));
    }
  }
  const provider: ModelProvider = {
    id: model, supports: ["text"],
    async generate(request) {
      const role = request.agent.id;
      if (role !== "scout" && role !== "reviewer") throw new Error("Unexpected role");
      const selected = decisions.scout;
      const task = role === "reviewer" ? reviewerRequest(request, selected) : request;
      // A process may die after saving the decision but before Omega commits its superstep.
      if (!decisions[role]) {
        try {
          const text = await boundedAnswer(role, task);
          if (role === "scout") decisions.scout = selection(text, rows);
          else decisions.reviewer = proposal(text, selected!.candidate);
        } catch (error) {
          const failure = modelFailure(role, error);
          record(role, failure);
          throw failure;
        }
        record(role, "completed");
      }
      // Project the choice onto a fresh, static contract. Never forward Scout text or metadata.
      return { content: role === "scout" ? checkpointBrief(decisions.scout!.candidate) : JSON.stringify(decisions.reviewer) };
    },
  };
  const app = createOmega({ agents, providers: [provider], memory: new InMemoryMemoryStore(), maxTurns: 1 });
  return { runtime: app.runtime, agents: agents.map(a => a.spec) };
}
