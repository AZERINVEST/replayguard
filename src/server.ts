import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createServer as createHttpServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { analyzeWithFireworks, enforceMigrationSafetyGate } from './core/fireworks-client.js';
import type { FireworksAnalysis } from './core/fireworks-client.js';
import { verifyMigrationSafety } from './core/migration-verifier.js';
import { parseSpec } from './core/openapi-diff.js';
import { runReplay } from './core/replay-engine.js';
import type { AnalysisReport, OpenAPISpec, ReplayFixture } from './core/types.js';
import { DEMO_PRESETS, getPresetById } from './demos/presets.js';
import type { DemoPreset } from './demos/presets.js';

/* ------------------------------------------------------------------ */
/* Constants                                                           */
/* ------------------------------------------------------------------ */

const SERVICE_NAME = 'replayguard';
const VERSION = '1.2.1';
const BUILD_COMMIT = process.env.RENDER_GIT_COMMIT || process.env.GITHUB_SHA || 'local';
const DEFAULT_MODEL = 'auto';
const MAX_BODY_BYTES = 1024 * 1024;
const MAX_FIXTURES = 200;
const ANALYZE_RATE_WINDOW_MS = 15 * 60 * 1000;
const ANALYZE_RATE_MAX_PER_IP = 60;
const FW_RATE_WINDOW_MS = 15 * 60 * 1000;
const FW_RATE_MAX_PER_IP = 20;
const FW_GLOBAL_HOURLY_MAX = 100;
const FW_CACHE_MAX = 64;
const MAX_BUCKET_ENTRIES = 1000;

const analyzeRateBuckets = new Map<string, { count: number; resetAt: number }>();
const fwRateBuckets = new Map<string, { count: number; resetAt: number }>();
let fwGlobalBucket = { count: 0, resetAt: Date.now() + 60 * 60 * 1000 };
const fwCache = new Map<string, FireworksAnalysis>();

function pruneBuckets(map: Map<string, { count: number; resetAt: number }>, now: number): void {
  if (map.size < MAX_BUCKET_ENTRIES) return;
  for (const [k, v] of map.entries()) {
    if (now >= v.resetAt) map.delete(k);
  }
  if (map.size >= MAX_BUCKET_ENTRIES) map.clear();
}

function getClientIp(req: IncomingMessage): string {
  const xff = req.headers['x-forwarded-for'];
  if (typeof xff === 'string' && xff.trim().length > 0) {
    // Use rightmost Render-appended IP (leftmost is client-spoofable)
    const parts = xff.split(',').map((s) => s.trim()).filter(Boolean);
    if (parts.length > 0) return parts[parts.length - 1];
  }
  return req.socket.remoteAddress || 'unknown';
}

function allowAnalyzeRequest(ip: string): boolean {
  const now = Date.now();
  pruneBuckets(analyzeRateBuckets, now);
  const entry = analyzeRateBuckets.get(ip);
  if (!entry || now >= entry.resetAt) {
    analyzeRateBuckets.set(ip, { count: 1, resetAt: now + ANALYZE_RATE_WINDOW_MS });
    return true;
  }
  if (entry.count >= ANALYZE_RATE_MAX_PER_IP) return false;
  entry.count += 1;
  return true;
}

function allowLiveFireworks(ip: string): boolean {
  const now = Date.now();
  pruneBuckets(fwRateBuckets, now);
  if (now >= fwGlobalBucket.resetAt) {
    fwGlobalBucket = { count: 0, resetAt: now + 60 * 60 * 1000 };
  }
  if (fwGlobalBucket.count >= FW_GLOBAL_HOURLY_MAX) return false;

  const entry = fwRateBuckets.get(ip);
  if (!entry || now >= entry.resetAt) {
    fwRateBuckets.set(ip, { count: 1, resetAt: now + FW_RATE_WINDOW_MS });
    fwGlobalBucket.count += 1;
    return true;
  }
  if (entry.count >= FW_RATE_MAX_PER_IP) {
    return false;
  }
  entry.count += 1;
  fwGlobalBucket.count += 1;
  return true;
}

function getCachedFireworks(key: string): FireworksAnalysis | undefined {
  const hit = fwCache.get(key);
  if (hit) {
    fwCache.delete(key);
    fwCache.set(key, hit);
  }
  return hit;
}

function setCachedFireworks(key: string, value: FireworksAnalysis): void {
  if (fwCache.has(key)) fwCache.delete(key);
  fwCache.set(key, value);
  if (fwCache.size > FW_CACHE_MAX) {
    const oldest = fwCache.keys().next().value;
    if (oldest !== undefined) fwCache.delete(oldest);
  }
}

/**
 * `src/server.ts` under tsx/vitest and `dist/server.js` under node both sit
 * one directory below the project root, so the same resolution works for both.
 */
const MODULE_DIR = dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = resolve(MODULE_DIR, '..');
const PUBLIC_INDEX_PATH = join(PROJECT_ROOT, 'public', 'index.html');
const NEXUS_PROOF_PATH = join(PROJECT_ROOT, 'proof', 'nexus-build-usage.json');

const SECURITY_HEADERS: Record<string, string> = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Content-Security-Policy':
    "default-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; script-src 'self' 'unsafe-inline'; connect-src 'self'",
};

const CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Max-Age': '86400',
};

/* ------------------------------------------------------------------ */
/* Small helpers                                                       */
/* ------------------------------------------------------------------ */

class BodyTooLargeError extends Error {
  constructor() {
    super('Request body exceeds the 1 MB limit.');
    this.name = 'BodyTooLargeError';
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isMissingFile(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as NodeJS.ErrnoException).code === 'ENOENT'
  );
}

function sendJson(
  res: ServerResponse,
  statusCode: number,
  payload: unknown,
  cors = false,
): void {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    ...SECURITY_HEADERS,
    ...(cors ? CORS_HEADERS : {}),
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(Buffer.byteLength(body)),
  });
  res.end(body);
}

function sendText(
  res: ServerResponse,
  statusCode: number,
  body: string,
  contentType: string,
): void {
  res.writeHead(statusCode, {
    ...SECURITY_HEADERS,
    'Content-Type': contentType,
    'Content-Length': String(Buffer.byteLength(body)),
  });
  res.end(body);
}

/* ------------------------------------------------------------------ */
/* .env loading                                                        */
/* ------------------------------------------------------------------ */

/**
 * Minimal `.env` reader: `KEY=VALUE` lines (optionally `export`-prefixed),
 * `#` comments, and single/double quoted values. Existing environment
 * variables always win, and values are never logged.
 */
function loadEnvFile(path: string): number {
  let contents: string;
  try {
    contents = readFileSync(path, 'utf8');
  } catch {
    return 0;
  }

  let loaded = 0;

  for (const line of contents.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.length === 0 || trimmed.startsWith('#')) {
      continue;
    }

    const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(trimmed);
    if (!match) {
      continue;
    }

    const key = match[1];
    if (process.env[key] !== undefined) {
      continue;
    }

    let value = match[2].trim();
    const quoted =
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"));
    if (quoted && value.length >= 2) {
      value = value.slice(1, -1);
    } else {
      const comment = value.search(/\s#/);
      if (comment >= 0) {
        value = value.slice(0, comment).trim();
      }
    }

    process.env[key] = value;
    loaded += 1;
  }

  return loaded;
}

/* ------------------------------------------------------------------ */
/* Request body                                                        */
/* ------------------------------------------------------------------ */

function readJsonBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolvePromise, rejectPromise) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;

    const fail = (error: unknown): void => {
      if (settled) {
        return;
      }
      settled = true;
      rejectPromise(error);
    };

    req.on('data', (chunk: Buffer) => {
      if (settled) {
        return;
      }
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        req.resume();
        fail(new BodyTooLargeError());
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (settled) {
        return;
      }
      settled = true;

      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (raw.length === 0) {
        rejectPromise(new Error('Request body is empty; expected a JSON object.'));
        return;
      }

      try {
        resolvePromise(JSON.parse(raw));
      } catch {
        rejectPromise(new Error('Request body is not valid JSON.'));
      }
    });

    req.on('error', (error) => fail(error));
    req.on('aborted', () => fail(new Error('Request was aborted before the body was received.')));
  });
}

/* ------------------------------------------------------------------ */
/* /api/analyze                                                        */
/* ------------------------------------------------------------------ */

function normalizeFixtures(value: unknown): ReplayFixture[] {
  if (!Array.isArray(value)) {
    throw new Error('"fixtures" must be an array of replay fixtures.');
  }
  if (value.length > MAX_FIXTURES) {
    throw new Error(`Too many fixtures (${value.length}); maximum allowed is ${MAX_FIXTURES}.`);
  }

  return value.map((entry, index): ReplayFixture => {
    if (!isRecord(entry)) {
      throw new Error(`Fixture at index ${index} must be an object.`);
    }

    const { id, label, operation, direction, statusCode, payload } = entry;

    if (typeof id !== 'string' || id.length === 0) {
      throw new Error(`Fixture at index ${index} requires a non-empty string "id".`);
    }
    if (typeof operation !== 'string' || operation.length === 0) {
      throw new Error(`Fixture "${id}" requires a non-empty string "operation".`);
    }
    if (direction !== 'request' && direction !== 'response') {
      throw new Error(`Fixture "${id}" requires direction "request" or "response".`);
    }
    if (statusCode !== undefined && typeof statusCode !== 'number') {
      throw new Error(`Fixture "${id}" has a non-numeric "statusCode".`);
    }
    if (!('payload' in entry)) {
      throw new Error(`Fixture "${id}" requires a "payload".`);
    }

    return {
      id,
      label: typeof label === 'string' && label.length > 0 ? label : id,
      operation,
      direction,
      statusCode,
      payload,
    };
  });
}

function isSpecInput(value: unknown): value is string | object {
  return typeof value === 'string' || (typeof value === 'object' && value !== null);
}

async function handleAnalyze(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const clientIp = getClientIp(req);
  if (!allowAnalyzeRequest(clientIp)) {
    sendJson(res, 429, { error: 'Rate limit exceeded for /api/analyze. Please wait before retrying.' }, true);
    return;
  }

  let body: unknown;
  try {
    body = await readJsonBody(req);
  } catch (error) {
    if (error instanceof BodyTooLargeError) {
      sendJson(res, 413, { error: error.message }, true);
      return;
    }
    sendJson(res, 400, { error: messageOf(error) }, true);
    return;
  }

  if (!isRecord(body)) {
    sendJson(res, 400, { error: 'Request body must be a JSON object.' }, true);
    return;
  }

  const { presetId, oldSpec, newSpec, fixtures, useFireworks } = body;

  if (presetId !== undefined && typeof presetId !== 'string') {
    sendJson(res, 400, { error: '"presetId" must be a string when provided.' }, true);
    return;
  }

  let preset: DemoPreset | undefined;
  if (typeof presetId === 'string') {
    preset = getPresetById(presetId);
    if (!preset) {
      sendJson(
        res,
        404,
        {
          error: `Unknown preset "${presetId}". Available: ${DEMO_PRESETS.map((entry) => entry.id).join(', ')}.`,
        },
        true,
      );
      return;
    }
  }

  const oldInput = oldSpec ?? preset?.oldSpecYaml;
  const newInput = newSpec ?? preset?.newSpecYaml;
  const fixturesInput = fixtures ?? preset?.fixtures;

  if (oldInput === undefined || newInput === undefined) {
    sendJson(
      res,
      400,
      { error: 'Provide "oldSpec" and "newSpec", or a known "presetId".' },
      true,
    );
    return;
  }
  if (!isSpecInput(oldInput) || !isSpecInput(newInput)) {
    sendJson(
      res,
      400,
      { error: '"oldSpec" and "newSpec" must be OpenAPI documents (string or object).' },
      true,
    );
    return;
  }
  if (fixturesInput === undefined) {
    sendJson(res, 400, { error: 'Provide "fixtures", or a known "presetId".' }, true);
    return;
  }

  let parsedFixtures: ReplayFixture[];
  try {
    parsedFixtures = normalizeFixtures(fixturesInput);
  } catch (error) {
    sendJson(res, 400, { error: messageOf(error) }, true);
    return;
  }

  let report: AnalysisReport;
  let newDocument: OpenAPISpec;
  try {
    const oldDocument = parseSpec(oldInput);
    newDocument = parseSpec(newInput);

    report = runReplay(oldDocument, newDocument, parsedFixtures);
  } catch (error) {
    sendJson(res, 400, { error: messageOf(error) }, true);
    return;
  }

  const migrationVerification = verifyMigrationSafety(newDocument, report);

  let fireworks: FireworksAnalysis;
  const activeModel = process.env.FIREWORKS_MODEL || DEFAULT_MODEL;
  const cacheKey = `${BUILD_COMMIT}:${report.sha256}:${activeModel}`;

  if (useFireworks === false) {
    fireworks = enforceMigrationSafetyGate(
      await analyzeWithFireworks(report, { forceDeterministic: true }),
      migrationVerification,
    );
  } else {
    const cached = getCachedFireworks(cacheKey);
    if (cached) {
      fireworks = { ...cached, cached: true };
    } else if (!allowLiveFireworks(clientIp)) {
      fireworks = enforceMigrationSafetyGate(
        await analyzeWithFireworks(report, {
          forceDeterministic: true,
          fallbackReason: 'Rate limit reached for live AI analysis; served deterministic proof.',
        }),
        migrationVerification,
      );
    } else {
      fireworks = enforceMigrationSafetyGate(
        await analyzeWithFireworks(report),
        migrationVerification,
      );
      if (fireworks.mode === 'live') {
        setCachedFireworks(cacheKey, fireworks);
      }
    }
  }

  sendJson(res, 200, { report, fireworks, migrationVerification }, true);
}

/* ------------------------------------------------------------------ */
/* Static / proof routes                                               */
/* ------------------------------------------------------------------ */

async function serveIndex(res: ServerResponse): Promise<void> {
  let html: Buffer;
  try {
    html = await readFile(PUBLIC_INDEX_PATH);
  } catch (error) {
    if (isMissingFile(error)) {
      sendText(res, 404, 'public/index.html was not found.\n', 'text/plain; charset=utf-8');
      return;
    }
    throw error;
  }

  res.writeHead(200, {
    ...SECURITY_HEADERS,
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': String(html.byteLength),
  });
  res.end(html);
}

async function serveNexusProof(res: ServerResponse): Promise<void> {
  let raw: string;
  try {
    raw = await readFile(NEXUS_PROOF_PATH, 'utf8');
  } catch (error) {
    if (isMissingFile(error)) {
      sendJson(res, 200, { available: false }, true);
      return;
    }
    throw error;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    sendJson(res, 500, { error: 'proof/nexus-build-usage.json is not valid JSON.' }, true);
    return;
  }

  sendJson(res, 200, parsed, true);
}

/* ------------------------------------------------------------------ */
/* Router                                                              */
/* ------------------------------------------------------------------ */

async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const { pathname } = new URL(req.url ?? '/', 'http://localhost');
  const method = req.method ?? 'GET';
  const isApiRoute = pathname === '/api' || pathname.startsWith('/api/');

  if (isApiRoute && method === 'OPTIONS') {
    res.writeHead(204, { ...SECURITY_HEADERS, ...CORS_HEADERS });
    res.end();
    return;
  }

  if (method === 'GET') {
    switch (pathname) {
      case '/':
      case '/proof':
        await serveIndex(res);
        return;
      case '/api/health':
        sendJson(
          res,
          200,
          {
            ok: true,
            service: SERVICE_NAME,
            version: VERSION,
            commit: BUILD_COMMIT,
            fireworksConfigured: Boolean(process.env.FIREWORKS_API_KEY),
            model: process.env.FIREWORKS_MODEL || DEFAULT_MODEL,
          },
          true,
        );
        return;
      case '/api/presets':
        sendJson(res, 200, { presets: DEMO_PRESETS }, true);
        return;
      case '/api/nexus-proof':
        await serveNexusProof(res);
        return;
      default:
        break;
    }
  }

  if (pathname === '/api/analyze') {
    if (method !== 'POST') {
      sendJson(res, 405, { error: 'Use POST for /api/analyze.' }, true);
      return;
    }
    await handleAnalyze(req, res);
    return;
  }

  sendJson(res, 404, { error: `Not found: ${method} ${pathname}` }, isApiRoute);
}

/* ------------------------------------------------------------------ */
/* Server factory                                                      */
/* ------------------------------------------------------------------ */

export function createServer(): Server {
  return createHttpServer((req, res) => {
    handleRequest(req, res).catch((error: unknown) => {
      console.error(`[replayguard] Request failed: ${messageOf(error)}`);
      if (res.headersSent) {
        res.end();
        return;
      }
      sendJson(res, 500, { error: 'Internal server error.' }, (req.url ?? '').startsWith('/api/'));
    });
  });
}

/* ------------------------------------------------------------------ */
/* Entry point                                                         */
/* ------------------------------------------------------------------ */

function isMainModule(): boolean {
  const entry = process.argv[1];
  if (entry === undefined) {
    return false;
  }
  return resolve(entry) === fileURLToPath(import.meta.url);
}

if (isMainModule()) {
  const loaded = loadEnvFile(join(PROJECT_ROOT, '.env'));
  if (loaded > 0) {
    console.log(`[replayguard] Loaded ${loaded} variable(s) from .env`);
  }

  const configuredPort = Number(process.env.PORT || 3080);
  const port =
    Number.isInteger(configuredPort) && configuredPort > 0 && configuredPort < 65536
      ? configuredPort
      : 3080;

  const server = createServer();
  server.listen(port, () => {
    console.log(`ReplayGuard listening on http://localhost:${port}`);
    console.log(
      process.env.FIREWORKS_API_KEY
        ? `Fireworks live analysis enabled (${process.env.FIREWORKS_MODEL || DEFAULT_MODEL}).`
        : 'Fireworks API key not set — serving deterministic analysis.',
    );
  });
}
