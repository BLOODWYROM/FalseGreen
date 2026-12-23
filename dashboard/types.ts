import type { Workflow, QualityReport } from "../agents/qualityReport.ts";
import type { Target, ShiftEvent, Call } from "../agents/nightshiftStorage.ts";

export type Classification = "DETECTED" | "SURVIVED" | "INCONCLUSIVE";
export type Observation = {
  jobId: string; round: number; completedAt: string; reportId: string;
  classification: Classification; outcome: string; changed: boolean;
};
export type Metadata = {
  path: string; function: string; line: number; column: number;
  original: string; replacement: string; expression: boolean;
};
export type Counts = { detected: number; survived: number; inconclusive: number };
export type Mutation = Counts & {
  id: string; target: Target; metadata: Metadata | null; history: Observation[]; verified: boolean;
};
export type Check = {
  repetition: number; run: string; expected: string; outcome: string; matches: boolean;
  intended: boolean; durationMs: number;
};
export type Receipt = {
  verdict: string; checks: number; reference: string; matrix: Check[] | null; nondiscriminating: boolean;
};
export type Investigation = {
  jobId: string; applicationId: string; mutationId: string; result: string;
  primary: Receipt | null; alternative: Receipt | null;
};
export type TargetStats = Counts & { target: Target; audits: number; unique: number; survivors: number };
export type Evidence = {
  workflow: Workflow; mode: "live" | "offline-test"; startedAt: string; completed: number; scheduled: number;
  elapsedMs: number; operatingMs: number; auditMs: number; idleMs: number; agentMs: number;
  restarts: string[]; calls: Record<Call, number>; maxModelCalls: number; maxAuthorCalls: number;
  jsonRetries: number | null; counts: Counts; targets: TargetStats[]; mutations: Mutation[];
  investigations: Investigation[]; events: ShiftEvent[] | null;
  completion: QualityReport | null; supplement: QualityReport | null;
};
export type Snapshot = { version: 1; shifts: Evidence[]; rejected: number };
