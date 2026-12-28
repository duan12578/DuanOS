/**
 * Cloudflare Pages Functions environment bindings.
 *
 * Main-branch (ba12d65f) types kept verbatim below (KVNamespaceLike, Env,
 * StoredSession, PagesHandler). Rev1 additions:
 * - Env.FANEAR_WEBHOOK_SECRET: optional (webhook Bearer secret, >= 32 chars,
 *   separate from APPS_SCRIPT_SHARED_SECRET). Optional because existing tests
 *   build Env without it (tests/backend.test.ts, tests/bridge-interop.test.ts);
 *   the webhook itself returns WEBHOOK_NOT_CONFIGURED (503) when it is absent,
 *   so an unset secret can never accept a request.
 * - KVNamespace extends KVNamespaceLike with the 'json'/'arrayBuffer'/'stream'
 *   get overloads the FanEar webhook actually uses. Env.DUANOS_KV itself stays
 *   KVNamespaceLike (main's narrow type): the webhook casts locally where it
 *   needs the 'json' overload, so existing tests that build Env from a
 *   KVNamespaceLike mock (tests/backend.test.ts) keep compiling.
 * - PagesContext is an alias for the PagesHandler context (main has no
 *   PagesContext type of its own). Webhook code uses it without a type
 *   parameter: PagesContext, not PagesContext<Env>.
 */

export interface KVNamespaceLike {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>;
  delete(key: string): Promise<void>;
}

export interface KVPutOptions {
  expiration?: number;
  expirationTtl?: number;
  metadata?: unknown;
}

export interface KVNamespace extends KVNamespaceLike {
  get(key: string, type?: 'text'): Promise<string | null>;
  get<ExpectedValue = unknown>(key: string, type: 'json'): Promise<ExpectedValue | null>;
  get(key: string, type: 'arrayBuffer'): Promise<ArrayBuffer | null>;
  get(key: string, type: 'stream'): Promise<ReadableStream | null>;
  put(key: string, value: string | ArrayBuffer | ArrayBufferView | ReadableStream, options?: KVPutOptions): Promise<void>;
}

export interface Env {
  DUANOS_KV: KVNamespaceLike;
  APPS_SCRIPT_WEB_APP_URL: string;
  APPS_SCRIPT_SHARED_SECRET: string;
  DUANOS_OWNER_PASSWORD_HASH: string;
  FANEAR_WEBHOOK_SECRET?: string;
  GEMINI_API_KEY?: string;
  GEMINI_SUPERVISOR_API_KEY?: string;
  MAIMEMO_API_TOKEN?: string;
  WEREAD_API_KEY?: string;
}

export interface StoredSession { createdAt: number; expiresAt: number; }
export type PagesHandler = (context: { request: Request; env: Env }) => Promise<Response>;
export type PagesContext = Parameters<PagesHandler>[0];
