import yaml from 'js-yaml';

import type {
  ChangeKind,
  ContractChange,
  Direction,
  OpenAPIOperation,
  OpenAPIResponse,
  OpenAPISchema,
  OpenAPISpec,
  Severity,
} from './types.js';

const HTTP_METHODS = ['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace'] as const;
const HTTP_METHOD_SET = new Set<string>(HTTP_METHODS);
const SCHEMA_REF_PREFIX = '#/components/schemas/';

/* ------------------------------------------------------------------ */
/* Parsing                                                             */
/* ------------------------------------------------------------------ */

export function parseSpec(input: string | object): OpenAPISpec {
  const raw = typeof input === 'string' ? parseSpecText(input) : input;

  if (!isRecord(raw)) {
    throw new Error('OpenAPI spec must be a JSON or YAML object.');
  }
  if (typeof raw.openapi !== 'string' && typeof raw.swagger !== 'string' && !isRecord(raw.paths)) {
    throw new Error('Input is not an OpenAPI document: missing openapi/swagger version and paths.');
  }

  return raw as OpenAPISpec;
}

function parseSpecText(input: string): unknown {
  if (input.trim().length === 0) {
    throw new Error('OpenAPI spec input is empty.');
  }
  try {
    return JSON.parse(input);
  } catch {
    return yaml.load(input, { schema: yaml.JSON_SCHEMA });
  }
}

/* ------------------------------------------------------------------ */
/* Schema resolution                                                   */
/* ------------------------------------------------------------------ */

/**
 * Resolve local `#/components/schemas/...` references into a standalone
 * schema. Recursive references collapse to `{}` (permissive) so callers can
 * safely hand the result to Ajv or embed it in generated code.
 */
export function resolveSchema(spec: OpenAPISpec, schema: OpenAPISchema | undefined): OpenAPISchema {
  return resolveNode(spec, schema, new Set<string>(), { depth: 0, expanded: 0 });
}

const MAX_RESOLVE_DEPTH = 32;
const MAX_RESOLVE_NODES = 5000;

interface ResolveState {
  depth: number;
  expanded: number;
}

function resolveNode(
  spec: OpenAPISpec,
  node: OpenAPISchema | undefined,
  stack: Set<string>,
  state: ResolveState,
): OpenAPISchema {
  if (!isRecord(node)) {
    return {};
  }

  /* Depth and expanded-node caps keep adversarial specs from blowing up
   * resolution; past the limit we collapse to the permissive schema. */
  if (state.depth >= MAX_RESOLVE_DEPTH || state.expanded >= MAX_RESOLVE_NODES) {
    return {};
  }

  state.depth += 1;
  state.expanded += 1;

  try {
    const { $ref, ...siblings } = node;
    const ref = typeof $ref === 'string' ? $ref : undefined;
    const resolvedSiblings = resolveChildren(spec, siblings, stack, state);

    if (!ref) {
      return normalizeNullable(resolvedSiblings);
    }

    const name = refName(ref);
    const schemas = spec.components?.schemas;
    const target = name && schemas && Object.hasOwn(schemas, name) ? schemas[name] : undefined;

    if (!target || stack.has(ref)) {
      return normalizeNullable(resolvedSiblings);
    }

    const base = resolveNode(spec, target, new Set(stack).add(ref), state);
    return normalizeNullable({ ...base, ...resolvedSiblings });
  } finally {
    state.depth -= 1;
  }
}

function resolveChildren(
  spec: OpenAPISpec,
  node: Record<string, unknown>,
  stack: Set<string>,
  state: ResolveState,
): OpenAPISchema {
  const result: OpenAPISchema = {};

  for (const [key, value] of Object.entries(node)) {
    if (key === 'properties' && isRecord(value)) {
      result.properties = Object.fromEntries(
        Object.entries(value).map(([name, child]) => [
          name,
          resolveNode(spec, child as OpenAPISchema, stack, state),
        ]),
      );
    } else if ((key === 'items' || key === 'additionalProperties' || key === 'not') && isRecord(value)) {
      result[key] = resolveNode(spec, value as OpenAPISchema, stack, state);
    } else if ((key === 'allOf' || key === 'anyOf' || key === 'oneOf') && Array.isArray(value)) {
      result[key] = value.map((child) => resolveNode(spec, child as OpenAPISchema, stack, state));
    } else {
      result[key] = value;
    }
  }

  return result;
}

/**
 * OpenAPI 3.0 expresses nullability as `nullable: true`; JSON Schema (and
 * Ajv) expect a union type. Convert declared types so resolved schemas
 * accept `null` the way the source contract intended.
 */
function normalizeNullable(schema: OpenAPISchema): OpenAPISchema {
  let current: OpenAPISchema = schema;

  // OpenAPI 3.0 boolean exclusiveMinimum/exclusiveMaximum -> JSON Schema draft-07 numeric
  if (current.exclusiveMinimum === true && typeof current.minimum === 'number') {
    const { minimum, ...rest } = current;
    current = { ...rest, exclusiveMinimum: minimum };
  } else if (current.exclusiveMinimum === false) {
    const { exclusiveMinimum, ...rest } = current;
    void exclusiveMinimum;
    current = rest;
  }

  if (current.exclusiveMaximum === true && typeof current.maximum === 'number') {
    const { maximum, ...rest } = current;
    current = { ...rest, exclusiveMaximum: maximum };
  } else if (current.exclusiveMaximum === false) {
    const { exclusiveMaximum, ...rest } = current;
    void exclusiveMaximum;
    current = rest;
  }

  if (current.nullable !== true) {
    return current;
  }

  const declared = current.type;
  if (typeof declared === 'string') {
    const { nullable, ...rest } = current;
    void nullable;
    return { ...rest, type: [declared, 'null'] };
  }
  if (Array.isArray(declared)) {
    const types = declared.filter((type): type is string => typeof type === 'string');
    if (!types.includes('null')) {
      const { nullable, ...rest } = current;
      void nullable;
      return { ...rest, type: [...types, 'null'] };
    }
  }

  return current;
}

function refName(ref: string): string | undefined {
  if (!ref.startsWith(SCHEMA_REF_PREFIX)) {
    return undefined;
  }
  return ref.slice(SCHEMA_REF_PREFIX.length).replace(/~1/g, '/').replace(/~0/g, '~');
}

/* ------------------------------------------------------------------ */
/* Operation lookup                                                    */
/* ------------------------------------------------------------------ */

/**
 * Extract the request or response schema for an operation such as
 * `"GET /pets"` (also accepts `"get /pets"` or `"GET:/pets"`).
 */
function resolveComponentRef<T>(
  spec: OpenAPISpec,
  node: T | undefined,
  section: 'requestBodies' | 'responses',
): T | undefined {
  if (!isRecord(node) || typeof node.$ref !== 'string') {
    return node;
  }
  const prefix = `#/components/${section}/`;
  if (!node.$ref.startsWith(prefix)) {
    return node;
  }
  const name = node.$ref.slice(prefix.length).replace(/~1/g, '/').replace(/~0/g, '~');
  const bucket = spec.components?.[section];
  if (isRecord(bucket) && Object.hasOwn(bucket, name) && isRecord(bucket[name])) {
    return bucket[name] as T;
  }
  return node;
}

export function getOperationSchema(
  spec: OpenAPISpec,
  operation: string,
  direction: Direction,
  statusCode?: number,
): OpenAPISchema | undefined {
  const entry = findOperation(spec, operation);
  if (!entry) {
    return undefined;
  }

  if (direction === 'request') {
    const reqBody = resolveComponentRef(spec, entry.operation.requestBody, 'requestBodies');
    return pickMediaSchema(reqBody?.content);
  }

  const rawResponse = pickResponse(entry.operation.responses, statusCode);
  const response = resolveComponentRef(spec, rawResponse, 'responses');
  return response ? pickMediaSchema(response.content) : undefined;
}

interface OperationEntry {
  method: string;
  path: string;
  operation: OpenAPIOperation;
}

function matchPathTemplate(template: string, concrete: string): boolean {
  const tSegs = template.split('/').filter(Boolean);
  const cSegs = concrete.split('/').filter(Boolean);
  if (tSegs.length !== cSegs.length) return false;
  return tSegs.every((seg, i) => (seg.startsWith('{') && seg.endsWith('}')) || seg === cSegs[i]);
}

function findOperation(spec: OpenAPISpec, operation: string): OperationEntry | undefined {
  const { method, path } = splitOperationKey(operation);
  const paths = spec.paths ?? {};
  let matchedPath = Object.hasOwn(paths, path) ? path : undefined;
  if (!matchedPath) {
    matchedPath = Object.keys(paths).find((tpl) => tpl.includes('{') && matchPathTemplate(tpl, path));
  }
  if (!matchedPath) {
    return undefined;
  }
  const item = paths[matchedPath];
  if (!item) {
    return undefined;
  }

  const candidates = method ? [method] : [...HTTP_METHODS];
  for (const candidate of candidates) {
    const value = (item as Record<string, unknown>)[candidate];
    if (isRecord(value)) {
      return { method: candidate, path: matchedPath, operation: value as OpenAPIOperation };
    }
  }

  return undefined;
}

function splitOperationKey(operation: string): { method?: string; path: string } {
  const trimmed = operation.trim();
  const match = /^([A-Za-z]+)\s*[:\s]\s*(\/\S*)$/.exec(trimmed);

  if (match && HTTP_METHOD_SET.has(match[1].toLowerCase())) {
    return { method: match[1].toLowerCase(), path: match[2] };
  }

  return { path: trimmed };
}

function pickResponse(
  responses: Record<string, OpenAPIResponse | undefined> | undefined,
  statusCode?: number,
): OpenAPIResponse | undefined {
  if (!responses) {
    return undefined;
  }

  if (statusCode !== undefined) {
    return responses[String(statusCode)];
  }

  const codes = Object.keys(responses);
  const success = codes.find((code) => /^2\d\d$/.test(code));
  return (success ? responses[success] : responses.default) ?? responses[codes[0]];
}

function pickMediaSchema(
  content: Record<string, { schema?: OpenAPISchema } | undefined> | undefined,
): OpenAPISchema | undefined {
  if (!content) {
    return undefined;
  }

  const keys = Object.keys(content);
  const preferred =
    keys.find((key) => key.toLowerCase() === 'application/json') ??
    keys.find((key) => key.toLowerCase().includes('json')) ??
    keys[0];

  return preferred ? content[preferred]?.schema : undefined;
}

/* ------------------------------------------------------------------ */
/* Diff                                                                */
/* ------------------------------------------------------------------ */

export function diffOpenApiSpecs(
  oldSpec: OpenAPISpec,
  newSpec: OpenAPISpec,
): { operationsAnalyzed: number; changes: ContractChange[] } {
  const oldOperations = collectOperations(oldSpec);
  const newOperations = collectOperations(newSpec);
  const operationKeys = [...new Set([...oldOperations.keys(), ...newOperations.keys()])].sort();
  const changes: ContractChange[] = [];

  for (const key of operationKeys) {
    const oldEntry = oldOperations.get(key);
    const newEntry = newOperations.get(key);

    if (oldEntry && !newEntry) {
      emit(changes, 'operation_removed', 'request', key, 'operation', true, false,
        `Operation ${key} was removed.`);
      continue;
    }

    if (!oldEntry || !newEntry) {
      continue;
    }

    compareRequest(oldSpec, newSpec, key, changes);
    compareResponses(oldSpec, newSpec, key, changes);
  }

  return { operationsAnalyzed: operationKeys.length, changes };
}

function collectOperations(spec: OpenAPISpec): Map<string, OperationEntry> {
  const operations = new Map<string, OperationEntry>();

  for (const [path, item] of Object.entries(spec.paths ?? {})) {
    if (!isRecord(item)) {
      continue;
    }
    for (const method of HTTP_METHODS) {
      const value = item[method];
      if (isRecord(value)) {
        operations.set(`${method.toUpperCase()} ${path}`, {
          method,
          path,
          operation: value as OpenAPIOperation,
        });
      }
    }
  }

  return operations;
}

function compareRequest(
  oldSpec: OpenAPISpec,
  newSpec: OpenAPISpec,
  operation: string,
  changes: ContractChange[],
): void {
  const oldSchema = getOperationSchema(oldSpec, operation, 'request');
  const newSchema = getOperationSchema(newSpec, operation, 'request');

  if (oldSchema && !newSchema) {
    emit(changes, 'field_removed', 'request', operation, 'request.body', true, null,
      'Request body schema was removed.');
    return;
  }

  if (!oldSchema || !newSchema) {
    return;
  }

  compareSchemas(oldSpec, newSpec, oldSchema, newSchema,
    { operation, direction: 'request', path: 'request.body' }, changes);
}

function compareResponses(
  oldSpec: OpenAPISpec,
  newSpec: OpenAPISpec,
  operation: string,
  changes: ContractChange[],
): void {
  const oldResponses = findOperation(oldSpec, operation)?.operation.responses ?? {};
  const newResponses = findOperation(newSpec, operation)?.operation.responses ?? {};
  const codes = [...new Set([...Object.keys(oldResponses), ...Object.keys(newResponses)])]
    .filter((code) => /^\d{3}$/.test(code))
    .sort();

  for (const code of codes) {
    const oldSchema = getOperationSchema(oldSpec, operation, 'response', Number(code));
    const newSchema = getOperationSchema(newSpec, operation, 'response', Number(code));
    const path = `response.${code}`;

    if (oldSchema && !newSchema) {
      emit(changes, 'field_removed', 'response', operation, path, true, null,
        `Response schema for status ${code} was removed.`);
      continue;
    }

    if (!oldSchema || !newSchema) {
      continue;
    }

    compareSchemas(oldSpec, newSpec, oldSchema, newSchema,
      { operation, direction: 'response', path }, changes);
  }
}

interface SchemaContext {
  operation: string;
  direction: Direction;
  path: string;
}

function flattenAllOf(schema: OpenAPISchema): OpenAPISchema {
  if (!Array.isArray(schema.allOf) || schema.allOf.length === 0) {
    return schema;
  }
  const mergedProps: Record<string, OpenAPISchema> = { ...(schema.properties ?? {}) };
  const mergedReq = new Set<string>(Array.isArray(schema.required) ? schema.required : []);
  let mergedType = schema.type;
  for (const part of schema.allOf) {
    const flat = flattenAllOf(part);
    if (flat.properties) {
      Object.assign(mergedProps, flat.properties);
    }
    if (Array.isArray(flat.required)) {
      for (const req of flat.required) mergedReq.add(req);
    }
    if (!mergedType && flat.type) mergedType = flat.type;
  }
  const { allOf, ...rest } = schema;
  void allOf;
  return {
    ...rest,
    ...(mergedType ? { type: mergedType } : {}),
    ...(Object.keys(mergedProps).length > 0 ? { properties: mergedProps } : {}),
    ...(mergedReq.size > 0 ? { required: [...mergedReq] } : {}),
  };
}

function compareSchemas(
  oldSpec: OpenAPISpec,
  newSpec: OpenAPISpec,
  oldRaw: OpenAPISchema,
  newRaw: OpenAPISchema,
  context: SchemaContext,
  changes: ContractChange[],
): void {
  const oldSchema = flattenAllOf(resolveSchema(oldSpec, oldRaw));
  const newSchema = flattenAllOf(resolveSchema(newSpec, newRaw));

  compareTypes(oldSchema, newSchema, context, changes);
  compareEnums(oldSchema, newSchema, context, changes);
  compareProperties(oldSpec, newSpec, oldSchema, newSchema, context, changes);
  compareConstraints(oldSchema, newSchema, context, changes);

  const oldItems = isRecord(oldSchema.items) ? (oldSchema.items as OpenAPISchema) : undefined;
  const newItems = isRecord(newSchema.items) ? (newSchema.items as OpenAPISchema) : undefined;
  if (oldItems && newItems) {
    compareSchemas(oldSpec, newSpec, oldItems, newItems,
      { ...context, path: `${context.path}[]` }, changes);
  } else if (oldItems && !newItems) {
    emit(changes, 'field_removed', context.direction, context.operation, `${context.path}[]`,
      oldItems, null, 'Array items schema was removed.');
  } else if (!oldItems && newItems && context.direction === 'request') {
    emit(changes, 'constraint_tightened', context.direction, context.operation, `${context.path}[]`,
      null, newItems, 'Array items schema constraint was introduced for a request array.');
  }
}

function compareTypes(
  oldSchema: OpenAPISchema,
  newSchema: OpenAPISchema,
  context: SchemaContext,
  changes: ContractChange[],
): void {
  const oldTypes = schemaTypes(oldSchema);
  const newTypes = schemaTypes(newSchema);

  if (oldTypes.has('null') && !newTypes.has('null')) {
    emit(changes, 'nullable_removed', context.direction, context.operation, context.path, true, false,
      'Null is no longer accepted.');
  }

  const oldConcrete = [...oldTypes].filter((type) => type !== 'null');
  const newConcrete = [...newTypes].filter((type) => type !== 'null');
  if (oldConcrete.length === 0 || newConcrete.length === 0) {
    return;
  }

  const removed = oldConcrete.filter((type) => !newTypes.has(type));
  if (removed.length > 0) {
    emit(changes, 'type_mutation', context.direction, context.operation, context.path,
      oldConcrete, newConcrete,
      `Type changed from ${oldConcrete.join(' | ')} to ${newConcrete.join(' | ')}.`);
  }
}

function compareEnums(
  oldSchema: OpenAPISchema,
  newSchema: OpenAPISchema,
  context: SchemaContext,
  changes: ContractChange[],
): void {
  const oldEnum = Array.isArray(oldSchema.enum) ? oldSchema.enum : undefined;
  const newEnum = Array.isArray(newSchema.enum) ? newSchema.enum : undefined;

  if (oldEnum && newEnum) {
    const oldKeys = new Set(oldEnum.map(enumKey));
    const newKeys = new Set(newEnum.map(enumKey));

    if (context.direction === 'request') {
      const removed = oldEnum.filter((value) => !newKeys.has(enumKey(value)));
      if (removed.length > 0) {
        emit(changes, 'enum_incompatible', context.direction, context.operation, context.path,
          oldEnum, newEnum, `Enum narrowed; removed values: ${removed.map(enumKey).join(', ')}.`);
      }
    } else {
      const added = newEnum.filter((value) => !oldKeys.has(enumKey(value)));
      if (added.length > 0) {
        emit(changes, 'enum_incompatible', context.direction, context.operation, context.path,
          oldEnum, newEnum, `Enum widened; new values: ${added.map(enumKey).join(', ')}.`);
      }
    }
    return;
  }

  if (!oldEnum && newEnum && context.direction === 'request') {
    emit(changes, 'enum_incompatible', context.direction, context.operation, context.path,
      null, newEnum, 'Enum constraint introduced for a request field.');
  } else if (oldEnum && !newEnum && context.direction === 'response') {
    emit(changes, 'enum_incompatible', context.direction, context.operation, context.path,
      oldEnum, null, 'Response enum constraint was removed (unbounded values may now be returned).');
  }
}

function compareProperties(
  oldSpec: OpenAPISpec,
  newSpec: OpenAPISpec,
  oldSchema: OpenAPISchema,
  newSchema: OpenAPISchema,
  context: SchemaContext,
  changes: ContractChange[],
): void {
  const oldProperties = isRecord(oldSchema.properties) ? oldSchema.properties : {};
  const newProperties = isRecord(newSchema.properties) ? newSchema.properties : {};
  const oldRequired = new Set(stringArray(oldSchema.required));
  const newRequired = new Set(stringArray(newSchema.required));

  for (const [name, oldProperty] of Object.entries(oldProperties)) {
    const newProperty = newProperties[name];
    const path = `${context.path}.${name}`;

    if (!newProperty) {
      emit(changes, 'field_removed', context.direction, context.operation, path,
        oldProperty, null, `Field "${name}" was removed.`);
      continue;
    }

    compareSchemas(oldSpec, newSpec, oldProperty, newProperty,
      { ...context, path }, changes);
  }

  for (const name of newRequired) {
    if (!oldRequired.has(name)) {
      emit(changes, 'required_added', context.direction, context.operation,
        `${context.path}.${name}`, false, true, `Field "${name}" became required.`);
    }
  }
}

function compareConstraints(
  oldSchema: OpenAPISchema,
  newSchema: OpenAPISchema,
  context: SchemaContext,
  changes: ContractChange[],
): void {
  const numericBounds: Array<[keyof OpenAPISchema, (oldValue: number, newValue: number) => boolean]> = [
    ['minimum', (oldValue, newValue) => newValue > oldValue],
    ['exclusiveMinimum', (oldValue, newValue) => newValue > oldValue],
    ['minLength', (oldValue, newValue) => newValue > oldValue],
    ['minItems', (oldValue, newValue) => newValue > oldValue],
    ['minProperties', (oldValue, newValue) => newValue > oldValue],
    ['maximum', (oldValue, newValue) => newValue < oldValue],
    ['exclusiveMaximum', (oldValue, newValue) => newValue < oldValue],
    ['maxLength', (oldValue, newValue) => newValue < oldValue],
    ['maxItems', (oldValue, newValue) => newValue < oldValue],
    ['maxProperties', (oldValue, newValue) => newValue < oldValue],
  ];

  for (const [key, isTighter] of numericBounds) {
    const oldValue = oldSchema[key];
    const newValue = newSchema[key];
    if (typeof oldValue === 'number' && typeof newValue === 'number' && isTighter(oldValue, newValue)) {
      emit(changes, 'constraint_tightened', context.direction, context.operation, context.path,
        oldValue, newValue, `Constraint "${String(key)}" tightened from ${oldValue} to ${newValue}.`);
    }
  }

  for (const key of ['pattern', 'format'] as const) {
    const oldValue = oldSchema[key];
    const newValue = newSchema[key];
    if (typeof newValue === 'string' && newValue !== oldValue) {
      emit(changes, 'constraint_tightened', context.direction, context.operation, context.path,
        oldValue ?? null, newValue, `Constraint "${key}" changed to "${newValue}".`);
    }
  }
}

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

function emit(
  changes: ContractChange[],
  kind: ChangeKind,
  direction: Direction,
  operation: string,
  jsonPath: string,
  oldValue: unknown,
  newValue: unknown,
  summary: string,
): void {
  changes.push({
    severity: severityOf(kind, direction),
    kind,
    operation,
    direction,
    jsonPath,
    oldValue,
    newValue,
    summary,
  });
}

function severityOf(kind: ChangeKind, direction: Direction): Severity {
  switch (kind) {
    case 'operation_removed':
    case 'type_mutation':
      return 'breaking';
    case 'field_removed':
      return direction === 'response' ? 'breaking' : 'warning';
    case 'enum_incompatible':
    case 'required_added':
    case 'constraint_tightened':
    case 'nullable_removed':
      return direction === 'request' ? 'breaking' : 'warning';
  }
}

function schemaTypes(schema: OpenAPISchema): Set<string> {
  const types = new Set<string>();
  const declared = schema.type;

  if (typeof declared === 'string') {
    types.add(declared);
  } else if (Array.isArray(declared)) {
    for (const type of declared) {
      if (typeof type === 'string') {
        types.add(type);
      }
    }
  }

  if (types.size === 0) {
    if (isRecord(schema.properties)) {
      types.add('object');
    } else if (Array.isArray(schema.enum)) {
      for (const value of schema.enum) {
        types.add(value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value);
      }
    }
  }

  if (schema.nullable === true) {
    types.add('null');
  }

  return types;
}

function enumKey(value: unknown): string {
  return JSON.stringify(value) ?? 'undefined';
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
