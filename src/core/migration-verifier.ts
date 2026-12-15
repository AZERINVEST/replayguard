import { createHash } from 'node:crypto';
import AjvImport from 'ajv';
import type { ValidateFunction } from 'ajv';
import addFormatsImport from 'ajv-formats';

import { getOperationSchema, resolveSchema } from './openapi-diff.js';
import type { AnalysisReport, OpenAPISpec, ReplayCaseResult } from './types.js';

interface AjvInstance {
  compile(schema: object): ValidateFunction;
}
type AjvConstructor = new (options?: Record<string, unknown>) => AjvInstance;
type FormatsPlugin = (ajv: AjvInstance) => unknown;

const Ajv = ((AjvImport as unknown as { default?: AjvConstructor }).default ?? AjvImport) as AjvConstructor;
const addFormats = ((addFormatsImport as unknown as { default?: FormatsPlugin }).default ?? addFormatsImport) as FormatsPlugin;

export type MigrationVerdict = 'SAFE_MIGRATED' | 'BLOCKED_UNSAFE' | 'MANUAL_REVIEW';

export interface MigrationVerificationCase {
  fixtureId: string;
  label: string;
  operation: string;
  verdict: MigrationVerdict;
  reason: string;
  appliedOp?: string;
  passesNewSchemaAfterTransform: boolean;
}

export interface MigrationVerificationReport {
  sha256: string;
  totalBrokenChecked: number;
  safeMigrated: number;
  blockedUnsafe: number;
  manualReview: number;
  cases: MigrationVerificationCase[];
}

const UNSAFE_SEMANTIC_FIELDS = /(amount|price|total|balance|currency|status|tool|action|role|permission)/i;
const CALLER_POLICY_FIELDS = /(idempotency|trace|customer_id|user_id|account_id|sku)/i;
const SAFE_DEFAULT_FIELDS: Record<string, string> = {
  warehouse_region: 'us-east',
  region: 'us-east',
};

/**
 * Deterministic, zero-eval migration safety verifier.
 * Evaluates each broken fixture and proves whether a whitelisted non-destructive
 * adapter transform satisfies the new schema, or blocks transformations that
 * would silently corrupt business/financial semantics.
 */
export function verifyMigrationSafety(
  newSpec: OpenAPISpec,
  report: AnalysisReport,
): MigrationVerificationReport {
  const ajv = new Ajv({ allErrors: true, strict: false, allowUnionTypes: true });
  addFormats(ajv);

  const failing = report.replay.results.filter(
    (r) => r.status === 'broken' || r.status === 'endpoint_removed',
  );

  const cases: MigrationVerificationCase[] = failing.map((item) =>
    verifySingleCase(newSpec, ajv, item),
  );

  const summary = {
    totalBrokenChecked: cases.length,
    safeMigrated: cases.filter((c) => c.verdict === 'SAFE_MIGRATED').length,
    blockedUnsafe: cases.filter((c) => c.verdict === 'BLOCKED_UNSAFE').length,
    manualReview: cases.filter((c) => c.verdict === 'MANUAL_REVIEW').length,
    cases,
  };

  const sha256 = createHash('sha256')
    .update(JSON.stringify(summary))
    .digest('hex');

  return { sha256, ...summary };
}

function verifySingleCase(
  newSpec: OpenAPISpec,
  ajv: AjvInstance,
  item: ReplayCaseResult,
): MigrationVerificationCase {
  if (item.status === 'endpoint_removed') {
    return {
      fixtureId: item.fixtureId,
      label: item.label,
      operation: item.operation,
      verdict: 'BLOCKED_UNSAFE',
      reason: `Endpoint ${item.operation} was removed; no client payload transform can restore a deleted route.`,
      passesNewSchemaAfterTransform: false,
    };
  }

  const rawSchema = getOperationSchema(newSpec, item.operation, item.direction);
  if (!rawSchema || typeof item.payload !== 'object' || item.payload === null || Array.isArray(item.payload)) {
    return {
      fixtureId: item.fixtureId,
      label: item.label,
      operation: item.operation,
      verdict: 'MANUAL_REVIEW',
      reason: 'Non-object payload or missing target schema requires manual review.',
      passesNewSchemaAfterTransform: false,
    };
  }

  // Inspect all failing fields to enforce semantic corruption guardrails
  for (const failure of item.failures) {
    const missingProp = typeof failure.params?.missingProperty === 'string' ? failure.params.missingProperty : '';
    const fieldName = (missingProp || failure.jsonPath.replace(/^\//, '')).trim();

    if (UNSAFE_SEMANTIC_FIELDS.test(fieldName)) {
      return {
        fixtureId: item.fixtureId,
        label: item.label,
        operation: item.operation,
        verdict: 'BLOCKED_UNSAFE',
        reason: `Blocked auto-patch on "${fieldName}" (${failure.keyword}: ${failure.message}) — rewriting financial, status, currency, or tool values silently corrupts business data.`,
        passesNewSchemaAfterTransform: false,
      };
    }

    if (CALLER_POLICY_FIELDS.test(fieldName)) {
      return {
        fixtureId: item.fixtureId,
        label: item.label,
        operation: item.operation,
        verdict: 'MANUAL_REVIEW',
        reason: `Field "${fieldName}" (${failure.keyword}) requires caller-supplied policy or lookup mapping (static defaults cause ID/idempotency collisions).`,
        passesNewSchemaAfterTransform: false,
      };
    }
  }

  // Attempt ONLY whitelisted safe default injections on a cloned copy
  const clone = structuredClone(item.payload) as Record<string, unknown>;
  const appliedOps: string[] = [];

  for (const failure of item.failures) {
    if (failure.keyword === 'required' && typeof failure.params?.missingProperty === 'string') {
      const prop = failure.params.missingProperty;
      if (Object.hasOwn(SAFE_DEFAULT_FIELDS, prop)) {
        clone[prop] = SAFE_DEFAULT_FIELDS[prop];
        appliedOps.push(`set_default(${prop} = "${SAFE_DEFAULT_FIELDS[prop]}")`);
      }
    }
  }

  if (appliedOps.length === 0) {
    return {
      fixtureId: item.fixtureId,
      label: item.label,
      operation: item.operation,
      verdict: 'MANUAL_REVIEW',
      reason: 'No whitelisted zero-risk transform applies; requires explicit engineering review.',
      passesNewSchemaAfterTransform: false,
    };
  }

  const validate = ajv.compile(resolveSchema(newSpec, rawSchema));
  const ok = Boolean(validate(clone));
  return {
    fixtureId: item.fixtureId,
    label: item.label,
    operation: item.operation,
    verdict: ok ? 'SAFE_MIGRATED' : 'MANUAL_REVIEW',
    reason: ok
      ? `Verified safe migration: applied ${appliedOps.join(', ')} and Ajv confirmed payload now passes new schema.`
      : `Applied ${appliedOps.join(', ')}, but payload still failed secondary schema checks.`,
    appliedOp: appliedOps.join(', '),
    passesNewSchemaAfterTransform: ok,
  };
}
