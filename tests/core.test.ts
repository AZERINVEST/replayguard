import { afterEach, describe, expect, it, vi } from 'vitest';
import * as ts from 'typescript';

import { analyzeWithFireworks } from '../src/core/fireworks-client.js';
import { verifyMigrationSafety } from '../src/core/migration-verifier.js';
import { diffOpenApiSpecs, parseSpec, resolveSchema } from '../src/core/openapi-diff.js';
import { runReplay } from '../src/core/replay-engine.js';
import { DEMO_PRESETS, getPresetById } from '../src/demos/presets.js';
import type {
  AnalysisReport,
  OpenAPISchema,
  OpenAPISpec,
  ReplayFixture,
} from '../src/core/types.js';

const ORIGINAL_API_KEY = process.env.FIREWORKS_API_KEY;
const ORIGINAL_BASE_URL = process.env.FIREWORKS_BASE_URL;
const ORIGINAL_MODEL = process.env.FIREWORKS_MODEL;

const reportCache = new Map<string, AnalysisReport>();

function reportFor(presetId: string): AnalysisReport {
  const cached = reportCache.get(presetId);
  if (cached) {
    return cached;
  }

  const preset = getPresetById(presetId);
  if (!preset) {
    throw new Error(`Unknown preset ${presetId}`);
  }

  const report = runReplay(
    parseSpec(preset.oldSpecYaml),
    parseSpec(preset.newSpecYaml),
    preset.fixtures,
  );
  reportCache.set(presetId, report);
  return report;
}

function syntaxErrors(source: string): string[] {
  const result = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.ESNext,
      target: ts.ScriptTarget.ES2022,
    },
    reportDiagnostics: true,
  });

  return (result.diagnostics ?? [])
    .filter((diagnostic) => diagnostic.category === ts.DiagnosticCategory.Error)
    .map((diagnostic) => ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'));
}

afterEach(() => {
  vi.unstubAllGlobals();

  if (ORIGINAL_API_KEY === undefined) {
    delete process.env.FIREWORKS_API_KEY;
  } else {
    process.env.FIREWORKS_API_KEY = ORIGINAL_API_KEY;
  }
  if (ORIGINAL_BASE_URL === undefined) {
    delete process.env.FIREWORKS_BASE_URL;
  } else {
    process.env.FIREWORKS_BASE_URL = ORIGINAL_BASE_URL;
  }
  if (ORIGINAL_MODEL === undefined) {
    delete process.env.FIREWORKS_MODEL;
  } else {
    process.env.FIREWORKS_MODEL = ORIGINAL_MODEL;
  }
});

describe('demo presets', () => {
  it('ships exactly three presets with twelve unique fixtures each', () => {
    expect(DEMO_PRESETS.map((preset) => preset.id)).toEqual([
      'payment-webhook',
      'order-fulfillment',
      'agent-tool-protocol',
    ]);

    for (const preset of DEMO_PRESETS) {
      expect(preset.title.length).toBeGreaterThan(0);
      expect(preset.tagline.length).toBeGreaterThan(0);
      expect(preset.category.length).toBeGreaterThan(0);
      expect(preset.fixtures).toHaveLength(12);

      const ids = new Set(preset.fixtures.map((fixture) => fixture.id));
      expect(ids.size).toBe(12);

      expect(getPresetById(preset.id)).toBe(preset);
    }

    expect(getPresetById('does-not-exist')).toBeUndefined();
  });

  it('payment-webhook: 5 broken, 6 pass, 1 already invalid, 0 removed', () => {
    const report = reportFor('payment-webhook');

    expect(report.replay.total).toBe(12);
    expect(report.replay.broken).toBe(5);
    expect(report.replay.passed).toBe(6);
    expect(report.replay.alreadyInvalid).toBe(1);
    expect(report.replay.endpointRemoved).toBe(0);

    const brokenIds = report.replay.results
      .filter((result) => result.status === 'broken')
      .map((result) => result.fixtureId);
    expect(brokenIds).toEqual(['pay-005', 'pay-006', 'pay-007', 'pay-008', 'pay-009']);

    const changeKinds = new Set(report.changes.map((change) => change.kind));
    expect(changeKinds).toContain('type_mutation');
    expect(changeKinds).toContain('enum_incompatible');
    expect(changeKinds).toContain('required_added');
    expect(changeKinds).toContain('constraint_tightened');
  });

  it('order-fulfillment: 5 broken, 7 pass, 0 removed', () => {
    const report = reportFor('order-fulfillment');

    expect(report.replay.total).toBe(12);
    expect(report.replay.broken).toBe(5);
    expect(report.replay.passed).toBe(7);
    expect(report.replay.alreadyInvalid).toBe(0);
    expect(report.replay.endpointRemoved).toBe(0);

    const brokenIds = report.replay.results
      .filter((result) => result.status === 'broken')
      .map((result) => result.fixtureId);
    expect(brokenIds).toEqual(['ord-005', 'ord-006', 'ord-007', 'ord-008', 'ord-009']);

    const summaries = report.changes.map((change) => change.summary).join(' ');
    expect(summaries).toContain('warehouse_region');
    expect(summaries).toContain('Enum narrowed');
    expect(summaries).toContain('pattern');
  });

  it('agent-tool-protocol: 4 broken, 7 pass, 1 endpoint removed', () => {
    const report = reportFor('agent-tool-protocol');

    expect(report.replay.total).toBe(12);
    expect(report.replay.broken).toBe(4);
    expect(report.replay.passed).toBe(7);
    expect(report.replay.alreadyInvalid).toBe(0);
    expect(report.replay.endpointRemoved).toBe(1);

    const removed = report.replay.results.filter(
      (result) => result.status === 'endpoint_removed',
    );
    expect(removed).toHaveLength(1);
    expect(removed[0].fixtureId).toBe('agt-del-001');
    expect(removed[0].operation).toBe('DELETE /v1/agents/sessions/{id}');

    const removal = report.changes.find((change) => change.kind === 'operation_removed');
    expect(removal?.operation).toBe('DELETE /v1/agents/sessions/{id}');
  });

  it('keeps every fixture status consistent with baseline and new validity', () => {
    for (const preset of DEMO_PRESETS) {
      const report = reportFor(preset.id);
      const newSpec = parseSpec(preset.newSpecYaml);

      for (const result of report.replay.results) {
        switch (result.status) {
          case 'broken':
            expect(result.baselineValid, `${preset.id}/${result.fixtureId}`).toBe(true);
            expect(result.newValid, `${preset.id}/${result.fixtureId}`).toBe(false);
            expect(result.failures.length).toBeGreaterThan(0);
            break;
          case 'pass':
            expect(result.baselineValid, `${preset.id}/${result.fixtureId}`).toBe(true);
            expect(result.newValid, `${preset.id}/${result.fixtureId}`).toBe(true);
            break;
          case 'already_invalid':
            expect(result.baselineValid, `${preset.id}/${result.fixtureId}`).toBe(false);
            break;
          case 'endpoint_removed':
            expect(result.newValid, `${preset.id}/${result.fixtureId}`).toBe(false);
            expect(newSpec.paths?.[result.operation.split(' ')[1]]).toBeUndefined();
            break;
        }
      }
    }
  });
});

describe('OpenAPI parsing and $ref resolution', () => {
  it('parses YAML and JSON into equivalent documents and rejects non-OpenAPI input', () => {
    const preset = getPresetById('payment-webhook');
    expect(preset).toBeDefined();

    const fromYaml = parseSpec(preset!.oldSpecYaml);
    const fromJson = parseSpec(JSON.stringify(fromYaml));

    expect(fromJson.info?.version).toBe(fromYaml.info?.version);
    expect(Object.keys(fromJson.paths ?? {})).toEqual(Object.keys(fromYaml.paths ?? {}));
    expect(fromJson.components?.schemas?.PaymentEventV1).toEqual(
      fromYaml.components?.schemas?.PaymentEventV1,
    );

    expect(() => parseSpec('')).toThrow(/empty/i);
    expect(() => parseSpec('title: not an api')).toThrow(/not an OpenAPI document/i);
    expect(() => parseSpec('just a string')).toThrow();
  });

  it('resolves recursive and mutually recursive $refs without looping', () => {
    const spec: OpenAPISpec = {
      openapi: '3.1.0',
      info: { title: 'Recursive', version: '1.0.0' },
      paths: {},
      components: {
        schemas: {
          Node: {
            type: 'object',
            required: ['value'],
            properties: {
              value: { type: 'string' },
              next: { $ref: '#/components/schemas/Node' },
            },
          },
          A: {
            type: 'object',
            properties: { b: { $ref: '#/components/schemas/B' } },
          },
          B: {
            type: 'object',
            properties: { a: { $ref: '#/components/schemas/A' } },
          },
        },
      },
    };

    const node = resolveSchema(spec, { $ref: '#/components/schemas/Node' });
    expect(node.type).toBe('object');
    expect(node.required).toEqual(['value']);

    const nodeProperties = node.properties as Record<string, OpenAPISchema>;
    expect(nodeProperties.value).toEqual({ type: 'string' });
    expect(nodeProperties.next).toEqual({});

    const a = resolveSchema(spec, { $ref: '#/components/schemas/A' });
    const b = a.properties?.b as OpenAPISchema;
    expect(b.type).toBe('object');
    expect(b.properties?.a).toEqual({});
  });
});

describe('determinism and codegen', () => {
  it('produces a stable SHA-256 for identical inputs and changes it when fixtures change', () => {
    const preset = getPresetById('order-fulfillment')!;
    const oldSpec = parseSpec(preset.oldSpecYaml);
    const newSpec = parseSpec(preset.newSpecYaml);

    const first = runReplay(oldSpec, newSpec, preset.fixtures);
    const second = runReplay(oldSpec, newSpec, preset.fixtures);

    expect(first.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(second.sha256).toBe(first.sha256);

    const mutatedFixtures: ReplayFixture[] = preset.fixtures.map((fixture) =>
      fixture.id === 'ord-001' ? { ...fixture, label: `${fixture.label} (edited)` } : fixture,
    );
    const third = runReplay(oldSpec, newSpec, mutatedFixtures);

    expect(third.sha256).not.toBe(first.sha256);
    expect(third.replay.broken).toBe(first.replay.broken);
  });

  it('generates a syntactically valid Vitest suite covering every fixture', () => {
    const report = reportFor('agent-tool-protocol');
    const code = report.vitestCode;

    expect(code).toContain("import { describe, expect, it } from 'vitest';");
    expect(code).toContain("import AjvImport from 'ajv';");
    expect(code).toContain('describe(');
    expect(code).toContain('it(');
    expect(code).toContain('expect.fail(');
    expect(code).toContain('endpoint removed');

    for (const preset of DEMO_PRESETS) {
      if (preset.id === 'agent-tool-protocol') {
        for (const fixture of preset.fixtures) {
          expect(code).toContain(fixture.id);
        }
      }
    }

    expect(syntaxErrors(code)).toEqual([]);
  });

  it('v1.2: resolves component requestBody $ref, OpenAPI 3.0 exclusiveMinimum: true, and allOf diff', () => {
    const oldSpec = parseSpec({
      openapi: '3.0.3',
      info: { title: 'V1', version: '1.0.0' },
      components: {
        requestBodies: {
          OrderBody: {
            content: {
              'application/json': {
                schema: {
                  allOf: [
                    { type: 'object', properties: { n: { type: 'number', minimum: 0, exclusiveMinimum: true } } },
                    { type: 'object', properties: { tag: { type: 'string' } } },
                  ],
                },
              },
            },
          },
        },
      },
      paths: {
        '/orders/{id}': {
          post: { requestBody: { $ref: '#/components/requestBodies/OrderBody' } },
        },
      },
    });
    const newSpec = parseSpec({
      openapi: '3.0.3',
      info: { title: 'V2', version: '2.0.0' },
      components: {
        requestBodies: {
          OrderBody: {
            content: {
              'application/json': {
                schema: {
                  allOf: [
                    { type: 'object', properties: { n: { type: 'number', minimum: 0, exclusiveMinimum: true } } },
                    { type: 'object', properties: { tag: { type: 'integer' } } },
                  ],
                },
              },
            },
          },
        },
      },
      paths: {
        '/orders/{id}': {
          post: { requestBody: { $ref: '#/components/requestBodies/OrderBody' } },
        },
      },
    });

    const diff = diffOpenApiSpecs(oldSpec, newSpec);
    expect(diff.changes.some((c) => c.kind === 'type_mutation' && c.jsonPath.includes('tag'))).toBe(true);

    const replay = runReplay(oldSpec, newSpec, [
      { id: 'c1', label: 'Concrete path', operation: 'POST /orders/ord_1001', direction: 'request', payload: { n: 5, tag: 'ok' } },
    ]);
    expect(replay.replay.endpointRemoved).toBe(0);
    expect(replay.replay.broken).toBe(1);
  });

  it('v1.2: migration safety gate blocks unsafe payment mutations and verifies safe defaults', () => {
    const payPreset = getPresetById('payment-webhook')!;
    const payReport = reportFor('payment-webhook');
    const paySafety = verifyMigrationSafety(parseSpec(payPreset.newSpecYaml), payReport);
    expect(paySafety.blockedUnsafe).toBeGreaterThanOrEqual(3);
    expect(paySafety.safeMigrated).toBe(0);

    const ordPreset = getPresetById('order-fulfillment')!;
    const ordReport = reportFor('order-fulfillment');
    const ordSafety = verifyMigrationSafety(parseSpec(ordPreset.newSpecYaml), ordReport);
    expect(ordSafety.safeMigrated).toBeGreaterThanOrEqual(1);
    expect(ordSafety.blockedUnsafe).toBeGreaterThanOrEqual(2);
  });
});

describe('Fireworks analysis', () => {
  it('falls back deterministically without an API key and explains every failure', async () => {
    delete process.env.FIREWORKS_API_KEY;

    const report = reportFor('payment-webhook');
    const analysis = await analyzeWithFireworks(report);

    expect(analysis.mode).toBe('deterministic-fallback');
    expect(analysis.provider).toBe('replayguard');
    expect(analysis.fallbackReason).toMatch(/FIREWORKS_API_KEY/i);
    expect(analysis.requestId).toBe(`deterministic-${report.sha256.slice(0, 12)}`);
    expect(analysis.promptTokens).toBe(0);
    expect(analysis.completionTokens).toBe(0);
    expect(analysis.latencyMs).toBeGreaterThanOrEqual(0);

    expect(analysis.executiveSummary).toContain('12 captured fixtures');
    expect(analysis.executiveSummary).toContain('5 break');
    expect(analysis.executiveSummary).toContain('6 still pass');

    const failingIds = report.replay.results
      .filter((result) => result.status === 'broken' || result.status === 'endpoint_removed')
      .map((result) => result.fixtureId);
    expect(analysis.clientImpacts.map((impact) => impact.fixtureId)).toEqual(failingIds);

    for (const impact of analysis.clientImpacts) {
      expect(impact.impact.length).toBeGreaterThan(0);
      expect(impact.fix.length).toBeGreaterThan(0);
    }

    const requiredImpact = analysis.clientImpacts.find((impact) => impact.fixtureId === 'pay-007');
    expect(requiredImpact?.impact).toContain('idempotency_key');
    expect(requiredImpact?.fix).toContain('idempotency_key');

    expect(analysis.migrationShim).toContain('export function adaptRequest');
    expect(analysis.migrationShim).toContain('customer_id');
    expect(analysis.migrationShim).toContain('idempotency_key');
    expect(analysis.migrationShim).toContain('POST /v1/webhooks/payment');
    expect(analysis.migrationShim).not.toContain('ENUM_REMAPS');
    expect(analysis.migrationShim).not.toContain('NUMERIC_BOUNDS');
    expect(analysis.migrationShim).not.toContain('clamped');
    expect(syntaxErrors(analysis.migrationShim)).toEqual([]);
  });

  it('includes removed endpoints and manual notes in the shim', async () => {
    delete process.env.FIREWORKS_API_KEY;

    const report = reportFor('agent-tool-protocol');
    const analysis = await analyzeWithFireworks(report);

    expect(analysis.mode).toBe('deterministic-fallback');

    const removed = analysis.clientImpacts.find((impact) => impact.fixtureId === 'agt-del-001');
    expect(removed?.impact).toContain('removed');
    expect(removed?.fix).toContain('DELETE /v1/agents/sessions/{id}');

    expect(analysis.migrationShim).toContain('MANUAL_MIGRATION_NOTES');
    expect(analysis.migrationShim).toContain('Operation DELETE /v1/agents/sessions/{id} was removed');
    expect(analysis.migrationShim).toContain('trace_id');
  });

  it('falls back cleanly when Fireworks returns malformed JSON', async () => {
    process.env.FIREWORKS_API_KEY = 'test-key';
    process.env.FIREWORKS_BASE_URL = 'https://fireworks.test/v1';
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('this is not json', { status: 200 })),
    );

    const report = reportFor('order-fulfillment');
    const analysis = await analyzeWithFireworks(report);

    expect(analysis.mode).toBe('deterministic-fallback');
    expect(analysis.fallbackReason?.length).toBeGreaterThan(0);
    expect(analysis.clientImpacts).toHaveLength(5);
    expect(analysis.migrationShim).toContain('warehouse_region');
  });

  it('uses the live Fireworks response when the API succeeds', async () => {
    process.env.FIREWORKS_API_KEY = 'test-key';
    process.env.FIREWORKS_BASE_URL = 'https://fireworks.test/v1/';
    process.env.FIREWORKS_MODEL = 'accounts/fireworks/models/test-model';

    const livePayload = {
      executiveSummary: 'Live summary from Fireworks.',
      clientImpacts: [
        { fixtureId: 'ord-005', impact: 'warehouse_region missing', fix: 'send warehouse_region' },
      ],
      migrationShim: 'export const shim = true;\n',
    };

    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({
          id: 'req-test-1',
          model: 'accounts/fireworks/models/test-model',
          choices: [{ message: { content: JSON.stringify(livePayload) } }],
          usage: { prompt_tokens: 321, completion_tokens: 123 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    );
    vi.stubGlobal('fetch', fetchMock);

    const analysis = await analyzeWithFireworks(reportFor('order-fulfillment'));

    expect(analysis.mode).toBe('live');
    expect(analysis.provider).toBe('fireworks');
    expect(analysis.model).toBe('accounts/fireworks/models/test-model');
    expect(analysis.requestId).toBe('req-test-1');
    expect(analysis.promptTokens).toBe(321);
    expect(analysis.completionTokens).toBe(123);
    expect(analysis.executiveSummary).toBe('Live summary from Fireworks.');
    expect(analysis.clientImpacts).toEqual(livePayload.clientImpacts);
    expect(analysis.migrationShim).toBe(livePayload.migrationShim);
    expect(analysis.fallbackReason).toBeUndefined();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://fireworks.test/v1/chat/completions');
    expect(init.method).toBe('POST');
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    expect(body.model).toBe('accounts/fireworks/models/test-model');
    expect(body.response_format).toEqual({ type: 'json_object' });
    expect(body.messages).toHaveLength(2);
  });
});
