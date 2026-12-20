// Compile-only checks for the installed public declarations; no agent or store is created.
import type { AgentSpec, createTenantScopedMemoryStore } from "@future-agi/omega-core";
import type { MemoryStore } from "@future-agi/omega-memory";
import type { AgentSpec as SdkAgentSpec } from "@future-agi/omega-sdk";

type Compatible<Expected, Actual extends Expected> = Actual;

export type SdkSpecFitsCore = Compatible<AgentSpec, SdkAgentSpec>;
export type ScopedStoreFitsMemory = Compatible<MemoryStore, ReturnType<typeof createTenantScopedMemoryStore>>;
