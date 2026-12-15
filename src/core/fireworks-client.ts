import type { MigrationVerificationReport } from './migration-verifier.js';
import type {
  AnalysisReport,
  ContractChange,
  ReplayCaseResult,
  ReplayFailure,
} from './types.js';

/* ------------------------------------------------------------------ */
/* Public types                                                        */
/* ------------------------------------------------------------------ */

export interface FireworksClientImpact {
  fixtureId: string;
  impact: string;
  fix: string;
}

export interface FireworksAnalysis {
  mode: 'live' | 'deterministic-fallback';
  provider: string;
  model: string;
  latencyMs: number;
  tokensPerSec: number;
  promptTokens: number;
  completionTokens: number;
  requestId: string;
  executiveSummary: string;
  clientImpacts: FireworksClientImpact[];
  migrationShim: string;
  /** True when served from the deterministic SHA-256 cache. */
  cached?: boolean;
  /** Present only when `mode === 'deterministic-fallback'`. */
  fallbackReason?: string;
}

export interface AnalyzeFireworksOptions {
  forceDeterministic?: boolean;
  fallbackReason?: string;
}

const DEFAULT_BASE_URL = 'https://api.fireworks.ai/inference/v1';
const DEFAULT_MODEL = 'auto';
const REQUEST_TIMEOUT_MS = 20_000;

/* ------------------------------------------------------------------ */
/* Entry point                                                         */
/* ------------------------------------------------------------------ */

export async function analyzeWithFireworks(
  report: AnalysisReport,
  options: AnalyzeFireworksOptions = {},
): Promise<FireworksAnalysis> {
  const startedAt = Date.now();
  const apiKey = process.env.FIREWORKS_API_KEY;
  const configuredModel = process.env.FIREWORKS_MODEL || DEFAULT_MODEL;

  if (options.forceDeterministic) {
    return deterministicAnalysis(
      report,
      startedAt,
      configuredModel,
      options.fallbackReason || 'Deterministic mode requested.',
    );
  }

  if (!apiKey) {
    return deterministicAnalysis(report, startedAt, configuredModel, 'FIREWORKS_API_KEY is not set.');
  }

  const baseUrl = (process.env.FIREWORKS_BASE_URL || DEFAULT_BASE_URL).replace(/\/+$/, '');
  const promptText = buildPrompt(report);
  const modelsToTry = configuredModel === 'auto' ? ['auto'] : [configuredModel, 'auto'];

  let lastError: unknown;
  for (const model of modelsToTry) {
    try {
      const response = await fetch(`${baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model,
          temperature: 0,
          response_format: { type: 'json_object' },
          messages: [
            { role: 'system', content: SYSTEM_PROMPT },
            { role: 'user', content: promptText },
          ],
        }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });

      if (response.status === 404 && model !== 'auto') {
        lastError = new Error(`Fireworks returned HTTP 404 for ${model}; retrying with auto.`);
        continue;
      }

      if (!response.ok) {
        throw new Error(`Fireworks returned HTTP ${response.status} ${response.statusText}`.trim());
      }

      const body = (await response.json()) as FireworksChatResponse;
      const content = body.choices?.[0]?.message?.content;
      if (typeof content !== 'string' || content.trim().length === 0) {
        throw new Error('Fireworks response did not contain assistant content.');
      }

      const parsed = parseLiveContent(content);
      const latencyMs = Math.max(1, Date.now() - startedAt);
      const completionTokens = numberOrZero(body.usage?.completion_tokens);
      const tokensPerSec = completionTokens > 0 ? Math.round((completionTokens / latencyMs) * 1000) : 0;
      const requestId =
        (typeof body.id === 'string' && body.id.length > 0 ? body.id : undefined) ??
        response.headers.get('x-request-id') ??
        'fireworks-live';

      return {
        mode: 'live',
        provider: 'fireworks',
        model: typeof body.model === 'string' && body.model.length > 0 ? body.model : model,
        latencyMs,
        tokensPerSec,
        promptTokens: numberOrZero(body.usage?.prompt_tokens),
        completionTokens,
        requestId,
        executiveSummary: parsed.executiveSummary,
        clientImpacts: parsed.clientImpacts,
        migrationShim: parsed.migrationShim,
      };
    } catch (error) {
      lastError = error;
    }
  }

  return deterministicAnalysis(report, startedAt, configuredModel, describeError(lastError));
}

/* ------------------------------------------------------------------ */
/* Fireworks wire shapes                                               */
/* ------------------------------------------------------------------ */

interface FireworksChatResponse {
  id?: unknown;
  model?: unknown;
  choices?: Array<{ message?: { content?: unknown } }>;
  usage?: { prompt_tokens?: unknown; completion_tokens?: unknown };
}

const SYSTEM_PROMPT = [
  'You are ReplayGuard, a precise API compatibility analyst.',
  'You receive the deterministic contract diff and the exact replay failures for captured client fixtures.',
  'Respond with a single JSON object and no markdown. The object must have exactly these keys:',
  '  "executiveSummary": a string of 2-4 sentences describing the migration risk and what to do first,',
  '  "clientImpacts": an array of objects {"fixtureId": string, "impact": string, "fix": string},',
  '    one entry per failing fixture, referencing only fixtureIds present in the input,',
  '  "migrationShim": a TypeScript source string containing a SAFE backwards-compatible request adapter.',
  'CRITICAL SAFETY RULE: NEVER silently remap semantic enums (e.g. pending -> succeeded, gbp -> usd, http_request -> search), NEVER clamp monetary amounts (e.g. 42.5 -> 100 or 75 -> 100), and NEVER hardcode static idempotency keys that cause duplicate-payment collisions. For financial/semantic breaks, throw an explicit UnsafeMigrationError or document in MANUAL_MIGRATION_NOTES.',
  'Be concrete about field names, old values and new values. Do not invent failures.',
].join('\n');

function buildPrompt(report: AnalysisReport): string {
  const failing = report.replay.results
    .filter((result) => result.status === 'broken' || result.status === 'endpoint_removed')
    .map((result) => ({
      fixtureId: result.fixtureId,
      label: result.label,
      operation: result.operation,
      direction: result.direction,
      status: result.status,
      failures: result.failures.map((failure) => ({
        path: failure.jsonPath,
        keyword: failure.keyword,
        message: failure.message,
        params: failure.params,
      })),
    }));

  const serialized = [
    'Analyze this OpenAPI migration and produce the JSON object described in the system prompt.',
    JSON.stringify(
      {
        contract: {
          sha256: report.sha256,
          operationsAnalyzed: report.operationsAnalyzed,
          changes: report.changes.slice(0, 40),
        },
        replay: {
          total: report.replay.total,
          broken: report.replay.broken,
          passed: report.replay.passed,
          alreadyInvalid: report.replay.alreadyInvalid,
          endpointRemoved: report.replay.endpointRemoved,
          failingFixtures: failing.slice(0, 25),
        },
      },
      null,
      2,
    ),
  ].join('\n\n');
  return serialized.length > 16_000 ? serialized.slice(0, 16_000) + '\n...(truncated)' : serialized;
}

function parseLiveContent(content: string): {
  executiveSummary: string;
  clientImpacts: FireworksClientImpact[];
  migrationShim: string;
} {
  const parsed = JSON.parse(stripCodeFence(content)) as Record<string, unknown>;

  if (typeof parsed.executiveSummary !== 'string' || parsed.executiveSummary.trim().length === 0) {
    throw new Error('Fireworks JSON is missing a non-empty executiveSummary.');
  }
  if (typeof parsed.migrationShim !== 'string' || parsed.migrationShim.trim().length === 0) {
    throw new Error('Fireworks JSON is missing a non-empty migrationShim.');
  }
  if (!Array.isArray(parsed.clientImpacts)) {
    throw new Error('Fireworks JSON is missing the clientImpacts array.');
  }

  const clientImpacts = parsed.clientImpacts.map((entry, index): FireworksClientImpact => {
    if (typeof entry !== 'object' || entry === null) {
      throw new Error(`clientImpacts[${index}] is not an object.`);
    }
    const record = entry as Record<string, unknown>;
    const { fixtureId, impact, fix } = record;
    if (
      typeof fixtureId !== 'string' ||
      typeof impact !== 'string' ||
      typeof fix !== 'string'
    ) {
      throw new Error(`clientImpacts[${index}] must contain string fixtureId, impact and fix.`);
    }
    return { fixtureId, impact, fix };
  });

  return {
    executiveSummary: parsed.executiveSummary,
    clientImpacts,
    migrationShim: parsed.migrationShim,
  };
}

function stripCodeFence(content: string): string {
  const trimmed = content.trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed);
  return fenced ? fenced[1] : trimmed;
}

function numberOrZero(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function describeError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.length > 300 ? `${message.slice(0, 300)}…` : message;
}

/* ------------------------------------------------------------------ */
/* Deterministic fallback                                              */
/* ------------------------------------------------------------------ */

function deterministicAnalysis(
  report: AnalysisReport,
  startedAt: number,
  model: string,
  fallbackReason: string,
): FireworksAnalysis {
  return {
    mode: 'deterministic-fallback',
    provider: 'replayguard',
    model,
    latencyMs: Date.now() - startedAt,
    tokensPerSec: 0,
    promptTokens: 0,
    completionTokens: 0,
    requestId: `deterministic-${report.sha256.slice(0, 12)}`,
    executiveSummary: buildExecutiveSummary(report),
    clientImpacts: buildClientImpacts(report),
    migrationShim: buildMigrationShim(report),
    fallbackReason,
  };
}

function buildExecutiveSummary(report: AnalysisReport): string {
  const { total, broken, passed, alreadyInvalid, endpointRemoved } = report.replay;
  const breaking = report.changes.filter((change) => change.severity === 'breaking');
  const warnings = report.changes.length - breaking.length;

  const counts = [
    `ReplayGuard replayed ${total} captured fixtures against the updated contract:`,
    `${passed} still pass, ${broken} break, ${alreadyInvalid} were already invalid before the change,`,
    `and ${endpointRemoved} target an endpoint that no longer exists.`,
  ].join(' ');

  const risk =
    breaking.length > 0
      ? `The diff exposes ${breaking.length} breaking change${breaking.length === 1 ? '' : 's'}` +
        (warnings > 0 ? ` (plus ${warnings} warning${warnings === 1 ? '' : 's'})` : '') +
        `. Highest-risk edits: ${breaking
          .slice(0, 3)
          .map((change) => change.summary)
          .join(' ')}`
      : 'No breaking schema changes were detected in the diff.';

  const nextStep =
    broken + endpointRemoved > 0
      ? `Fix the ${broken + endpointRemoved} failing client call${broken + endpointRemoved === 1 ? '' : 's'} before switching traffic; the generated migration shim handles the request-shape changes it can infer automatically.`
      : 'The captured traffic is compatible with the new contract; no client changes are required.';

  return [counts, risk, nextStep].join(' ');
}

function buildClientImpacts(report: AnalysisReport): FireworksClientImpact[] {
  return report.replay.results
    .filter((result) => result.status === 'broken' || result.status === 'endpoint_removed')
    .map((result) => {
      if (result.status === 'endpoint_removed') {
        return {
          fixtureId: result.fixtureId,
          impact: `${result.label}: ${result.operation} was removed from the new contract, so this call now has no target.`,
          fix: `Migrate ${result.operation} to a supported operation before the old endpoint is switched off.`,
        };
      }

      const failure = result.failures[0];
      if (!failure) {
        return {
          fixtureId: result.fixtureId,
          impact: `${result.label}: the captured payload no longer validates against the new contract.`,
          fix: 'Re-run the fixture locally and update the payload to match the new schema.',
        };
      }

      const change = findMatchingChange(report.changes, result, failure);
      return {
        fixtureId: result.fixtureId,
        impact: describeImpact(result, failure, change),
        fix: describeFix(result, failure, change),
      };
    });
}

function findMatchingChange(
  changes: ContractChange[],
  result: ReplayCaseResult,
  failure: ReplayFailure,
): ContractChange | undefined {
  const tokens = tokenizePath(failure.jsonPath);
  const missingProperty =
    typeof failure.params.missingProperty === 'string' ? failure.params.missingProperty : undefined;

  const exact = changes.find((change) => {
    if (change.operation !== result.operation || change.direction !== result.direction) {
      return false;
    }
    const relative = relativeChangePath(change.jsonPath);
    if (relative === undefined) {
      return false;
    }
    const changeTokens = tokenizePath(relative);
    if (changeTokens.length === 0) {
      return false;
    }
    if (
      missingProperty !== undefined &&
      change.kind === 'required_added' &&
      changeTokens[changeTokens.length - 1] === missingProperty
    ) {
      return true;
    }
    return (
      changeTokens.length === tokens.length &&
      changeTokens.every((token, index) => token === tokens[index])
    );
  });

  return (
    exact ??
    changes.find(
      (change) =>
        change.operation === result.operation &&
        change.direction === result.direction &&
        change.severity === 'breaking',
    )
  );
}

function describeImpact(
  result: ReplayCaseResult,
  failure: ReplayFailure,
  change: ContractChange | undefined,
): string {
  const at = failure.jsonPath === '/' ? 'the request body' : failure.jsonPath;

  switch (change?.kind) {
    case 'type_mutation':
      return `${result.label}: ${at} sends ${describeValue(change.oldValue)} but the new contract requires ${describeValue(change.newValue)}.`;
    case 'enum_incompatible':
      return `${result.label}: ${at} carries a value that is no longer accepted (${failure.message}).`;
    case 'required_added': {
      const missing =
        typeof failure.params.missingProperty === 'string'
          ? failure.params.missingProperty
          : at;
      return `${result.label}: required field "${missing}" is absent from the captured payload.`;
    }
    case 'constraint_tightened':
      return `${result.label}: ${at} violates a tightened constraint — ${change.summary}`;
    case 'field_removed':
      return `${result.label}: ${at} was removed from the contract, so the captured payload no longer fits.`;
    case 'nullable_removed':
      return `${result.label}: ${at} sends null, which the new contract no longer permits.`;
    default:
      return `${result.label}: ${at} fails validation (${failure.keyword}: ${failure.message}).`;
  }
}

function describeFix(
  result: ReplayCaseResult,
  failure: ReplayFailure,
  change: ContractChange | undefined,
): string {
  const at = failure.jsonPath === '/' ? 'the request body' : failure.jsonPath;

  switch (change?.kind) {
    case 'type_mutation': {
      const target = firstType(change.newValue);
      if (target === 'integer') {
        return `Send ${at} as an integer (for example Number.parseInt(value, 10)) before serializing the request.`;
      }
      if (target) {
        return `Send ${at} as ${target} before serializing the request.`;
      }
      return `Update ${at} to match ${describeValue(change.newValue)}.`;
    }
    case 'enum_incompatible': {
      const allowed = Array.isArray(change.newValue) ? change.newValue.map(String) : [];
      return allowed.length > 0
        ? `Use one of the remaining values for ${at}: ${allowed.join(', ')}.`
        : `Replace the removed value for ${at} with a value the new contract accepts.`;
    }
    case 'required_added': {
      const missing =
        typeof failure.params.missingProperty === 'string'
          ? failure.params.missingProperty
          : at;
      return `Always include "${missing}" in every request — generate a stable value per call if needed.`;
    }
    case 'constraint_tightened':
      return `Clamp or reject ${at} so it satisfies: ${change.summary}`;
    case 'field_removed':
      return `Stop sending ${at}; the field is no longer part of the contract.`;
    case 'nullable_removed':
      return `Omit ${at} or send a concrete value instead of null.`;
    default:
      return `Update ${result.operation} so ${at} satisfies the new schema (${failure.message}).`;
  }
}

/* ------------------------------------------------------------------ */
/* Migration shim generator                                            */
/* ------------------------------------------------------------------ */

type CoercionTarget = 'integer' | 'number' | 'string' | 'boolean';

interface NumericBounds {
  minimum?: number;
  maximum?: number;
}

interface ShimData {
  operations: string[];
  requiredDefaults: Record<string, Record<string, unknown>>;
  coercions: Record<string, Record<string, CoercionTarget>>;
  enumRemaps: Record<string, Record<string, Record<string, unknown>>>;
  bounds: Record<string, Record<string, NumericBounds>>;
  dropFields: Record<string, string[]>;
  manual: string[];
}

function buildMigrationShim(report: AnalysisReport): string {
  const data = collectShimData(report.changes);
  const changesCount = report.changes.length;

  return `/**
 * ReplayGuard migration shim — deterministic fallback.
 * Generated from ${changesCount} contract change${changesCount === 1 ? '' : 's'} across ${data.operations.length} request operation${data.operations.length === 1 ? '' : 's'}.
 *
 * Usage:
 *   const body = adaptRequest('${data.operations[0] ?? 'POST /path'}', legacyBody);
 *
 * Changes that cannot be adapted automatically are listed in MANUAL_MIGRATION_NOTES.
 */

export type JsonObject = Record<string, unknown>;

export interface MigrationOptions {
  /** Per-path overrides for newly required fields (dotted, body-relative paths). */
  defaults?: Record<string, unknown>;
}

type CoercionTarget = 'integer' | 'number' | 'string' | 'boolean';

const SUPPORTED_OPERATIONS: string[] = ${json(data.operations)};

const REQUIRED_DEFAULTS: Record<string, Record<string, unknown>> = ${json(data.requiredDefaults)};

const TYPE_COERCIONS: Record<string, Record<string, CoercionTarget>> = ${json(data.coercions)};

const DROP_FIELDS: Record<string, string[]> = ${json(data.dropFields)};

export const MANUAL_MIGRATION_NOTES: string[] = ${json(data.manual)};

function splitPath(path: string): string[] {
  return path.split('.').filter((part) => part.length > 0);
}

function getAtPath(root: JsonObject, path: string): unknown {
  let cursor: unknown = root;
  for (const key of splitPath(path)) {
    if (typeof cursor !== 'object' || cursor === null || Array.isArray(cursor)) {
      return undefined;
    }
    cursor = (cursor as JsonObject)[key];
  }
  return cursor;
}

function setAtPath(root: JsonObject, path: string, value: unknown): void {
  const keys = splitPath(path);
  if (keys.length === 0) {
    return;
  }
  let cursor: JsonObject = root;
  for (const key of keys.slice(0, -1)) {
    const next = cursor[key];
    if (typeof next !== 'object' || next === null || Array.isArray(next)) {
      cursor[key] = {};
    }
    cursor = cursor[key] as JsonObject;
  }
  cursor[keys[keys.length - 1]] = value;
}

function deleteAtPath(root: JsonObject, path: string): void {
  const keys = splitPath(path);
  if (keys.length === 0) {
    return;
  }
  const parent = keys.length > 1 ? getAtPath(root, keys.slice(0, -1).join('.')) : root;
  if (typeof parent === 'object' && parent !== null && !Array.isArray(parent)) {
    delete (parent as JsonObject)[keys[keys.length - 1]];
  }
}

function coerce(value: unknown, target: CoercionTarget): unknown {
  switch (target) {
    case 'integer': {
      const parsed = typeof value === 'number' ? value : Number.parseInt(String(value), 10);
      return Number.isFinite(parsed) ? Math.trunc(parsed) : value;
    }
    case 'number': {
      const parsed = typeof value === 'number' ? value : Number(value);
      return Number.isFinite(parsed) ? parsed : value;
    }
    case 'string':
      return String(value);
    case 'boolean':
      return value === true || value === 'true' || value === 1;
  }
}

/**
 * Adapt a legacy request body to the new contract for the given operation.
 * Unknown operations are returned unchanged.
 */
export function adaptRequest(
  operation: string,
  payload: JsonObject,
  options: MigrationOptions = {},
): JsonObject {
  if (!SUPPORTED_OPERATIONS.includes(operation)) {
    return payload;
  }

  const next = structuredClone(payload) as JsonObject;

  for (const field of DROP_FIELDS[operation] ?? []) {
    deleteAtPath(next, field);
  }

  for (const [path, target] of Object.entries(TYPE_COERCIONS[operation] ?? {})) {
    const value = getAtPath(next, path);
    if (value !== undefined && value !== null) {
      setAtPath(next, path, coerce(value, target));
    }
  }

  for (const [path, value] of Object.entries(options.defaults ?? {})) {
    if (getAtPath(next, path) === undefined) {
      setAtPath(next, path, value);
    }
  }

  for (const [path, fallback] of Object.entries(REQUIRED_DEFAULTS[operation] ?? {})) {
    if (getAtPath(next, path) === undefined) {
      setAtPath(next, path, fallback);
    }
  }

  return next;
}
`;
}

function collectShimData(changes: ContractChange[]): ShimData {
  const data: ShimData = {
    operations: [],
    requiredDefaults: {},
    coercions: {},
    enumRemaps: {},
    bounds: {},
    dropFields: {},
    manual: [],
  };

  const ensureOperation = (operation: string): void => {
    if (!data.operations.includes(operation)) {
      data.operations.push(operation);
    }
  };

  for (const change of changes) {
    if (change.kind === 'operation_removed') {
      data.manual.push(
        `Operation ${change.operation} was removed; migrate every client call off it.`,
      );
      continue;
    }

    if (change.direction !== 'request') {
      data.manual.push(
        `Response change at ${change.jsonPath} (${change.summary}) must be handled in response parsing.`,
      );
      continue;
    }

    const relative = relativeChangePath(change.jsonPath);
    if (relative === undefined || relative.length === 0) {
      data.manual.push(`Unscoped request change: ${change.summary}`);
      continue;
    }
    if (relative.includes('[')) {
      data.manual.push(
        `Array field ${relative} needs manual migration: ${change.summary}`,
      );
      continue;
    }

    switch (change.kind) {
      case 'required_added': {
        if (/(idempotency|trace|token|secret|key)/i.test(relative)) {
          data.manual.push(
            `BLOCKED (${change.operation}): Required field "${relative}" must be generated per-request by caller (static default would cause collisions).`,
          );
          break;
        }
        ensureOperation(change.operation);
        data.requiredDefaults[change.operation] ??= {};
        data.requiredDefaults[change.operation][relative] = placeholderFor(relative);
        break;
      }
      case 'type_mutation': {
        if (/(amount|price|total|balance|customer_id|user_id|account_id)/i.test(relative)) {
          data.manual.push(
            `BLOCKED (${change.operation}): Type change at "${relative}" (${change.summary}) requires an explicit lookup table or unit-conversion rule (blind coercion risks corrupting data).`,
          );
          break;
        }
        const target = coercionTarget(change.newValue);
        if (!target) {
          data.manual.push(`Type change at ${relative} needs manual migration: ${change.summary}`);
          break;
        }
        ensureOperation(change.operation);
        data.coercions[change.operation] ??= {};
        data.coercions[change.operation][relative] = target;
        break;
      }
      case 'enum_incompatible': {
        data.manual.push(
          `BLOCKED: Enum narrowed at "${relative}" (${change.summary}). Never blindly remap removed enum values — define explicit business-logic mapping.`,
        );
        break;
      }
      case 'constraint_tightened': {
        data.manual.push(
          `BLOCKED: Constraint tightened at "${relative}" (${change.summary}). Never silently clamp numeric/monetary values or rewrite identifiers.`,
        );
        break;
      }
      case 'field_removed': {
        ensureOperation(change.operation);
        data.dropFields[change.operation] ??= [];
        data.dropFields[change.operation].push(relative);
        break;
      }
      case 'nullable_removed': {
        data.manual.push(
          `Field ${relative} no longer accepts null; omit it or send a concrete value.`,
        );
        break;
      }
    }
  }

  return data;
}

function relativeChangePath(jsonPath: string): string | undefined {
  if (jsonPath === 'request.body') {
    return '';
  }
  if (jsonPath.startsWith('request.body.')) {
    return jsonPath.slice('request.body.'.length);
  }
  return undefined;
}

function placeholderFor(path: string): unknown {
  const leaf = path.split('.').pop() ?? path;
  if (/idempotency/i.test(leaf)) {
    return 'idem_replace_me';
  }
  if (/trace/i.test(leaf)) {
    return 'trace_replace_me';
  }
  if (/region/i.test(leaf)) {
    return 'us-east';
  }
  if (/currency/i.test(leaf)) {
    return 'usd';
  }
  if (/email/i.test(leaf)) {
    return 'unknown@example.com';
  }
  if (/(url|uri)/i.test(leaf)) {
    return 'https://example.com';
  }
  return 'REPLACE_ME';
}

function coercionTarget(newValue: unknown): CoercionTarget | undefined {
  const types = Array.isArray(newValue)
    ? newValue.filter((value): value is string => typeof value === 'string')
    : typeof newValue === 'string'
      ? [newValue]
      : [];

  if (types.includes('integer')) {
    return 'integer';
  }
  if (types.includes('number')) {
    return 'number';
  }
  if (types.includes('string')) {
    return 'string';
  }
  if (types.includes('boolean')) {
    return 'boolean';
  }
  return undefined;
}

function enumRemap(oldValue: unknown, newValue: unknown): Record<string, unknown> | undefined {
  if (!Array.isArray(oldValue) || !Array.isArray(newValue) || newValue.length === 0) {
    return undefined;
  }

  const allowed = new Set(newValue.map((value) => JSON.stringify(value)));
  const remap: Record<string, unknown> = {};
  for (const value of oldValue) {
    const key = JSON.stringify(value);
    if (!allowed.has(key)) {
      remap[String(value)] = newValue[0];
    }
  }

  return Object.keys(remap).length > 0 ? remap : undefined;
}

function numericBounds(change: ContractChange): NumericBounds | undefined {
  const match = /^Constraint "([^"]+)" tightened/.exec(change.summary);
  if (!match || typeof change.newValue !== 'number') {
    return undefined;
  }

  switch (match[1]) {
    case 'minimum':
    case 'exclusiveMinimum':
      return { minimum: change.newValue };
    case 'maximum':
    case 'exclusiveMaximum':
      return { maximum: change.newValue };
    default:
      return undefined;
  }
}

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

function tokenizePath(path: string): string[] {
  return path
    .replace(/^request\.body\.?/, '')
    .replace(/^response\.\d{3}\.?/, '')
    .split(/[./]/)
    .map((token) => token.replace(/\[\]/g, ''))
    .filter((token) => token.length > 0 && !/^\d+$/.test(token));
}

function firstType(value: unknown): string | undefined {
  if (typeof value === 'string') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.find((entry): entry is string => typeof entry === 'string');
  }
  return undefined;
}

function describeValue(value: unknown): string {
  if (Array.isArray(value)) {
    return value.map(String).join(' | ');
  }
  if (value === null) {
    return 'null';
  }
  return String(value);
}

function json(value: unknown): string {
  return JSON.stringify(value, null, 2);
}

/**
 * Authoritative Migration Safety Gate:
 * Whenever the deterministic verifier flags any BLOCKED_UNSAFE fixture,
 * refuse to emit an executable auto-migration shim (from either live LLM
 * or deterministic fallback) and return a fail-closed guarded artifact.
 */
export function enforceMigrationSafetyGate(
  analysis: FireworksAnalysis,
  verification: MigrationVerificationReport,
): FireworksAnalysis {
  if (verification.blockedUnsafe === 0 && verification.manualReview === 0) {
    return analysis;
  }

  const blockedLines = verification.cases
    .filter((c) => c.verdict === 'BLOCKED_UNSAFE')
    .map((c) => `  ${JSON.stringify(`[BLOCKED_UNSAFE] ${c.fixtureId} (${c.operation}): ${c.reason}`)},`);
  const reviewLines = verification.cases
    .filter((c) => c.verdict === 'MANUAL_REVIEW')
    .map((c) => `  ${JSON.stringify(`[MANUAL_REVIEW] ${c.fixtureId} (${c.operation}): ${c.reason}`)},`);
  const safeLines = verification.cases
    .filter((c) => c.verdict === 'SAFE_MIGRATED')
    .map((c) => `  ${JSON.stringify(`[SAFE_MIGRATED] ${c.fixtureId} (${c.operation}): ${c.appliedOp ?? c.reason}`)},`);

  const guardedShim = [
    '/**',
    ' * ReplayGuard Safety Gate — Auto-Migration Blocked (Fail-Closed Artifact).',
    ` * Verification SHA-256: ${verification.sha256}`,
    ` * Verdict: ${verification.safeMigrated} safe / ${verification.blockedUnsafe} blocked (unsafe) / ${verification.manualReview} manual review.`,
    ' *',
    ' * ReplayGuard refuses to emit an executable auto-patch shim when broken fixtures',
    ' * involve monetary, currency, status, tool, or identity semantics that could',
    ' * silently corrupt production data.',
    ' */',
    '',
    'export const BLOCKED_UNSAFE_CASES: string[] = [',
    ...blockedLines,
    '];',
    '',
    'export const MANUAL_REVIEW_CASES: string[] = [',
    ...reviewLines,
    '];',
    '',
    'export const SAFE_VERIFIED_TRANSFORMS: string[] = [',
    ...safeLines,
    '];',
    '',
    'export function adaptRequest(operation: string, _payload: Record<string, unknown>): never {',
    '  throw new Error(',
    `    \`ReplayGuard Safety Gate: automatic migration for \${operation} is blocked (\${BLOCKED_UNSAFE_CASES.length} unsafe, \${MANUAL_REVIEW_CASES.length} manual review). Resolve BLOCKED_UNSAFE_CASES and MANUAL_REVIEW_CASES explicitly before routing traffic.\`,`,
    '  );',
    '}',
    '',
  ].join('\n');

  return {
    ...analysis,
    migrationShim: guardedShim,
  };
}
