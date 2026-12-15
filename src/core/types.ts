/**
 * Shared types for ReplayGuard's deterministic contract engine.
 */

/* ------------------------------------------------------------------ */
/* OpenAPI document shapes (loose, parse-friendly)                     */
/* ------------------------------------------------------------------ */

export interface OpenAPISpec {
  openapi?: string;
  swagger?: string;
  info?: { title?: string; version?: string; [key: string]: unknown };
  paths?: Record<string, OpenAPIPathItem | undefined>;
  components?: OpenAPIComponents;
  [key: string]: unknown;
}

export interface OpenAPIComponents {
  schemas?: Record<string, OpenAPISchema | undefined>;
  requestBodies?: Record<string, unknown>;
  responses?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface OpenAPIPathItem {
  $ref?: string;
  get?: OpenAPIOperation;
  put?: OpenAPIOperation;
  post?: OpenAPIOperation;
  delete?: OpenAPIOperation;
  options?: OpenAPIOperation;
  head?: OpenAPIOperation;
  patch?: OpenAPIOperation;
  trace?: OpenAPIOperation;
  parameters?: OpenAPIParameter[];
  [key: string]: unknown;
}

export interface OpenAPIOperation {
  operationId?: string;
  summary?: string;
  description?: string;
  parameters?: OpenAPIParameter[];
  requestBody?: OpenAPIRequestBody;
  responses?: Record<string, OpenAPIResponse | undefined>;
  [key: string]: unknown;
}

export interface OpenAPIRequestBody {
  $ref?: string;
  required?: boolean;
  content?: Record<string, OpenAPIMediaType | undefined>;
  [key: string]: unknown;
}

export interface OpenAPIResponse {
  $ref?: string;
  description?: string;
  content?: Record<string, OpenAPIMediaType | undefined>;
  [key: string]: unknown;
}

export interface OpenAPIMediaType {
  schema?: OpenAPISchema;
  [key: string]: unknown;
}

export interface OpenAPIParameter {
  name?: string;
  in?: string;
  required?: boolean;
  schema?: OpenAPISchema;
  [key: string]: unknown;
}

/**
 * Subset of JSON Schema / OpenAPI Schema Object that ReplayGuard reasons
 * about. The index signature preserves unknown keywords for Ajv.
 */
export interface OpenAPISchema {
  $ref?: string;
  type?: string | string[];
  nullable?: boolean;
  properties?: Record<string, OpenAPISchema>;
  items?: OpenAPISchema | OpenAPISchema[];
  required?: string[];
  enum?: unknown[];
  format?: string;
  pattern?: string;
  minimum?: number;
  maximum?: number;
  exclusiveMinimum?: number | boolean;
  exclusiveMaximum?: number | boolean;
  minLength?: number;
  maxLength?: number;
  minItems?: number;
  maxItems?: number;
  minProperties?: number;
  maxProperties?: number;
  additionalProperties?: boolean | OpenAPISchema;
  allOf?: OpenAPISchema[];
  anyOf?: OpenAPISchema[];
  oneOf?: OpenAPISchema[];
  not?: OpenAPISchema;
  description?: string;
  default?: unknown;
  [key: string]: unknown;
}

/* ------------------------------------------------------------------ */
/* Contract diff                                                       */
/* ------------------------------------------------------------------ */

export type Severity = 'breaking' | 'warning' | 'info';

export type ChangeKind =
  | 'operation_removed'
  | 'field_removed'
  | 'type_mutation'
  | 'enum_incompatible'
  | 'required_added'
  | 'constraint_tightened'
  | 'nullable_removed';

export type Direction = 'request' | 'response';

export interface ContractChange {
  severity: Severity;
  kind: ChangeKind;
  operation: string;
  direction: Direction;
  jsonPath: string;
  oldValue: unknown;
  newValue: unknown;
  summary: string;
}

/* ------------------------------------------------------------------ */
/* Replay                                                              */
/* ------------------------------------------------------------------ */

export interface ReplayFixture {
  id: string;
  label: string;
  operation: string;
  direction: Direction;
  statusCode?: number;
  payload: unknown;
}

export interface ReplayFailure {
  jsonPath: string;
  keyword: string;
  message: string;
  params: Record<string, unknown>;
}

export type ReplayStatus = 'broken' | 'pass' | 'already_invalid' | 'endpoint_removed';

export interface ReplayCaseResult {
  fixtureId: string;
  label: string;
  operation: string;
  direction: Direction;
  baselineValid: boolean;
  newValid: boolean;
  status: ReplayStatus;
  failures: ReplayFailure[];
  payload: unknown;
}

export interface ReplaySummary {
  total: number;
  broken: number;
  passed: number;
  alreadyInvalid: number;
  endpointRemoved: number;
  results: ReplayCaseResult[];
}

/* ------------------------------------------------------------------ */
/* Report                                                              */
/* ------------------------------------------------------------------ */

export interface AnalysisReport {
  version: string;
  generatedAt: string;
  sha256: string;
  operationsAnalyzed: number;
  changes: ContractChange[];
  replay: ReplaySummary;
  vitestCode: string;
}
