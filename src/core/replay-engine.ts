import { createHash } from 'node:crypto';

import AjvImport from 'ajv';
import type { ErrorObject, ValidateFunction } from 'ajv';
import addFormatsImport from 'ajv-formats';

import { diffOpenApiSpecs, getOperationSchema, resolveSchema } from './openapi-diff.js';
import { generateVitestSuite } from './vitest-generator.js';
import type {
  AnalysisReport,
  OpenAPISpec,
  ReplayCaseResult,
  ReplayFailure,
  ReplayFixture,
  ReplaySummary,
} from './types.js';

export const REPLAYGUARD_VERSION = '1.0.0';

/* Ajv ships as CJS; unwrap the default export when loaded as ESM. */
interface AjvInstance {
  compile(schema: object): ValidateFunction;
  errorsText(errors?: ErrorObject[] | null): string;
}

type AjvConstructor = new (options?: Record<string, unknown>) => AjvInstance;
type FormatsPlugin = (ajv: AjvInstance) => unknown;

const Ajv = ((AjvImport as unknown as { default?: AjvConstructor }).default
  ?? (AjvImport as unknown)) as AjvConstructor;
const addFormats = ((addFormatsImport as unknown as { default?: FormatsPlugin }).default
  ?? (addFormatsImport as unknown)) as FormatsPlugin;

export function runReplay(
  oldSpec: OpenAPISpec,
  newSpec: OpenAPISpec,
  fixtures: ReplayFixture[],
): AnalysisReport {
  const ajv = new Ajv({ allErrors: true, strict: false, allowUnionTypes: true });
  addFormats(ajv);

  const baselineValidators = new Map<string, ValidateFunction | null>();
  const currentValidators = new Map<string, ValidateFunction | null>();

  const results: ReplayCaseResult[] = fixtures.map((fixture) => {
    const baseline = validatorFor(oldSpec, fixture, baselineValidators, ajv);
    const current = validatorFor(newSpec, fixture, currentValidators, ajv);
    const baselineValid = baseline ? baseline(fixture.payload) : false;

    if (!current) {
      return {
        fixtureId: fixture.id,
        label: fixture.label,
        operation: fixture.operation,
        direction: fixture.direction,
        baselineValid,
        newValid: false,
        status: 'endpoint_removed',
        failures: [],
        payload: fixture.payload,
      };
    }

    const newValid = current(fixture.payload);
    const status = !baselineValid ? 'already_invalid' : newValid ? 'pass' : 'broken';

    return {
      fixtureId: fixture.id,
      label: fixture.label,
      operation: fixture.operation,
      direction: fixture.direction,
      baselineValid,
      newValid,
      status,
      failures: newValid ? [] : mapFailures(current.errors),
      payload: fixture.payload,
    };
  });

  const replay = summarize(results);
  const { operationsAnalyzed, changes } = diffOpenApiSpecs(oldSpec, newSpec);
  const vitestCode = generateVitestSuite(newSpec, fixtures, results);
  const sha256 = createHash('sha256')
    .update(canonicalJson({ version: REPLAYGUARD_VERSION, operationsAnalyzed, changes, replay }))
    .digest('hex');

  return {
    version: REPLAYGUARD_VERSION,
    generatedAt: new Date().toISOString(),
    sha256,
    operationsAnalyzed,
    changes,
    replay,
    vitestCode,
  };
}

function validatorFor(
  spec: OpenAPISpec,
  fixture: ReplayFixture,
  cache: Map<string, ValidateFunction | null>,
  ajv: AjvInstance,
): ValidateFunction | null {
  const key = `${fixture.operation}\u0000${fixture.direction}\u0000${fixture.statusCode ?? ''}`;
  if (cache.has(key)) {
    return cache.get(key) ?? null;
  }

  const rawSchema = getOperationSchema(spec, fixture.operation, fixture.direction, fixture.statusCode);
  if (!rawSchema) {
    cache.set(key, null);
    return null;
  }

  const resolved = resolveSchema(spec, rawSchema);
  assertSafePatterns(resolved);
  const validate = ajv.compile(resolved);
  cache.set(key, validate);
  return validate;
}

const MAX_PATTERN_LENGTH = 256;
const NESTED_QUANTIFIER_RE = /(\+|\*|\{\d+,\d*\})[^()]*\)[\+\*\{]/;

function assertSafePatterns(node: unknown, depth = 0): void {
  if (depth > 32 || node === null || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const item of node) assertSafePatterns(item, depth + 1);
    return;
  }
  const obj = node as Record<string, unknown>;
  if (typeof obj.pattern === 'string') {
    if (obj.pattern.length > MAX_PATTERN_LENGTH || NESTED_QUANTIFIER_RE.test(obj.pattern)) {
      throw new Error(`Unsafe or overly complex regex pattern rejected: "${obj.pattern.slice(0, 64)}"`);
    }
  }
  for (const val of Object.values(obj)) {
    if (val !== null && typeof val === 'object') assertSafePatterns(val, depth + 1);
  }
}

function mapFailures(errors: ErrorObject[] | null | undefined): ReplayFailure[] {
  return (errors ?? []).map((error) => ({
    jsonPath: error.instancePath.length > 0 ? error.instancePath : '/',
    keyword: error.keyword,
    message: error.message ?? 'is invalid',
    params: error.params as Record<string, unknown>,
  }));
}

function summarize(results: ReplayCaseResult[]): ReplaySummary {
  return {
    total: results.length,
    broken: results.filter((result) => result.status === 'broken').length,
    passed: results.filter((result) => result.status === 'pass').length,
    alreadyInvalid: results.filter((result) => result.status === 'already_invalid').length,
    endpointRemoved: results.filter((result) => result.status === 'endpoint_removed').length,
    results,
  };
}

/** Deterministic JSON: object keys sorted, no timestamps, no undefined values. */
function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalize(value)) ?? 'null';
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalize);
  }
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, canonicalize((value as Record<string, unknown>)[key])]),
    );
  }
  return value;
}
