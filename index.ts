#!/usr/bin/env bun
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { createHmac } from "node:crypto";
import { existsSync, statSync, readFileSync } from "node:fs";

const BASE_URL = (process.env.SAFETRADE_BASE_URL || "https://safe.trade/api/v2").replace(/\/+$/u, "");
const OPENAPI_URL = process.env.SAFETRADE_OPENAPI_URL || `${BASE_URL}/trade/public/swagger.json`;
const KEYS_FILE = process.env.SAFETRADE_KEYS_FILE || "/home/cachybtw/.config/opencode/keys/safetrade.json";
const ALLOW_WITHDRAW = process.env.SAFETRADE_ALLOW_WITHDRAW === "true";
const DEFAULT_TIMEOUT_MS = 15000;
const MAX_TIMEOUT_MS = 60000;
const METHODS: Record<string, true> = { GET: true, POST: true, PUT: true, PATCH: true, DELETE: true };

type JsonObject = Record<string, unknown>;
type SecretPair = { apiKey: string; apiSecret: string };
type OpenApi = { paths?: Record<string, Record<string, unknown>>; definitions?: Record<string, unknown> };

let specPromise: Promise<OpenApi> | null = null;

function asObject(value: unknown): JsonObject {
  return value && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : {};
}

function asString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function asBool(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback;
}

function asTimeout(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return DEFAULT_TIMEOUT_MS;
  return Math.max(1000, Math.min(MAX_TIMEOUT_MS, Math.floor(value)));
}

function normalizePath(raw: unknown): string {
  const path = asString(raw).trim();
  if (!path.startsWith("/")) throw new Error("path must be relative and start with /, e.g. /trade/public/tickers");
  if (path.includes("..") || path.includes("\\") || /^\/\//u.test(path)) throw new Error("path must not contain traversal or host syntax");
  return path.replace(/\/+/gu, "/");
}

function normalizeMethod(raw: unknown): string {
  const method = asString(raw, "GET").toUpperCase();
  if (!METHODS[method]) throw new Error(`unsupported method: ${method}`);
  return method;
}

function loadSecrets(): SecretPair | null {
  const envKey = process.env.SAFETRADE_API_KEY;
  const envSecret = process.env.SAFETRADE_API_SECRET;
  if (envKey && envSecret) return { apiKey: envKey, apiSecret: envSecret };
  if (!existsSync(KEYS_FILE)) return null;

  const mode = statSync(KEYS_FILE).mode & 0o777;
  if ((mode & 0o077) !== 0) {
    throw new Error(`refusing to read ${KEYS_FILE}: file must not be group/world readable; run chmod 600 ${KEYS_FILE}`);
  }

  const parsed = JSON.parse(readFileSync(KEYS_FILE, "utf8")) as JsonObject;
  const apiKey = asString(parsed.apiKey || parsed.key || parsed.SAFETRADE_API_KEY);
  const apiSecret = asString(parsed.apiSecret || parsed.secret || parsed.SAFETRADE_API_SECRET);
  if (!apiKey || !apiSecret) throw new Error(`${KEYS_FILE} must contain apiKey/apiSecret or key/secret`);
  return { apiKey, apiSecret };
}

function authHeaders(): Record<string, string> {
  const secrets = loadSecrets();
  if (!secrets) throw new Error(`SafeTrade credentials missing. Set SAFETRADE_API_KEY/SAFETRADE_API_SECRET or create ${KEYS_FILE} with mode 600.`);
  const nonce = String(Date.now());
  const signature = createHmac("sha256", secrets.apiSecret).update(nonce + secrets.apiKey).digest("hex");
  return {
    "X-Auth-Apikey": secrets.apiKey,
    "X-Auth-Nonce": nonce,
    "X-Auth-Signature": signature,
    "Content-Type": "application/json;charset=utf-8"
  };
}

function isPublicPath(path: string): boolean {
  return path.startsWith("/trade/public/") || path === "/websocket/public";
}

function isWithdrawMutation(method: string, path: string): boolean {
  return method !== "GET" && (path === "/trade/account/withdraws" || path.startsWith("/trade/account/withdraws/"));
}

function templateToRegex(template: string): RegExp {
  const escaped = template.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&").replace(/\\\{[^/]+\\\}/gu, "[^/]+");
  return new RegExp(`^${escaped}$`, "u");
}

async function loadSpec(): Promise<OpenApi> {
  if (!specPromise) {
    specPromise = fetch(OPENAPI_URL, { headers: { accept: "application/json" } }).then(async (response) => {
      if (!response.ok) throw new Error(`OpenAPI fetch failed: HTTP ${response.status} ${await response.text()}`);
      return await response.json() as OpenApi;
    });
  }
  return specPromise;
}

async function findOperation(method: string, path: string): Promise<{ template: string; operation: JsonObject } | null> {
  const spec = await loadSpec();
  for (const [template, operations] of Object.entries(spec.paths || {})) {
    if (!templateToRegex(template).test(path)) continue;
    const operation = asObject((operations as JsonObject)[method.toLowerCase()]);
    if (Object.keys(operation).length > 0) return { template, operation };
  }
  return null;
}

function buildUrl(path: string, query: JsonObject): URL {
  const url = new URL(BASE_URL + path);
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined || value === null) continue;
    if (Array.isArray(value)) {
      for (const item of value) url.searchParams.append(key, String(item));
    } else {
      url.searchParams.set(key, String(value));
    }
  }
  return url;
}

async function safeTradeRequest(args: JsonObject): Promise<JsonObject> {
  const method = normalizeMethod(args.method);
  const path = normalizePath(args.path);
  const query = asObject(args.query);
  const body = args.body;
  const validate = asBool(args.validate, true);
  const timeoutMs = asTimeout(args.timeoutMs);
  const authMode = asString(args.auth, "auto");
  const confirmDangerous = asString(args.confirmDangerous);

  if (isWithdrawMutation(method, path) && (!ALLOW_WITHDRAW || confirmDangerous !== "ALLOW_WITHDRAW")) {
    throw new Error("withdraw mutation blocked. Set SAFETRADE_ALLOW_WITHDRAW=true and pass confirmDangerous=ALLOW_WITHDRAW to override.");
  }

  let matched: { template: string; operation: JsonObject } | null = null;
  if (validate) {
    matched = await findOperation(method, path);
    if (!matched) throw new Error(`not in SafeTrade OpenAPI spec: ${method} ${path}`);
  }

  const headers: Record<string, string> = { accept: "application/json" };
  const wantsAuth = authMode === "required" || (authMode === "auto" && !isPublicPath(path));
  if (authMode !== "none" && wantsAuth) Object.assign(headers, authHeaders());
  if (body !== undefined && method !== "GET") headers["Content-Type"] = "application/json;charset=utf-8";

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let response: Response;
  try {
    response = await fetch(buildUrl(path, query), {
      method,
      headers,
      body: body === undefined || method === "GET" ? undefined : JSON.stringify(body),
      signal: controller.signal
    });
  } finally {
    clearTimeout(timer);
  }

  const text = await response.text();
  let data: unknown = text;
  const contentType = response.headers.get("content-type") || "";
  if (text && contentType.includes("application/json")) {
    try { data = JSON.parse(text); } catch { data = text; }
  }

  return {
    ok: response.ok,
    status: response.status,
    statusText: response.statusText,
    method,
    path,
    matchedTemplate: matched?.template,
    data
  };
}

async function openApiLookup(args: JsonObject): Promise<JsonObject> {
  const spec = await loadSpec();
  const path = args.path === undefined ? "" : normalizePath(args.path);
  const method = args.method === undefined ? "" : normalizeMethod(args.method).toLowerCase();
  if (!path) {
    return {
      baseUrl: BASE_URL,
      openapiUrl: OPENAPI_URL,
      pathCount: Object.keys(spec.paths || {}).length,
      paths: Object.keys(spec.paths || {}).sort()
    };
  }
  const operations = Object.entries(spec.paths || {}).find(([template]) => templateToRegex(template).test(path));
  if (!operations) throw new Error(`path not found in OpenAPI spec: ${path}`);
  const [template, rawOps] = operations;
  const ops = asObject(rawOps);
  return method ? { template, method, operation: ops[method] || null } : { template, operations: ops };
}

const server = new Server({ name: "safetrade", version: "1.0.0" }, { capabilities: { tools: {} } });

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: "safetrade_openapi",
      description: "Read SafeTrade OpenAPI docs cached by this MCP. Use this before safetrade_request to discover paths, methods, params, and schemas. Optional path/method narrows to one operation.",
      inputSchema: {
        type: "object",
        properties: {
          path: { type: "string", description: "Optional SafeTrade API path, e.g. /trade/public/tickers/{market} or /trade/public/tickers/prlusdt." },
          method: { type: "string", description: "Optional HTTP method when path is supplied." }
        }
      }
    },
    {
      name: "safetrade_request",
      description: "Generic SafeTrade REST request executor. Reads credentials from env or ~/.config/opencode/keys/safetrade.json, signs private calls, validates against OpenAPI by default, and blocks withdraw mutations unless explicitly enabled.",
      inputSchema: {
        type: "object",
        properties: {
          method: { type: "string", description: "HTTP method: GET, POST, PUT, PATCH, DELETE. Default GET." },
          path: { type: "string", description: "Relative SafeTrade API path starting with /, e.g. /trade/public/tickers/prlusdt." },
          query: { type: "object", additionalProperties: true, description: "Query params." },
          body: { type: "object", additionalProperties: true, description: "JSON body for non-GET requests." },
          auth: { type: "string", enum: ["auto", "none", "required"], description: "auto signs non-public paths, none never signs, required always signs. Default auto." },
          validate: { type: "boolean", description: "Validate method/path against SafeTrade OpenAPI before sending. Default true." },
          timeoutMs: { type: "number", description: "Request timeout in ms. Default 15000, max 60000." },
          confirmDangerous: { type: "string", description: "Set to ALLOW_WITHDRAW only when SAFETRADE_ALLOW_WITHDRAW=true and intentionally using withdraw mutation endpoints." }
        },
        required: ["path"]
      }
    }
  ]
}));

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const args = asObject(request.params.arguments || {});
  try {
    if (request.params.name === "safetrade_openapi") {
      return { content: [{ type: "text", text: JSON.stringify(await openApiLookup(args), null, 2) }] };
    }
    if (request.params.name === "safetrade_request") {
      return { content: [{ type: "text", text: JSON.stringify(await safeTradeRequest(args), null, 2) }] };
    }
    throw new Error(`Unknown tool: ${request.params.name}`);
  } catch (error) {
    return { isError: true, content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }] };
  }
});

async function selfTest(): Promise<void> {
  const docs = await openApiLookup({ path: "/trade/public/tickers", method: "GET" });
  const tickers = await safeTradeRequest({ path: "/trade/public/tickers", auth: "none", validate: true, timeoutMs: 15000 });
  let withdrawGuardOk = false;
  try {
    await safeTradeRequest({ method: "POST", path: "/trade/account/withdraws", body: { currency: "ltc", amount: "0.1" } });
  } catch (error) {
    withdrawGuardOk = error instanceof Error && error.message.includes("withdraw mutation blocked");
  }
  console.log(JSON.stringify({ docsOk: Boolean(docs), requestOk: tickers.ok, status: tickers.status, withdrawGuardOk, baseUrl: BASE_URL }, null, 2));
}

if (process.argv.includes("--self-test")) {
  await selfTest();
} else {
  await server.connect(new StdioServerTransport());
}
