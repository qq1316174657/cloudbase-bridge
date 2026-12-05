/**
 * CloudBase Bridge — Magpie/OpenCode provider plugin.
 *
 * Bridges Tencent CloudBase (Tencent CloudBase, "Mini Program Growth Plan")
 * models into an OpenCode-compatible provider by invoking a user-deployed
 * cloud function (default name: `aiProxy`) through the official CloudBase
 * HTTP function-invocation endpoint:
 *
 *   POST https://{envId}.api.tcloudbasegateway.com/v1/functions/{name}
 *   Authorization: Bearer <CloudBase API Key>
 *
 * The growth-plan quota is only spendable from CloudBase SDK channels; direct
 * calls to the HTTP AI model endpoints (`/v1/ai/...`) are rejected with
 * `AI_CHANNEL_NOT_ALLOWED`. The cloud function therefore calls the model with
 * `@cloudbase/node-sdk` (`ai.createModel("cloudbase")` + `generateText`) and
 * returns a one-shot OpenAI-compatible JSON. This plugin adapts that JSON
 * into OpenAI Chat Completions responses and synthesizes SSE frames when the
 * agent requested `stream: true`.
 *
 * PATCH (tools.10): optional true-streaming mode. When the plugin option
 * `streamBaseUrl` is set (the base URL of the aiProxy formal HTTP cloud
 * function, e.g. https://<env>-<appid>.ap-shanghai.app.tcloudbase.com/
 * aiproxy-formal), chat requests go there as plain OpenAI Chat
 * Completions instead of being wrapped into a function invocation:
 * - upstream answers `text/event-stream` and the agent asked for
 *   streaming -> the SSE body is passed through chunk by chunk (no
 *   client-side synthesis);
 * - upstream answers JSON (the HTTP function delegates image/takeover
 *   turns to aiProxy and returns a one-shot completion) -> the existing
 *   JSON adaptation path handles it, synthesizing SSE only then;
 * - image-model requests and the aiProxy ping keep using the event
 *   function invocation, unchanged. Without `streamBaseUrl`, behavior
 *   is exactly the pre-tools.10 one-shot bridge.
 *
 * Magpie plugin contract (verified against https://usemagpie.ai/docs/zh/plugins
 * on 2026-11-09):
 * - The module must only export the plugin entry function(s); every exported
 *   function is treated as a plugin by the host. Test helpers live on the
 *   exported `_internal` object (recommended by the official docs).
 * - `loader(getAuth, provider)` may return a custom `fetch(input, init)`; the
 *   gateway already converts agent requests into Chat Completions and hands
 *   them to that fetch. We never need a local HTTP server.
 * - Model-availability errors must be answered with 403/404 (never 401) so
 *   the gateway treats them as model rejections instead of a dead login.
 * - `dist/` must be committed so the GitHub-topic discovery path can load
 *   the plugin straight from the repository.
 */

/* ------------------------------------------------------------------ *
 * Version & constants (single source of truth; no imports allowed —  *
 * this file is bundled standalone into dist/index.js).               *
 * ------------------------------------------------------------------ */

export const PLUGIN_VERSION = "0.2.4-tools.12" as const;

/** Requested provider id. If Magpie already uses it, the host renames the
 * provider to `cloudbase-plugin`; both prefixes are accepted on input. */
const PROVIDER_ID = "cloudbase";
const PROVIDER_ID_FALLBACK_PREFIX = "cloudbase-plugin/";

const DEFAULT_FUNCTION_NAME = "aiProxy";
const DEFAULT_TIMEOUT_MS = 900_000; // PATCH (tools.9): match the aiProxy function timeout (900 s). The old 150 s default killed long generations (e.g. writing a whole HTML file with hy4) on the client side while the function would happily run for 900 s.
const DEFAULT_MAX_EVENT_BYTES = 8 * 1024 * 1024;
const SSE_CHUNK_CHARS = 200;
const USER_AGENT = `opencode-cloudbase-bridge/${PLUGIN_VERSION}`;

const GATEWAY_SUFFIX_CN = ".api.tcloudbasegateway.com";
const GATEWAY_SUFFIX_INTL = ".api.intl.tcloudbasegateway.com";

/**
 * Model catalog (text chat models).
 *
 * Sources:
 * - https://docs.cloudbase.net/ai/ai-inspire-plan-new-models (checked
 *   2026-11-09): `hy4-preview` (1M ctx), `hy3` (256K ctx) and
 *   `deepseek-v4.1-flash` (1M ctx) are the growth-plan gift-quota text
 *   models; no console opt-in needed.
 * - 2026-11-23 model refresh: my environment now also offers `hy4` and
 *   `hy4-flash` (both enabled here), alongside `deepseek-v4.1-flash-1017`
 *   which I verified through aiProxy earlier (2026-11). Availability may
 *   differ per environment — CloudBase answers `AI_MODEL_NOT_SUPPORTED`
 *   where a model is not available, and the per-account model list follows
 *   the deployed function's allowlist (see the `provider.models` hook).
 *   Official docs do not list `hy4-flash` yet; its 1M context follows the
 *   hy4 family — adjust if your console says otherwise.
 * - `hy-image-v3.5-preview` is an image-generation model and is NOT in this
 *   catalog: this bridge only does text chat (generateText).
 *
 * `verified` means "enabled by default", not "officially documented".
 */
interface ModelSpec {
  name: string;
  context: number;
  output: number;
  verified: boolean;
}

const MODEL_CATALOG: Readonly<Record<string, ModelSpec>> = {
  "hy4-flash": { name: "Hunyuan 4 Flash", context: 1_000_000, output: 16_384, verified: true },
  "hy4": { name: "Hunyuan 4", context: 1_000_000, output: 16_384, verified: true },
  "hy4-preview": { name: "Hunyuan 4 Preview", context: 1_000_000, output: 16_384, verified: true },
  "hy3": { name: "Hunyuan 3", context: 262_144, output: 16_384, verified: true },
  "deepseek-v4.1-flash": { name: "DeepSeek V4.1 Flash", context: 1_000_000, output: 16_384, verified: true },
  "deepseek-v4.1-flash-1017": { name: "DeepSeek V4.1 Flash 1017", context: 1_000_000, output: 16_384, verified: true },
  // PATCH (tools.2): text-to-image model from the growth-plan image pack.
  // Selecting it turns the chat request into an aiProxy image call.
  "HY-Image-3.0-Plus-4090-Tob-v1.0": { name: "Hunyuan Image 3.0 Plus （生图）", context: 8_192, output: 1_024, verified: true },
  // PATCH (tools.3): aiProxy auto modes. The function resolves them:
  // image intent -> image model; everything else -> the named chat model
  // ("auto" defaults to DeepSeek V4.1 Flash 1017, "auto-hy4" uses Hunyuan 4).
  "auto": { name: "CloudBase Auto（代码/工具 DeepSeek · 生图自动切换）", context: 1_000_000, output: 16_384, verified: true },
  "auto-hy4": { name: "CloudBase Auto · 混元4（聊天/长文 · 生图自动切换）", context: 1_000_000, output: 16_384, verified: true },
};

const IMAGE_MODEL_ID = "HY-Image-3.0-Plus-4090-Tob-v1.0";

/* ------------------------------------------------------------------ *
 * Minimal structural types (no runtime dependencies).                *
 * ------------------------------------------------------------------ */

type Json = Record<string, unknown>;

interface AuthData {
  type?: string;
  key?: string;
  metadata?: Record<string, unknown>;
}

interface AccountConfig {
  apiKey: string;
  envId: string;
  functionName: string;
  region: "cn" | "intl";
  timeoutMs: number;
  gatewayBaseUrl?: string; // advanced/testing override
  streamBaseUrl?: string; // PATCH (tools.10): base URL of the formal HTTP streaming function
  streamAccessKey?: string; // PATCH (tools.10): optional x-stream-key for that function
}

interface Logger {
  (level: "debug" | "info" | "warn" | "error", message: string): void;
}

interface PluginInput {
  client?: {
    app?: { log?: (args: { level: string; message: string; service?: string }) => Promise<unknown> };
  };
  project?: unknown;
  directory?: string;
  magpie?: { options?: Json };
}

interface PluginOptions {
  envId?: string;
  functionName?: string;
  region?: "cn" | "intl";
  timeoutMs?: number;
  gatewayBaseUrl?: string;
  streamBaseUrl?: string;
  streamAccessKey?: string;
}

interface ChatCompletionMessage {
  role: string;
  content: unknown;
}

interface ChatCompletionsBody {
  model: unknown;
  messages: unknown;
  stream?: unknown;
  temperature?: unknown;
  top_p?: unknown;
  max_tokens?: unknown;
  tools?: unknown;
  tool_choice?: unknown;
}

/* ------------------------------------------------------------------ *
 * Small utilities.                                                   *
 * ------------------------------------------------------------------ */

function isPlainObject(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}…`;
}

/**
 * Strip a provider prefix (`cloudbase/`, `cloudbase-plugin/`) from a model
 * id, only at the leading boundary and only for known prefixes, collapsing
 * accidental repeats. Anything else is returned as-is.
 */
function normalizeModel(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  let model = raw.trim();
  const prefixes = [`${PROVIDER_ID}/`, PROVIDER_ID_FALLBACK_PREFIX];
  let changed = true;
  let guard = 0;
  while (changed && guard < 8) {
    changed = false;
    guard += 1;
    for (const prefix of prefixes) {
      if (model.startsWith(prefix)) {
        model = model.slice(prefix.length);
        changed = true;
      }
    }
  }
  return model.length > 0 ? model : null;
}

function isValidEnvId(envId: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9_-]{2,63}$/.test(envId);
}

function isValidFunctionName(name: string): boolean {
  // Pattern from the CloudBase functions OpenAPI: ^[a-zA-Z][a-zA-Z0-9_-]{0,58}[a-zA-Z0-9]$
  return /^[a-zA-Z][a-zA-Z0-9_-]{0,58}[a-zA-Z0-9]$/.test(name);
}

function gatewayBase(cfg: AccountConfig): string {
  if (cfg.gatewayBaseUrl) return cfg.gatewayBaseUrl.replace(/\/+$/, "");
  const host = cfg.region === "intl"
    ? `${cfg.envId}${GATEWAY_SUFFIX_INTL}`
    : `${cfg.envId}${GATEWAY_SUFFIX_CN}`;
  return `https://${host}`;
}

function invokeUrl(cfg: AccountConfig): string {
  return `${gatewayBase(cfg)}/v1/functions/${encodeURIComponent(cfg.functionName)}`;
}

/**
 * PATCH (tools.10): chat completions URL of the formal HTTP streaming
 * function. `streamBaseUrl` is the function's public base URL (its
 * tcloudbaseapp route), without a trailing slash.
 */
function streamUrl(cfg: AccountConfig): string | null {
  if (!cfg.streamBaseUrl) return null;
  return `${cfg.streamBaseUrl.replace(/\/+$/, "")}/v1/chat/completions`;
}

/**
 * Combine the agent's AbortSignal with our own timeout. Uses
 * AbortSignal.any when available (Bun and modern Node do), otherwise a
 * manual controller with forwarded listeners.
 */
function combineSignals(
  agentSignal: AbortSignal | undefined,
  timeoutSignal: AbortSignal | undefined,
): AbortSignal | undefined {
  if (agentSignal && timeoutSignal && typeof AbortSignal.any === "function") {
    return AbortSignal.any([agentSignal, timeoutSignal]);
  }
  if (agentSignal && timeoutSignal) {
    const controller = new AbortController();
    const forward = (source: AbortSignal) => () => {
      if (!controller.signal.aborted) {
        controller.abort(
          source.reason !== undefined ? source.reason : new Error("aborted"),
        );
      }
    };
    agentSignal.addEventListener("abort", forward(agentSignal), { once: true });
    timeoutSignal.addEventListener("abort", forward(timeoutSignal), { once: true });
    return controller.signal;
  }
  return agentSignal ?? timeoutSignal;
}

function chunkText(text: string, size: number): string[] {
  const pieces: string[] = [];
  let buffer = "";
  for (const ch of text) {
    buffer += ch;
    if (buffer.length >= size) {
      pieces.push(buffer);
      buffer = "";
    }
  }
  if (buffer.length > 0) pieces.push(buffer);
  return pieces;
}

/* ------------------------------------------------------------------ *
 * OpenAI-style error responses.                                      *
 * ------------------------------------------------------------------ */

interface ErrorOptions {
  code?: string;
  requestId?: string;
  headers?: Record<string, string>;
}

function errorTypeFor(status: number): string {
  if (status === 400) return "invalid_request_error";
  if (status === 401) return "authentication_error";
  if (status === 403) return "permission_error";
  if (status === 404) return "not_found_error";
  if (status === 413) return "request_too_large";
  if (status === 429) return "rate_limit_error";
  if (status === 504) return "timeout_error";
  return "api_error";
}

function errorResponse(status: number, message: string, options: ErrorOptions = {}): Response {
  const error: Json = {
    message,
    type: errorTypeFor(status),
    code: options.code ?? String(status),
  };
  if (options.requestId) error.requestId = options.requestId;
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (options.headers) Object.assign(headers, options.headers);
  return new Response(JSON.stringify({ error }), { status, headers });
}

function parseGatewayErrorBody(text: string): { code?: string; message?: string; requestId?: string } {
  try {
    const parsed: unknown = JSON.parse(text);
    if (isPlainObject(parsed)) {
      return {
        code: typeof parsed.code === "string" ? parsed.code : undefined,
        message: typeof parsed.message === "string" ? parsed.message : undefined,
        requestId: typeof parsed.requestId === "string" ? parsed.requestId : undefined,
      };
    }
  } catch {
    // fallthrough
  }
  return {};
}

/**
 * Map a gateway-level error (the CloudBase HTTP API answered non-2xx with
 * {code, message, requestId}) to an OpenAI-style response with the right
 * status semantics for Magpie failover:
 * - 401 only for genuinely bad credentials (marks the account for re-login);
 * - 403/404 for model/channel problems (gateway treats them as model
 *   rejections, per the Magpie plugin docs);
 * - 429 for quota/concurrency so failover can try another model/account;
 * - 504 for timeouts, 502 for function failures.
 */
function mapGatewayError(
  status: number,
  body: { code?: string; message?: string; requestId?: string },
): Response {
  const code = body.code ?? `HTTP_${status}`;
  const upstream = truncate(body.message ?? "(no message)", 300);
  const requestId = body.requestId;
  switch (code) {
    case "PERMISSION_DENIED":
    case "ACTION_FORBIDDEN":
    case "INVALID_TOKEN":
    case "TOKEN_EXPIRED":
      return errorResponse(
        401,
        `CloudBase rejected the API key (code: ${code}). Re-run \`magpie plugin login cloudbase\` with a valid server-side API Key. Upstream: ${upstream}`,
        { code, requestId },
      );
    case "EXCEED_AUTHORITY":
      return errorResponse(
        403,
        `The cloud function rejected the caller (EXCEED_AUTHORITY). Check the aiProxy cloud function security rules in the CloudBase console. Upstream: ${upstream}`,
        { code, requestId },
      );
    case "FUNCTIONS_NOT_FOUND":
    case "FUNCTIONS_QUALIFIER_NOT_FOUND":
      return errorResponse(
        404,
        `Cloud function not found (code: ${code}). Deploy aiProxy to this environment first — see docs/deploy-aiproxy.md. Upstream: ${upstream}`,
        { code, requestId },
      );
    case "AI_CHANNEL_NOT_ALLOWED":
      return errorResponse(
        403,
        `CloudBase refused the AI channel (AI_CHANNEL_NOT_ALLOWED). Growth-plan quota can only be spent from CloudBase SDK channels; make sure aiProxy calls the model via @cloudbase/node-sdk and is deployed in the same environment. Upstream: ${upstream}`,
        { code, requestId },
      );
    case "AI_MODEL_NOT_SUPPORTED":
    case "AI_MODEL_DISABLED":
    case "AI_MODEL_NOT_FOUND":
      return errorResponse(
        404,
        `Model rejected by CloudBase (code: ${code}). Check that the model id is enabled/available in this environment. Upstream: ${upstream}`,
        { code, requestId },
      );
    case "EXCEED_TOKEN_QUOTA_LIMIT":
    case "EXCEED_QUOTA":
      return errorResponse(
        429,
        `CloudBase AI quota exceeded (code: ${code}). Buy/renew the Token resource pack or switch models. Upstream: ${upstream}`,
        { code, requestId },
      );
    case "EXCEED_CONCURRENT_REQUEST_LIMIT":
    case "FUNCTIONS_EXCEED_RESOURCE_LIMIT":
    case "EXCEED_RATE_LIMIT":
      return errorResponse(
        429,
        `CloudBase concurrency/rate limit reached (code: ${code}). Retry later or lower magpie.maxConcurrency for this provider.`,
        { code, requestId },
      );
    case "FUNCTIONS_TIME_LIMIT_EXCEEDED":
      return errorResponse(
        504,
        `The aiProxy cloud function timed out (FUNCTIONS_TIME_LIMIT_EXCEEDED). Raise its timeout to 120 s in the CloudBase console/CLI. Upstream: ${upstream}`,
        { code, requestId },
      );
    case "FUNCTIONS_INVOCATION_FAILED":
    case "FUNCTIONS_MEMORY_LIMIT_EXCEEDED":
    case "FUNCTIONS_STATUS_ABNORMAL":
      return errorResponse(
        502,
        `The aiProxy cloud function failed (code: ${code}). Check function logs in the CloudBase console. Upstream: ${upstream}`,
        { code, requestId },
      );
    default:
      return errorResponse(
        status >= 500 ? 502 : status,
        `CloudBase request failed (code: ${code}). Upstream: ${upstream}`,
        { code, requestId },
      );
  }
}

/**
 * Map an error envelope returned by aiProxy itself
 * ({ error: { code, message } } inside a 200 response).
 */
function mapFunctionError(
  err: Json,
  requestId?: string,
): Response {
  const code = typeof err.code === "string" ? err.code : "UPSTREAM_ERROR";
  const message = typeof err.message === "string" ? truncate(err.message, 400) : "aiProxy returned an error without a message.";
  const innerRequestId = typeof err.requestId === "string" ? err.requestId : requestId;
  switch (code) {
    case "INVALID_REQUEST":
    case "IMAGE_INPUT_NOT_SUPPORTED":
    case "AI_MODEL_PARAM_INVALID":
      return errorResponse(400, message, { code, requestId: innerRequestId });
    case "MODEL_NOT_ALLOWED":
    case "AI_MODEL_NOT_SUPPORTED":
    case "AI_MODEL_DISABLED":
    case "AI_MODEL_NOT_FOUND":
      return errorResponse(404, message, { code, requestId: innerRequestId });
    case "AI_CHANNEL_NOT_ALLOWED":
      return errorResponse(403, message, { code, requestId: innerRequestId });
    case "EXCEED_TOKEN_QUOTA_LIMIT":
      return errorResponse(429, message, { code, requestId: innerRequestId });
    case "TCB_ENV_MISSING":
      return errorResponse(
        502,
        message,
        { code, requestId: innerRequestId, headers: { "x-magpie-sign-in": "kept" } },
      );
    case "UPSTREAM_ERROR":
    case "FUNCTIONS_TIME_LIMIT_EXCEEDED":
      return errorResponse(502, message, { code, requestId: innerRequestId });
    default:
      return errorResponse(502, message, { code, requestId: innerRequestId });
  }
}

/* ------------------------------------------------------------------ *
 * Chat Completions <-> aiProxy adapters.                             *
 * ------------------------------------------------------------------ */

/**
 * PATCH (tools.4): shrink bloated history before invoking the function.
 * Long aicode threads accumulate base64 images (viewImage results, user
 * uploads) and huge tool outputs, and every request re-sends all of it
 * until the payload cap kills the turn (413, seen live at 4.68 MB).
 * In older messages, image data and oversized contents are replaced by
 * short placeholders; roles, structure and tool_call ids are preserved
 * so tool pairing stays valid. The most recent messages pass untouched.
 */
const KEEP_RECENT_MESSAGES = 8;
const OLD_CONTENT_LIMIT = 4000;
const HUGE_PART_BYTES = 200_000;

function shrinkOldText(s: string): string {
  if (s.startsWith("data:image/") || s.length > HUGE_PART_BYTES) return "[图片数据已省略]";
  if (s.length > OLD_CONTENT_LIMIT) return s.slice(0, OLD_CONTENT_LIMIT) + "\n[内容过长已截断]";
  return s;
}

function shrinkOldMessage(m: unknown): unknown {
  if (!isPlainObject(m)) return m;
  const out: Json = { ...m };
  const c = m.content;
  if (typeof c === "string") {
    out.content = shrinkOldText(c);
  } else if (Array.isArray(c)) {
    out.content = c.map((p) => {
      if (!isPlainObject(p)) return p;
      if (p.type === "image_url" || p.type === "image") return { type: "text", text: "[图片已省略]" };
      if (p.type === "text" && typeof p.text === "string") return { ...p, text: shrinkOldText(p.text) };
      let serialized = "";
      try { serialized = JSON.stringify(p); } catch { /* keep part as-is */ }
      if (serialized.length > HUGE_PART_BYTES) return { type: "text", text: "[内容已省略]" };
      return p;
    });
  }
  return out;
}

function sanitizeMessages(messages: unknown): unknown {
  if (!Array.isArray(messages) || messages.length <= KEEP_RECENT_MESSAGES) return messages;
  const cutoff = messages.length - KEEP_RECENT_MESSAGES;
  return messages.map((m, i) => (i < cutoff ? shrinkOldMessage(m) : m));
}

function buildInvokeEvent(body: ChatCompletionsBody, model: string): Json {
  const event: Json = { action: "chat", model, messages: sanitizeMessages(body.messages) };
  if (typeof body.temperature === "number" && Number.isFinite(body.temperature)) {
    event.temperature = body.temperature;
  }
  if (typeof body.top_p === "number" && Number.isFinite(body.top_p)) {
    event.topP = body.top_p;
  }
  // PATCH (local fork): forward `max_tokens`, `tools` and `tool_choice`.
  // The stock plugin intentionally dropped them because the original
  // aiProxy (v1) only did plain generateText. The deployed aiProxy v2+
  // accepts tools (it registers them with the CloudBase SDK and returns
  // OpenAI-style tool_calls) and honours max_tokens, so pass them through.
  if (typeof body.max_tokens === "number" && Number.isFinite(body.max_tokens)) {
    event.max_tokens = body.max_tokens;
  }
  const keptTools = forwardTools(body, model);
  if (keptTools) event.tools = keptTools;
  if (typeof body.tool_choice !== "undefined") {
    event.tool_choice = body.tool_choice;
  }
  return event;
}

/**
 * PATCH (tools.8, factored out in tools.10): the client tools to forward
 * upstream, or null when there is nothing to send. For auto models, drop
 * the client's native generateImage tool: aicode's native image tool
 * expects an images-API-shaped reply; this chain answers with a chat
 * completion, so the tool reports "drew nothing" (with the image URL
 * truncated) and the model retries it in a loop. In auto mode the aiProxy
 * state machine and its server-side generate_image tool cover image
 * generation end-to-end, so the native tool is only a trap. Other models
 * keep it untouched. Shared by the event-invoke body and the tools.10
 * streaming body so both chains apply the identical filter.
 */
function forwardTools(body: ChatCompletionsBody, model: string): unknown[] | null {
  if (!Array.isArray(body.tools) || body.tools.length === 0) return null;
  const isAuto = /^auto(-.+)?$/.test(model);
  const kept = isAuto
    ? body.tools.filter((t) => {
        if (!isPlainObject(t)) return true;
        const fn = isPlainObject(t.function) ? t.function : null;
        const name = fn && typeof fn.name === "string" ? fn.name : typeof t.name === "string" ? t.name : "";
        return name !== "generateImage";
      })
    : body.tools;
  return kept.length > 0 ? kept : null;
}

/**
 * PATCH (tools.10): the OpenAI-shaped body for the formal HTTP streaming
 * function. Unlike buildInvokeEvent (an event payload for the event
 * function), this is a plain Chat Completions request: the HTTP function
 * speaks OpenAI natively, including `stream` and `top_p` naming.
 */
function buildStreamChatBody(body: ChatCompletionsBody, model: string): Json {
  const out: Json = {
    model,
    messages: sanitizeMessages(body.messages),
    stream: body.stream === true,
  };
  if (typeof body.temperature === "number" && Number.isFinite(body.temperature)) {
    out.temperature = body.temperature;
  }
  if (typeof body.top_p === "number" && Number.isFinite(body.top_p)) {
    out.top_p = body.top_p;
  }
  if (typeof body.max_tokens === "number" && Number.isFinite(body.max_tokens)) {
    out.max_tokens = body.max_tokens;
  }
  const keptTools = forwardTools(body, model);
  if (keptTools) out.tools = keptTools;
  if (typeof body.tool_choice !== "undefined") {
    out.tool_choice = body.tool_choice;
  }
  return out;
}

/**
 * PATCH (tools.10): fold an SSE stream body into a one-shot normalized
 * completion. Only used when the agent did NOT ask for streaming but the
 * upstream answered with SSE anyway (defensive; the HTTP function honors
 * the requested stream flag, so this should not normally happen).
 * Accumulates content / reasoning_content deltas and tool_calls by index
 * (arguments concatenated), and keeps the last finish_reason and usage.
 */
function foldSseToCompletion(text: string, fallbackModel: string): NormalizedCompletion | null {
  let id = "";
  let created = 0;
  let model = fallbackModel;
  let content = "";
  let reasoning = "";
  let finishReason = "stop";
  let usage: NormalizedCompletion["usage"] = null;
  const callsByIndex = new Map<number, { id: string; name: string; args: string }>();
  let sawFrame = false;
  for (const line of text.split(/\r?\n/)) {
    if (!line.startsWith("data:")) continue;
    const data = line.slice(5).trim();
    if (!data || data === "[DONE]") continue;
    let frame: unknown;
    try {
      frame = JSON.parse(data);
    } catch {
      continue;
    }
    if (!isPlainObject(frame)) continue;
    sawFrame = true;
    if (typeof frame.id === "string" && frame.id) id = frame.id;
    if (typeof frame.created === "number") created = frame.created;
    if (typeof frame.model === "string" && frame.model) model = frame.model;
    if (isPlainObject(frame.usage)) {
      usage = {
        prompt_tokens: typeof frame.usage.prompt_tokens === "number" ? frame.usage.prompt_tokens : 0,
        completion_tokens: typeof frame.usage.completion_tokens === "number" ? frame.usage.completion_tokens : 0,
        total_tokens: typeof frame.usage.total_tokens === "number" ? frame.usage.total_tokens : 0,
      };
    }
    const choices = Array.isArray(frame.choices) ? frame.choices : [];
    const first = choices.length > 0 && isPlainObject(choices[0]) ? choices[0] : null;
    if (!first) continue;
    if (typeof first.finish_reason === "string" && first.finish_reason) finishReason = first.finish_reason;
    const delta = isPlainObject(first.delta) ? first.delta : null;
    if (!delta) continue;
    if (typeof delta.content === "string") content += delta.content;
    if (typeof delta.reasoning_content === "string") reasoning += delta.reasoning_content;
    if (Array.isArray(delta.tool_calls)) {
      for (const rawCall of delta.tool_calls) {
        if (!isPlainObject(rawCall)) continue;
        const idx = typeof rawCall.index === "number" ? rawCall.index : 0;
        const rec = callsByIndex.get(idx) ?? { id: "", name: "", args: "" };
        if (typeof rawCall.id === "string" && rawCall.id) rec.id = rawCall.id;
        const fn = isPlainObject(rawCall.function) ? rawCall.function : null;
        if (fn) {
          if (typeof fn.name === "string" && fn.name) rec.name = fn.name;
          if (typeof fn.arguments === "string") rec.args += fn.arguments;
        }
        callsByIndex.set(idx, rec);
      }
    }
  }
  if (!sawFrame) return null;
  const toolCalls: Json[] | null =
    callsByIndex.size > 0
      ? [...callsByIndex.entries()]
          .sort((a, b) => a[0] - b[0])
          .map(([, rec], i) => ({
            id: rec.id || `call_${i}`,
            type: "function",
            function: { name: rec.name, arguments: rec.args },
          }))
      : null;
  return {
    id: id || `chatcmpl-${Date.now().toString(36)}`,
    created: created || Math.floor(Date.now() / 1000),
    model,
    content,
    reasoning: reasoning ? reasoning : null,
    toolCalls,
    finishReason,
    usage,
  };
}

/** PATCH (tools.2): last user message's text, used as the image prompt. */
function lastUserText(messages: unknown): string {
  if (!Array.isArray(messages)) return "";
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i] as Json;
    if (!isPlainObject(m) || m.role !== "user") continue;
    if (typeof m.content === "string" && m.content.trim()) return m.content;
    if (Array.isArray(m.content)) {
      const t = m.content
        .filter((p): p is Json => isPlainObject(p) && p.type === "text" && typeof p.text === "string")
        .map((p) => p.text as string)
        .join("\n")
        .trim();
      if (t) return t;
    }
  }
  return "";
}

/** PATCH (tools.2): build an aiProxy image invocation from a chat body. */
function buildImageEvent(body: ChatCompletionsBody): Json {
  const event: Json = { action: "image", model: IMAGE_MODEL_ID, prompt: lastUserText(body.messages) };
  const size = (body as unknown as Json).size;
  if (typeof size === "string" && /^\d{3,4}x\d{3,4}$/.test(size)) event.size = size;
  return event;
}

/** PATCH (tools.2): shape an aiProxy image reply into a chat completion. */
function normalizeImageCompletion(value: unknown): NormalizedCompletion | null {
  if (!isPlainObject(value) || !Array.isArray(value.data) || value.data.length === 0) return null;
  const first = value.data[0];
  if (!isPlainObject(first) || typeof first.url !== "string" || !first.url) return null;
  const url = first.url;
  let content = `![生成的图片](${url})\n\n[打开原图](${url})`;
  if (typeof first.revised_prompt === "string" && first.revised_prompt) {
    content += `\n\n（实际提示词：${first.revised_prompt}）`;
  }
  return {
    id: `chatcmpl-${Date.now().toString(36)}`,
    created: Math.floor(Date.now() / 1000),
    model: IMAGE_MODEL_ID,
    content,
    reasoning: null,
    toolCalls: null,
    finishReason: "stop",
    usage: null,
  };
}

interface NormalizedCompletion {
  id: string;
  created: number;
  model: string; // canonical model id used upstream
  content: string;
  reasoning: string | null; // PATCH (tools.5): reasoning_content from aiProxy v2.2.7+
  toolCalls: Json[] | null; // PATCH: OpenAI-style tool_calls from aiProxy v2+
  finishReason: string;
  usage: { prompt_tokens: number; completion_tokens: number; total_tokens: number } | null;
}

/**
 * Validate the aiProxy reply (an OpenAI Chat Completions object) well enough
 * to adapt it. Returns null when the shape is unusable.
 */
function normalizeCompletion(value: unknown): NormalizedCompletion | null {
  if (!isPlainObject(value)) return null;
  const choices = Array.isArray(value.choices) ? value.choices : null;
  if (!choices || choices.length === 0) return null;
  const first = choices[0];
  if (!isPlainObject(first)) return null;
  const message = isPlainObject(first.message) ? first.message : null;
  const content = message && typeof message.content === "string" ? message.content : "";
  // PATCH (tools.5): keep reasoning_content so clients can show thinking time.
  const reasoning =
    message && typeof message.reasoning_content === "string" && message.reasoning_content
      ? message.reasoning_content
      : null;
  // PATCH: keep structured tool_calls instead of dropping them.
  const toolCalls =
    message && Array.isArray(message.tool_calls) && message.tool_calls.length > 0
      ? (message.tool_calls.filter(isPlainObject) as Json[])
      : null;
  const finishReason = typeof first.finish_reason === "string" ? first.finish_reason : "stop";
  const usage = isPlainObject(value.usage)
    ? {
        prompt_tokens: typeof value.usage.prompt_tokens === "number" ? value.usage.prompt_tokens : 0,
        completion_tokens: typeof value.usage.completion_tokens === "number" ? value.usage.completion_tokens : 0,
        total_tokens: typeof value.usage.total_tokens === "number" ? value.usage.total_tokens : 0,
      }
    : null;
  return {
    id: typeof value.id === "string" ? value.id : `chatcmpl-${Date.now().toString(36)}`,
    created: typeof value.created === "number" ? value.created : Math.floor(Date.now() / 1000),
    model: typeof value.model === "string" ? value.model : "",
    content,
    reasoning,
    toolCalls: toolCalls && toolCalls.length > 0 ? toolCalls : null,
    finishReason,
    usage,
  };
}

function chunkFrame(base: { id: string; created: number; model: string }, delta: Json, finishReason: string | null, usage?: Json): Json {
  const frame: Json = {
    id: base.id,
    object: "chat.completion.chunk",
    created: base.created,
    model: base.model,
    choices: [
      {
        index: 0,
        delta,
        finish_reason: finishReason,
      },
    ],
  };
  if (usage) frame.usage = usage;
  return frame;
}

/**
 * Synthesize an SSE stream from the one-shot completion. Frames follow the
 * OpenAI Chat Completions streaming format: a role chunk, content chunks
 * (split on code-point boundaries), a final chunk carrying finish_reason and
 * usage, then the `data: [DONE]` sentinel.
 */
/**
 * PATCH (tools.7): shared frame emitter for a normalized completion.
 * Frame order: optional role frame, reasoning chunks (optional), content
 * chunks, tool_call frames, final finish/usage frame.
 */
function emitCompletion(
  send: (frame: Json) => void,
  base: { id: string; created: number; model: string },
  completion: NormalizedCompletion,
  opts: { roleFrame: boolean; reasoning: boolean },
): void {
  if (opts.roleFrame) {
    send(chunkFrame(base, { role: "assistant", content: "" }, null));
  }
  if (opts.reasoning && completion.reasoning) {
    for (const piece of chunkText(completion.reasoning, SSE_CHUNK_CHARS)) {
      send(chunkFrame(base, { reasoning_content: piece }, null));
    }
  }
  for (const piece of chunkText(completion.content, SSE_CHUNK_CHARS)) {
    send(chunkFrame(base, { content: piece }, null));
  }
  if (completion.toolCalls) {
    completion.toolCalls.forEach((call, i) => {
      const fn = isPlainObject(call.function) ? call.function : {};
      send(
        chunkFrame(
          base,
          {
            tool_calls: [
              {
                index: i,
                id: typeof call.id === "string" ? call.id : `call_${i}`,
                type: "function",
                function: {
                  name: typeof fn.name === "string" ? fn.name : "",
                  arguments: "",
                },
              },
            ],
          },
          null,
        ),
      );
      send(
        chunkFrame(
          base,
          {
            tool_calls: [
              {
                index: i,
                function: {
                  arguments: typeof fn.arguments === "string" ? fn.arguments : "",
                },
              },
            ],
          },
          null,
        ),
      );
    });
  }
  send(
    chunkFrame(
      base,
      {},
      completion.finishReason || "stop",
      completion.usage ? { ...completion.usage } : undefined,
    ),
  );
}

function sseResponse(completion: NormalizedCompletion, echoModel: string): Response {
  const base = { id: completion.id, created: completion.created, model: echoModel };
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const send = (frame: Json) => {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(frame)}\n\n`));
      };
      try {
        emitCompletion(send, base, completion, { roleFrame: true, reasoning: true });
        controller.enqueue(encoder.encode("data: [DONE]\n\n"));
        controller.close();
      } catch (error) {
        // Consumer went away (agent aborted); drain quietly.
        try {
          controller.close();
        } catch {
          /* already closed */
        }
        void error;
      }
    },
  });
  return new Response(stream, {
    status: 200,
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache",
      "x-accel-buffering": "no",
    },
  });
}

/**
 * PATCH (tools.7): early-streaming response. The one-shot version above can
 * only start streaming AFTER the function returns, so a client that times
 * the reasoning phase from the first reasoning delta measures ~0.1 s no
 * matter how long the function actually thought (seen live in aicode:
 * "思考完成（耗时 0.1 秒）" for a half-minute image round). This variant
 * opens the stream immediately, emits the role frame and a first reasoning
 * delta right away, and only then awaits the function; the completion
 * frames follow when it returns, so the client's measured thinking time
 * tracks the real wait.
 */
function earlySseResponse(
  echoModel: string,
  produce: () => Promise<NormalizedCompletion>,
): Response {
  const encoder = new TextEncoder();
  const streamId = `chatcmpl-${Date.now().toString(36)}`;
  const created = Math.floor(Date.now() / 1000);
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const base = { id: streamId, created, model: echoModel };
      const send = (frame: Json) => {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(frame)}\n\n`));
      };
      try {
        send(chunkFrame(base, { role: "assistant", content: "" }, null));
        send(chunkFrame(base, { reasoning_content: "思考中…" }, null));
      } catch {
        /* consumer went away before we even started */
      }
      produce().then(
        (completion) => {
          try {
            emitCompletion(send, base, completion, { roleFrame: false, reasoning: true });
            controller.enqueue(encoder.encode("data: [DONE]\n\n"));
            controller.close();
          } catch {
            try {
              controller.close();
            } catch {
              /* already closed */
            }
          }
        },
        (error) => {
          try {
            const msg = error instanceof Error ? error.message : "unknown error";
            send(chunkFrame(base, { content: `（请求失败：${msg}）` }, null));
            send(chunkFrame(base, {}, "stop"));
            controller.enqueue(encoder.encode("data: [DONE]\n\n"));
            controller.close();
          } catch {
            try {
              controller.close();
            } catch {
              /* already closed */
            }
          }
        },
      );
    },
  });
  return new Response(stream, {
    status: 200,
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache",
      "x-accel-buffering": "no",
    },
  });
}

function jsonCompletionResponse(completion: NormalizedCompletion, echoModel: string): Response {
  // PATCH: surface tool_calls so the agent can actually execute them.
  const message: Json = {
    role: "assistant",
    content: completion.toolCalls && completion.content === "" ? null : completion.content,
  };
  if (completion.toolCalls) message.tool_calls = completion.toolCalls;
  if (completion.reasoning) message.reasoning_content = completion.reasoning;
  const payload: Json = {
    id: completion.id,
    object: "chat.completion",
    created: completion.created,
    model: echoModel,
    choices: [
      {
        index: 0,
        message,
        finish_reason: completion.finishReason || "stop",
      },
    ],
  };
  if (completion.usage) payload.usage = completion.usage;
  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

/* ------------------------------------------------------------------ *
 * Account configuration (login metadata > plugin options > defaults). *
 * ------------------------------------------------------------------ */

function readMetadataString(metadata: Json | undefined, key: string): string | undefined {
  const value = metadata?.[key];
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function resolveAccountConfig(
  auth: AuthData | undefined | null,
  options: PluginOptions | undefined,
  inputMagpieOptions: Json | undefined,
): AccountConfig | null {
  const apiKey = typeof auth?.key === "string" && auth.key.length > 0 ? auth.key : null;
  if (!apiKey) return null;

  const metadata = isPlainObject(auth?.metadata) ? auth.metadata : undefined;
  const mergedOptions: Json = { ...(inputMagpieOptions ?? {}), ...(options ?? {}) };

  const envId = readMetadataString(metadata, "envId") ?? readMetadataString(mergedOptions, "envId");
  if (!envId || !isValidEnvId(envId)) return null;

  const functionName = readMetadataString(metadata, "functionName")
    ?? readMetadataString(mergedOptions, "functionName")
    ?? DEFAULT_FUNCTION_NAME;
  if (!isValidFunctionName(functionName)) return null;

  const regionRaw = readMetadataString(metadata, "region") ?? readMetadataString(mergedOptions, "region");
  const region: "cn" | "intl" = regionRaw === "intl" ? "intl" : "cn";

  const timeoutRaw = mergedOptions.timeoutMs;
  const timeoutMs =
    typeof timeoutRaw === "number" && Number.isFinite(timeoutRaw) && timeoutRaw >= 250 && timeoutRaw <= 900_000
      ? timeoutRaw
      : DEFAULT_TIMEOUT_MS;

  const gatewayBaseRaw = readMetadataString(mergedOptions, "gatewayBaseUrl");

  // PATCH (tools.10): optional true-streaming endpoint config. Read from
  // the same places as gatewayBaseUrl (auth metadata wins over options).
  const streamBaseRaw = readMetadataString(metadata, "streamBaseUrl") ?? readMetadataString(mergedOptions, "streamBaseUrl");
  const streamAccessKeyRaw = readMetadataString(metadata, "streamAccessKey") ?? readMetadataString(mergedOptions, "streamAccessKey");

  return {
    apiKey,
    envId,
    functionName,
    region,
    timeoutMs,
    gatewayBaseUrl: gatewayBaseRaw,
    streamBaseUrl: streamBaseRaw ? streamBaseRaw.replace(/\/+$/, "") : undefined,
    streamAccessKey: streamAccessKeyRaw,
  };
}

/* ------------------------------------------------------------------ *
 * The bridge fetch (loader.fetch implementation).                    *
 * ------------------------------------------------------------------ */

function decodeBody(body: unknown): string {
  if (typeof body === "string") return body;
  if (body instanceof Uint8Array) return new TextDecoder().decode(body);
  if (body instanceof ArrayBuffer) return new TextDecoder().decode(new Uint8Array(body));
  return "";
}

interface BridgeContext {
  cfg: AccountConfig;
  log: Logger;
}

/**
 * PATCH (tools.10): bridge fetch for the formal HTTP streaming function
 * (used only when `streamBaseUrl` is configured and the model is not the
 * image model). Sends a plain OpenAI Chat Completions body and:
 * - SSE upstream + streaming agent -> true chunk-by-chunk passthrough;
 * - SSE upstream + non-streaming agent -> folded into one completion;
 * - JSON upstream (delegated image/takeover turns) -> the same JSON
 *   adaptation as the event path (error envelope mapping included),
 *   synthesizing SSE only when the agent asked for streaming.
 */
async function streamBridgeFetch(
  ctx: BridgeContext,
  body: ChatCompletionsBody,
  model: string,
  rawModel: string,
  init: { method?: string; headers?: unknown; body?: unknown; signal?: AbortSignal } | undefined,
  startedAt: number,
): Promise<Response> {
  const { cfg, log } = ctx;
  const url = streamUrl(cfg);
  if (!url) {
    return errorResponse(500, "streamBaseUrl is configured but no stream URL could be built.", { code: "STREAM_CONFIG" });
  }
  const wantStream = body.stream === true;
  const payload = JSON.stringify(buildStreamChatBody(body, model));
  const payloadBytes = new TextEncoder().encode(payload).byteLength;
  if (payloadBytes > DEFAULT_MAX_EVENT_BYTES) {
    return errorResponse(
      413,
      `Conversation payload too large (${payloadBytes} bytes; limit ${DEFAULT_MAX_EVENT_BYTES} bytes). Trim the history and retry.`,
      { code: "PAYLOAD_TOO_LARGE" },
    );
  }
  log("debug", `stream invoke model=${model} stream=${wantStream} bytes=${payloadBytes}`);

  const timeoutSignal = AbortSignal.timeout(cfg.timeoutMs);
  const signal = combineSignals(init?.signal, timeoutSignal);
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "text/event-stream, application/json",
    "user-agent": USER_AGENT,
    authorization: `Bearer ${cfg.apiKey}`,
  };
  if (cfg.streamAccessKey) headers["x-stream-key"] = cfg.streamAccessKey;

  let upstream: Response;
  try {
    upstream = await fetch(url, { method: "POST", headers, body: payload, signal });
  } catch (error) {
    if (init?.signal?.aborted) {
      // The agent cancelled; propagate the abort so the gateway cleans up.
      throw error;
    }
    if (timeoutSignal.aborted) {
      log("warn", `stream invoke timeout after ${cfg.timeoutMs} ms (model=${model})`);
      return errorResponse(
        504,
        `CloudBase streaming function timed out after ${Math.round(cfg.timeoutMs / 1000)} s. Raise options.timeoutMs.`,
        { code: "INVOKE_TIMEOUT" },
      );
    }
    const reason = error instanceof Error ? truncate(error.message, 200) : "unknown network error";
    log("error", `stream invoke network failure: ${reason}`);
    return errorResponse(502, `Could not reach the CloudBase streaming function: ${reason}`, { code: "NETWORK_ERROR" });
  }

  if (!upstream.ok) {
    const text = await upstream.text().catch(() => "");
    let parsed: unknown = null;
    try {
      parsed = JSON.parse(text);
    } catch {
      /* not JSON: fall through to the gateway mapper */
    }
    if (isPlainObject(parsed) && isPlainObject(parsed.error)) {
      // OpenAI-style error envelope from the HTTP function itself.
      const msg = typeof parsed.error.message === "string" ? truncate(parsed.error.message, 400) : `HTTP ${upstream.status}`;
      const code = typeof parsed.error.code === "string" ? parsed.error.code : String(upstream.status);
      // The HTTP function's 401 means a stream access-key mismatch, not
      // a dead CloudBase login; surfacing 401 would make the gateway
      // discard a healthy login (see the header contract), so map to 502.
      const status = upstream.status === 401 ? 502 : upstream.status;
      log("warn", `stream invoke failed status=${upstream.status} code=${code}`);
      return errorResponse(status, msg, { code });
    }
    const mapped = mapGatewayError(upstream.status, parseGatewayErrorBody(text));
    log("warn", `stream invoke failed status=${upstream.status} (gateway-shaped error)`);
    return mapped;
  }

  const contentType = upstream.headers.get("content-type") ?? "";
  if (contentType.includes("text/event-stream")) {
    if (wantStream && upstream.body) {
      // True passthrough: the function's frames are already OpenAI
      // chunks terminated by [DONE]; forward the body untouched.
      log("info", `stream passthrough open model=${model} ${Date.now() - startedAt} ms to first headers`);
      return new Response(upstream.body, {
        status: 200,
        headers: {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-cache",
          "x-accel-buffering": "no",
        },
      });
    }
    const text = await upstream.text();
    const folded = foldSseToCompletion(text, model);
    if (!folded) {
      log("error", "streaming function returned an unreadable SSE body");
      return errorResponse(502, "Streaming function returned an unreadable SSE body.", { code: "INVALID_FUNCTION_RESPONSE" });
    }
    log("info", `stream folded model=${model} ${Date.now() - startedAt} ms`);
    return jsonCompletionResponse(folded, rawModel);
  }

  // JSON upstream: the HTTP function delegated this turn to aiProxy
  // (image intent / takeover) and answered with a one-shot completion.
  const responseText = await upstream.text();
  let functionResult: unknown;
  try {
    functionResult = JSON.parse(responseText);
  } catch {
    log("error", "streaming function returned non-JSON body");
    return errorResponse(
      502,
      `Streaming function returned a non-JSON body (starts with: ${truncate(responseText.slice(0, 24), 60)}).`,
      { code: "INVALID_FUNCTION_JSON" },
    );
  }
  if (isPlainObject(functionResult) && isPlainObject(functionResult.error)) {
    const mapped = mapFunctionError(functionResult.error as Json, upstream.headers.get("x-request-id") ?? undefined);
    log("warn", `streaming function error envelope: ${typeof (functionResult.error as Json).code === "string" ? (functionResult.error as Json).code : "unknown"}`);
    return mapped;
  }
  const completion = normalizeCompletion(functionResult);
  if (!completion) {
    log("error", "streaming function reply is not a Chat Completions object");
    return errorResponse(
      502,
      "Streaming function reply is missing `choices[0].message`.",
      { code: "INVALID_FUNCTION_RESPONSE" },
    );
  }
  log("info", `stream json model=${model} ${Date.now() - startedAt} ms`);
  return wantStream ? sseResponse(completion, rawModel) : jsonCompletionResponse(completion, rawModel);
}

async function bridgeFetch(this: BridgeContext, input: unknown, init?: { method?: string; headers?: unknown; body?: unknown; signal?: AbortSignal }): Promise<Response> {
  const { cfg, log } = this;
  const startedAt = Date.now();

  const method = (init?.method ?? "GET").toUpperCase();
  if (method !== "POST") {
    return errorResponse(405, `CloudBase Bridge only handles POST requests (got ${method}).`, { code: "METHOD_NOT_ALLOWED" });
  }

  // Parse the gateway-converted Chat Completions body.
  let parsedBody: unknown;
  const rawBody = decodeBody(init?.body);
  try {
    parsedBody = JSON.parse(rawBody);
  } catch {
    return errorResponse(400, "Request body is not valid JSON (expected a Chat Completions object).", { code: "INVALID_REQUEST" });
  }
  if (!isPlainObject(parsedBody) || typeof parsedBody.model === "undefined" || !Array.isArray(parsedBody.messages)) {
    return errorResponse(400, "Request body must be a Chat Completions object with `model` and `messages`.", { code: "INVALID_REQUEST" });
  }
  const body = parsedBody as unknown as ChatCompletionsBody;

  const rawModel = typeof body.model === "string" ? body.model : String(body.model ?? "");
  const model = normalizeModel(rawModel);
  if (!model) {
    return errorResponse(400, "Missing model id after removing the provider prefix.", { code: "INVALID_REQUEST" });
  }
  if (!(model in MODEL_CATALOG)) {
    const known = Object.keys(MODEL_CATALOG).join(", ");
    return errorResponse(
      404,
      `Model "${truncate(model, 64)}" is not in the CloudBase Bridge catalog. Known models: ${known}.`,
      { code: "MODEL_NOT_ALLOWED" },
    );
  }

  const stream = body.stream === true;
  // PATCH (tools.10): with a streaming endpoint configured, chat models
  // go to the formal HTTP function (true SSE passthrough). The image
  // model keeps the event-invoke path below.
  if (cfg.streamBaseUrl && model !== IMAGE_MODEL_ID) {
    return streamBridgeFetch({ cfg, log }, body, model, rawModel, init, startedAt);
  }
  // PATCH (tools.2): the image model turns the chat into an image call.
  const event = model === IMAGE_MODEL_ID ? buildImageEvent(body) : buildInvokeEvent(body, model);
  const payload = JSON.stringify(event);
  // Measure real UTF-8 bytes: string .length counts UTF-16 code units and
  // under-reports CJK content (each CJK char is typically 3 bytes but 1-2 units).
  const payloadBytes = new TextEncoder().encode(payload).byteLength;
  if (payloadBytes > DEFAULT_MAX_EVENT_BYTES) {
    return errorResponse(
      413,
      `Conversation payload too large (${payloadBytes} bytes; limit ${DEFAULT_MAX_EVENT_BYTES} bytes). Trim the history and retry.`,
      { code: "PAYLOAD_TOO_LARGE" },
    );
  }

  log("debug", `invoke ${cfg.functionName} model=${model} stream=${stream} bytes=${payloadBytes}`);

  // PATCH (tools.7): the invoke runs inside a closure so streaming
  // requests can open the SSE stream first (earlySseResponse) and run
  // it in the background; error paths keep returning plain Responses,
  // which the streaming caller converts into an in-stream error line.
  const runInvoke = async (): Promise<NormalizedCompletion | Response> => {
  const timeoutSignal = AbortSignal.timeout(cfg.timeoutMs);
  const signal = combineSignals(init?.signal, timeoutSignal);

  let upstream: Response;
  try {
    upstream = await fetch(invokeUrl(cfg), {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
        "user-agent": USER_AGENT,
        // The CloudBase API Key travels only in this request header, which is
        // built here and never logged. Incoming gateway headers (which may
        // carry it as well) are ignored, not echoed.
        authorization: `Bearer ${cfg.apiKey}`,
      },
      body: payload,
      signal,
    });
  } catch (error) {
    if (init?.signal?.aborted) {
      // The agent cancelled; propagate the abort so the gateway cleans up.
      throw error;
    }
    if (timeoutSignal.aborted) {
      log("warn", `invoke timeout after ${cfg.timeoutMs} ms (model=${model})`);
      return errorResponse(
        504,
        `CloudBase function invocation timed out after ${Math.round(cfg.timeoutMs / 1000)} s. Raise the aiProxy timeout (recommended 120 s) or options.timeoutMs.`,
        { code: "INVOKE_TIMEOUT" },
      );
    }
    const reason = error instanceof Error ? truncate(error.message, 200) : "unknown network error";
    log("error", `invoke network failure: ${reason}`);
    return errorResponse(502, `Could not reach the CloudBase gateway: ${reason}`, { code: "NETWORK_ERROR" });
  }

  if (!upstream.ok) {
    const text = await upstream.text().catch(() => "");
    const mapped = mapGatewayError(upstream.status, parseGatewayErrorBody(text));
    log("warn", `invoke failed status=${upstream.status} code=${upstream.headers.get("x-request-id") ?? "-"}`);
    return mapped;
  }

  const responseText = await upstream.text();
  let functionResult: unknown;
  try {
    functionResult = JSON.parse(responseText);
  } catch {
    log("error", "aiProxy returned non-JSON body");
    return errorResponse(
      502,
      `aiProxy returned a non-JSON body (starts with: ${truncate(responseText.slice(0, 24), 60)}). Redeploy the function from this repository.`,
      { code: "INVALID_FUNCTION_JSON" },
    );
  }

  // aiProxy error envelope (it always reports failures inside HTTP 200).
  if (isPlainObject(functionResult) && isPlainObject(functionResult.error)) {
    const mapped = mapFunctionError(functionResult.error as Json, upstream.headers.get("x-request-id") ?? undefined);
    log("warn", `aiProxy error envelope: ${typeof (functionResult.error as Json).code === "string" ? (functionResult.error as Json).code : "unknown"}`);
    return mapped;
  }

  const completion =
    model === IMAGE_MODEL_ID ? normalizeImageCompletion(functionResult) : normalizeCompletion(functionResult);
  if (!completion) {
    log("error", "aiProxy reply is not a Chat Completions object");
    return errorResponse(
      502,
      "aiProxy reply is missing `choices[0].message`. Make sure the deployed aiProxy matches this plugin version (see docs/deploy-aiproxy.md).",
      { code: "INVALID_FUNCTION_RESPONSE" },
    );
  }

    return completion;
  };

  // PATCH (tools.7): streaming requests open the SSE stream immediately so
  // the client's thinking timer measures the real function wait. An
  // already-aborted request must still reject like native fetch (the
  // in-stream error fallback must not swallow that contract).
  if (stream && init?.signal?.aborted) {
    throw (init.signal as AbortSignal).reason ?? new Error("The operation was aborted");
  }
  if (stream) {
    return earlySseResponse(rawModel, async () => {
      const outcome = await runInvoke();
      if (outcome instanceof Response) {
        let msg = `HTTP ${outcome.status}`;
        try {
          const parsedErr: unknown = JSON.parse(await outcome.text());
          if (isPlainObject(parsedErr) && isPlainObject(parsedErr.error) && typeof parsedErr.error.message === "string") {
            msg = parsedErr.error.message;
          }
        } catch {
          /* keep the status-based message */
        }
        throw new Error(msg);
      }
      const durationMs = Date.now() - startedAt;
      const totalTokens = outcome.usage?.total_tokens;
      log(
        "info",
        `invoke ok model=${model} stream=${stream} ${durationMs} ms tokens=${typeof totalTokens === "number" ? totalTokens : "n/a"}`,
      );
      return outcome;
    });
  }

  const outcome = await runInvoke();
  if (outcome instanceof Response) return outcome;
  const completion = outcome;

  const durationMs = Date.now() - startedAt;
  const totalTokens = completion.usage?.total_tokens;
  log(
    "info",
    `invoke ok model=${model} stream=${stream} ${durationMs} ms tokens=${typeof totalTokens === "number" ? totalTokens : "n/a"}`,
  );

  // Echo the model id exactly as the agent requested it (prefix included)
  // so clients keep seeing the identity they asked for.
  return jsonCompletionResponse(completion, rawModel);
}

/* ------------------------------------------------------------------ *
 * Ping (used by provider.models to refine the per-account list).     *
 * ------------------------------------------------------------------ */

interface PingResult {
  ok?: boolean;
  service?: string;
  version?: string;
  env?: string | null;
  models?: unknown;
}

async function invokePing(cfg: AccountConfig): Promise<PingResult> {
  const upstream = await fetch(invokeUrl(cfg), {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json",
      "user-agent": USER_AGENT,
      authorization: `Bearer ${cfg.apiKey}`,
    },
    body: JSON.stringify({ action: "ping" }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!upstream.ok) {
    throw new Error(`ping failed with HTTP ${upstream.status}`);
  }
  const parsed: unknown = await upstream.json();
  if (!isPlainObject(parsed) || parsed.ok !== true) {
    throw new Error("ping returned an unexpected body");
  }
  return parsed as PingResult;
}

/* ------------------------------------------------------------------ *
 * Plugin entry.                                                      *
 * ------------------------------------------------------------------ */

function makeLogger(input: PluginInput | undefined): Logger {
  const appLog = input?.client?.app?.log;
  return (level, message) => {
    if (typeof appLog !== "function") return;
    void Promise.resolve(
      appLog({ level, message, service: "cloudbase-bridge" }),
    ).catch(() => {
      /* logging must never break requests */
    });
  };
}

/**
 * Magpie/OpenCode plugin entry. Only this function and the `_internal`
 * object are exported from the module (every exported *function* is loaded
 * as a plugin by the host).
 */
export const CloudbaseBridge = async (
  input: PluginInput = {},
  options: PluginOptions = {},
) => {
  const log = makeLogger(input);
  const magpieOptions = input?.magpie?.options;

  const hooks = {
    config: async (cfg: { provider?: Record<string, Json> } & Json) => {
      cfg.provider ??= {};
      cfg.provider[PROVIDER_ID] ??= {
        name: "CloudBase Bridge",
        // PATCH (tools.12): ask the gateway to relay the client's request
        // to our fetch exactly as sent. Upstream magpie (2026-12-05 main)
        // only does that for providers whose config entry declares
        // `passthrough: true` (host reads cfg.passthrough in info());
        // without it the gateway rebuilds the request body and the
        // aiProxy function's last-user-message image-intent detection
        // silently stops firing, so drawing requests degrade to plain
        // chat. The assignment after this block covers a pre-existing
        // provider entry, where `??=` alone would not add the flag.
        passthrough: true,
        // Chat Completions is the API the gateway speaks to our fetch.
        npm: "@ai-sdk/openai-compatible",
        // loader.baseURL always overrides this; keep a harmless placeholder.
        api: `https://placeholder${GATEWAY_SUFFIX_CN}/v1`,
        models: Object.fromEntries(
          Object.entries(MODEL_CATALOG).map(([id, spec]) => [
            id,
            {
              name: spec.name,
              limit: { context: spec.context, output: spec.output },
              tool_call: true,
              // PATCH (tools.6): declare reasoning support, otherwise the
              // client never renders the thinking block / thinking time
              // even when reasoning_content deltas are streamed.
              reasoning: true,
              ...(spec.verified ? {} : { disabled: true }),
            },
          ]),
        ),
      };
      // PATCH (tools.12): see the passthrough note in the defaults above;
      // a pre-existing provider entry keeps its own fields, it only gains
      // the flag the new gateway requires.
      cfg.provider[PROVIDER_ID].passthrough = true;
    },

    auth: {
      provider: PROVIDER_ID,
      methods: [
        {
          type: "api",
          label: "CloudBase API Key (server-side)",
          placeholder: "Paste your CloudBase server API Key",
          prompts: [
            {
              type: "text",
              key: "envId",
              message: "CloudBase 环境 ID / Environment ID (e.g. cloud1-2a3b4c5d6e7f)",
              validate: (value: unknown) => {
                const v = typeof value === "string" ? value.trim() : "";
                if (!isValidEnvId(v)) return "Environment ID must be 3-64 characters: letters, digits, - or _";
                return undefined;
              },
            },
            {
              type: "select",
              key: "region",
              message: "环境区域 / Environment region",
              options: [
                { label: "中国大陆 (default)", value: "cn" },
                { label: "国际站 (Singapore etc.)", value: "intl" },
              ],
            },
            {
              type: "text",
              key: "functionName",
              message: `云函数名 / Cloud function name (press Enter for "${DEFAULT_FUNCTION_NAME}")`,
              validate: (value: unknown) => {
                const v = typeof value === "string" ? value.trim() : "";
                if (v.length === 0) return undefined; // empty -> default
                if (!isValidFunctionName(v)) return "Function names must match ^[a-zA-Z][a-zA-Z0-9_-]{0,58}[a-zA-Z0-9]$";
                return undefined;
              },
            },
            {
              // PATCH (tools.11): tools.10 taught the fetch path to read
              // streamBaseUrl from account metadata but never declared a
              // prompt for it, so users had no field to type it into.
              type: "text",
              key: "streamBaseUrl",
              message: "流式入口地址 / Streaming endpoint base URL (optional; e.g. https://<envId>-<id>.ap-shanghai.app.tcloudbase.com/aiproxy-formal; leave empty = no streaming)",
              validate: (value: unknown) => {
                const v = typeof value === "string" ? value.trim() : "";
                if (v.length === 0) return undefined; // empty -> streaming off
                let u: URL;
                try { u = new URL(v); } catch { return "Must be a valid URL"; }
                if (u.protocol !== "https:" && u.protocol !== "http:") return "Must be an http(s) URL";
                return undefined;
              },
            },
          ] as unknown as Array<Record<string, unknown>>,
        },
      ],

      async loader(getAuth: () => Promise<AuthData | undefined>) {
        const auth = await getAuth().catch(() => undefined);
        const cfg = resolveAccountConfig(auth, options, magpieOptions);
        if (!cfg) return {};
        if (cfg.gatewayBaseUrl) {
          log("debug", "gatewayBaseUrl override active (testing only)");
        }
        const context: BridgeContext = { cfg, log };
        return {
          baseURL: gatewayBase(cfg),
          fetch: bridgeFetch.bind(context),
        };
      },
    },

    provider: {
      id: PROVIDER_ID,

      /**
       * Refine the per-account model list from aiProxy's allowlist
       * (`{ action: "ping" }`). On any failure keep provider.models so
       * Magpie falls back gracefully, per the plugin docs.
       */
      async models(provider: { models?: Record<string, Json> }, ctx?: { auth?: AuthData }) {
        const base = provider.models ?? {};
        const cfg = resolveAccountConfig(ctx?.auth, options, magpieOptions);
        if (!cfg) return base;
        try {
          const ping = await invokePing(cfg);
          const pingModels = Array.isArray(ping.models) ? ping.models.filter((m): m is string => typeof m === "string") : [];
          if (pingModels.length === 0) return base;
          const out: Record<string, Json> = {};
          for (const id of pingModels) {
            const known = MODEL_CATALOG[id];
            const entry: Json = base[id]
              ? { ...base[id] }
              : {
                  name: known?.name ?? id,
                  limit: { context: known?.context ?? 131_072, output: known?.output ?? 16_384 },
                  tool_call: true,
                  reasoning: true, // PATCH (tools.6): see config hook.
                };
            // The deployed function's allowlist explicitly accepts this id
            // (it just said so in the ping), so a static placeholder
            // `disabled` flag from the config-hook catalog must not survive.
            delete entry.disabled;
            out[id] = entry;
          }
          log("info", `account model list refreshed from aiProxy: ${pingModels.length} model(s)`);
          return out;
        } catch (error) {
          const reason = error instanceof Error ? truncate(error.message, 160) : "unknown";
          log("warn", `aiProxy ping failed, keeping static model list: ${reason}`);
          return base;
        }
      },
    },
  };

  return hooks;
};

/* ------------------------------------------------------------------ *
 * Test surface. An object (never a function), so the host will not   *
 * treat it as a plugin; this is the pattern recommended by the       *
 * official Magpie plugin docs.                                       *
 * ------------------------------------------------------------------ */

export const _internal = {
  PLUGIN_VERSION,
  PROVIDER_ID,
  DEFAULT_FUNCTION_NAME,
  DEFAULT_TIMEOUT_MS,
  DEFAULT_MAX_EVENT_BYTES,
  MODEL_CATALOG,
  isValidEnvId,
  isValidFunctionName,
  gatewayBase,
  invokeUrl,
  normalizeModel,
  resolveAccountConfig,
  buildInvokeEvent,
  buildStreamChatBody,
  foldSseToCompletion,
  streamUrl,
  sanitizeMessages,
  normalizeCompletion,
  chunkText,
  sseResponse,
  earlySseResponse,
  jsonCompletionResponse,
  errorResponse,
  mapGatewayError,
  mapFunctionError,
  combineSignals,
};
