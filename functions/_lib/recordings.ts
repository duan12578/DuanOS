import type { Env } from './types.ts';
import { checkBudget, recordSubmission, type BudgetDecision, type BudgetPriority } from '../api/fanear/asr/v1/audio/budget.ts';

export interface RecordingNamespace {
  idFromName(name: string): unknown;
  get(id: unknown): { fetch(url: string, init: RequestInit): Promise<Response> };
}

export function coordinator(env: Env) {
  return (env as Env & { RECORDING_COORDINATOR?: RecordingNamespace }).RECORDING_COORDINATOR;
}

export async function rpc<T>(ns: RecordingNamespace, name: string, op: string, data: object = {}): Promise<T> {
  const stub = ns.get(ns.idFromName(name));
  const response = await stub.fetch('https://internal/' + op, { method: 'POST', body: JSON.stringify(data) });
  if (!response.ok) throw new Error('Recording coordinator unavailable');
  return await response.json() as T;
}

export async function reserve(env: Env, priority: BudgetPriority): Promise<BudgetDecision> {
  const local = await checkBudget(env.DUANOS_KV, { priority });
  if (!local.allowed) return local;
  const ns = coordinator(env);
  if (ns) {
    const decision = await rpc<BudgetDecision>(ns, 'budget', 'reserve', { priority });
    if (decision.allowed !== true) return { ...decision, allowed: false };
  }
  await recordSubmission(env.DUANOS_KV, { priority });
  return local;
}

// Serialize a single upload or a transition from a particular KV snapshot.
// A short tombstone bridges KV propagation after a successful mutation.
export async function acquire(env: Env, name: string) {
  const ns = coordinator(env);
  if (!ns) return { finish: async (_changed: boolean) => {} };
  const token = crypto.randomUUID();
  if (!await rpc<boolean>(ns, name, 'claim', { token })) return null;
  return {
    finish: async (changed: boolean) => {
      await rpc(ns, name, 'finish', { token, changed }).catch(() => {
        // Keep the lease until expiry if release failed.
      });
    },
  };
}
