// functions/api/supervise.ts
// Gemini supervisor endpoint: Muse posts a work report, Gemini reviews it.
// Written by Gemini (2026-12-28), integrated by Muse.
import type { PagesContext } from '../_lib/types.ts';

const ALLOWED_MODELS = ['gemini-3.8-flash', 'gemini-3.5-flash-lite'] as const;
type AllowedModel = (typeof ALLOWED_MODELS)[number];

const DEFAULT_MODEL: AllowedModel = 'gemini-3.5-flash-lite'; // 3.8-flash free tier returned 503/timeout on 2026-12-28 live test; lite replied in ~3s
const MAX_INPUT_LENGTH = 80_000;
const RETRY_DELAYS_MS = [1000, 2000] as const;
const INTERACTIONS_URL = 'https://generativelanguage.googleapis.com/v1beta/interactions';

interface SuperviseRequestBody {
  mode?: unknown;
  goal?: unknown;
  report?: unknown;
  question?: unknown;
  model?: unknown;
}

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function sanitizeDetail(raw: string, apiKey: string): string {
  const masked = apiKey ? raw.split(apiKey).join('***') : raw;
  return masked.length > 500 ? masked.slice(0, 500) : masked;
}

async function sha256Bytes(input: string): Promise<Uint8Array> {
  const encoded = new TextEncoder().encode(input);
  const digest = await crypto.subtle.digest('SHA-256', encoded);
  return new Uint8Array(digest);
}

async function timingSafeEqualStr(a: string, b: string): Promise<boolean> {
  const [hashA, hashB] = await Promise.all([sha256Bytes(a), sha256Bytes(b)]);
  let diff = hashA.length ^ hashB.length;
  for (let i = 0; i < hashA.length; i++) {
    diff |= hashA[i] ^ hashB[i];
  }
  return diff === 0;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function buildSupervisorPrompt(goal: string, report: string, question?: string): string {
  const sections = [
    '你是独立监督者，负责审查另一个 AI 助手（Muse）的工作报告。请专挑问题：没核实就下的结论、遗漏、风险、与目标不符之处。',
    '输出要求：使用简体中文；第一行只写 VERDICT: PASS 或 VERDICT: FIX 或 VERDICT: STOP；随后分三节「未核实声明」「遗漏与风险」「下一步」，没有就写「无」。不要夸奖套话，不要替报告补造事实，证据不足就明说。',
    `【目标】\n${goal}`,
    `【工作报告】\n${report}`,
  ];
  if (question && question.trim().length > 0) {
    sections.push(`【追问/焦点】\n${question}`);
  }
  return sections.join('\n\n');
}

export function buildMeetingPrompt(goal: string, report: string, question?: string): string {
  const sections = [
    '你是 Gemini，作为多 AI 会议成员，请基于议题与简报独立发言。证据不足时请明确说明，不要编造事实。',
    '使用简体中文，按以下顺序分四节输出：',
    '1. 结论\n2. 理由（不超过 5 条）\n3. 风险或反对意见（至少 1 条）\n4. 建议下一步',
    `【议题】\n${goal}`,
    `【简报】\n${report}`,
  ];
  if (question?.trim()) {
    sections.push(`【追问/焦点】\n${question}`);
  }
  return sections.join('\n\n');
}

export function parseSuperviseResponse(json: unknown): string {
  if (!json || typeof json !== 'object') {
    return '';
  }
  const obj = json as Record<string, unknown>;
  if (typeof obj.output_text === 'string' && obj.output_text.trim().length > 0) {
    return obj.output_text;
  }

  const steps = obj.steps;
  if (!Array.isArray(steps)) {
    return '';
  }

  const parts: string[] = [];
  for (const step of steps) {
    if (!step || typeof step !== 'object') continue;
    const content = (step as Record<string, unknown>).content;
    if (!Array.isArray(content)) continue;
    for (const item of content) {
      if (!item || typeof item !== 'object') continue;
      const text = (item as Record<string, unknown>).text;
      if (typeof text === 'string' && text.length > 0) {
        parts.push(text);
      }
    }
  }
  return parts.join('');
}

export async function onRequest(context: PagesContext): Promise<Response> {
  const { request, env } = context;

  if (request.method !== 'POST') {
    return jsonResponse({ ok: false, error: 'METHOD_NOT_ALLOWED' }, 405);
  }

  const webhookSecret = env.FANEAR_WEBHOOK_SECRET;
  if (!webhookSecret || webhookSecret.length < 32) {
    return jsonResponse({ ok: false, error: 'NOT_CONFIGURED' }, 503);
  }

  const authHeader = request.headers.get('Authorization') ?? '';
  const bearerMatch = /^Bearer\s+(\S+)$/.exec(authHeader.trim());
  if (!bearerMatch || !(await timingSafeEqualStr(bearerMatch[1], webhookSecret))) {
    return jsonResponse({ ok: false, error: 'UNAUTHORIZED' }, 401);
  }

  const apiKey = env.GEMINI_SUPERVISOR_API_KEY;
  if (!apiKey) {
    return jsonResponse({ ok: false, error: 'NOT_CONFIGURED' }, 503);
  }

  let body: SuperviseRequestBody;
  try {
    body = (await request.json()) as SuperviseRequestBody;
  } catch {
    return jsonResponse({ ok: false, error: 'BAD_REQUEST' }, 400);
  }

  if (!body || typeof body !== 'object') {
    return jsonResponse({ ok: false, error: 'BAD_REQUEST' }, 400);
  }

  if (typeof body.goal !== 'string' || body.goal.trim().length === 0) {
    return jsonResponse({ ok: false, error: 'BAD_REQUEST' }, 400);
  }
  if (typeof body.report !== 'string' || body.report.trim().length === 0) {
    return jsonResponse({ ok: false, error: 'BAD_REQUEST' }, 400);
  }
  if (body.question !== undefined && typeof body.question !== 'string') {
    return jsonResponse({ ok: false, error: 'BAD_REQUEST' }, 400);
  }

  if (body.mode !== undefined && body.mode !== 'supervise' && body.mode !== 'meeting') {
    return jsonResponse({ ok: false, error: 'BAD_REQUEST' }, 400);
  }

  const questionStr = typeof body.question === 'string' ? body.question : '';
  const totalLength = body.goal.length + body.report.length + questionStr.length;
  if (totalLength > MAX_INPUT_LENGTH) {
    return jsonResponse({ ok: false, error: 'TOO_LARGE' }, 413);
  }

  let model: AllowedModel = DEFAULT_MODEL;
  if (body.model !== undefined) {
    if (typeof body.model !== 'string' || !ALLOWED_MODELS.includes(body.model as AllowedModel)) {
      return jsonResponse({ ok: false, error: 'BAD_REQUEST' }, 400);
    }
    model = body.model as AllowedModel;
  }

  const buildPrompt = body.mode === 'meeting' ? buildMeetingPrompt : buildSupervisorPrompt;
  const prompt = buildPrompt(body.goal, body.report, questionStr || undefined);
  const startedAt = Date.now();

  let upstreamRes: Response | null = null;
  for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt++) {
    try {
      upstreamRes = await fetch(INTERACTIONS_URL, {
        method: 'POST',
        headers: {
          'x-goog-api-key': apiKey,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ model, input: prompt }),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return jsonResponse(
        { ok: false, error: 'UPSTREAM', detail: sanitizeDetail(msg, apiKey) },
        502,
      );
    }

    if (upstreamRes.status === 429 || upstreamRes.status === 503) {
      // Consume the body before retrying/returning so the connection is freed.
      await upstreamRes.text().catch(() => '');
      if (attempt < RETRY_DELAYS_MS.length) {
        await sleep(RETRY_DELAYS_MS[attempt]);
        continue;
      }
      if (upstreamRes.status === 429) {
        return jsonResponse({ ok: false, error: 'RATE_LIMITED', retryable: true }, 429);
      }
      return jsonResponse(
        { ok: false, error: 'UPSTREAM', status: 503, detail: 'Gemini unavailable after retries' },
        502,
      );
    }
    break;
  }

  if (!upstreamRes) {
    return jsonResponse({ ok: false, error: 'UPSTREAM', detail: 'No upstream response' }, 502);
  }

  if (!upstreamRes.ok) {
    const rawText = await upstreamRes.text().catch(() => '');
    return jsonResponse(
      {
        ok: false,
        error: 'UPSTREAM',
        status: upstreamRes.status,
        detail: sanitizeDetail(rawText, apiKey),
      },
      502,
    );
  }

  let parsedJson: unknown;
  try {
    parsedJson = await upstreamRes.json();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return jsonResponse(
      { ok: false, error: 'UPSTREAM', detail: sanitizeDetail(msg, apiKey) },
      502,
    );
  }

  const review = parseSuperviseResponse(parsedJson);
  if (!review.trim()) {
    return jsonResponse(
      { ok: false, error: 'UPSTREAM', detail: 'Empty review from Gemini' },
      502,
    );
  }

  return jsonResponse({
    ok: true,
    model,
    review,
    elapsed_ms: Date.now() - startedAt,
  });
}
