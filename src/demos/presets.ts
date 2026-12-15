import type { ReplayFixture } from '../core/types.js';

export interface DemoPreset {
  id: string;
  title: string;
  tagline: string;
  category: string;
  oldSpecYaml: string;
  newSpecYaml: string;
  fixtures: ReplayFixture[];
}

/* ------------------------------------------------------------------ */
/* Preset 1 — Stripe-style Payment Webhook v1 -> v2                    */
/* ------------------------------------------------------------------ */

const PAYMENT_WEBHOOK_OLD = `
openapi: 3.1.0
info:
  title: Payment Webhook API
  version: 1.0.0
paths:
  /v1/webhooks/payment:
    post:
      operationId: receivePaymentEvent
      summary: Receive a payment lifecycle webhook
      requestBody:
        required: true
        content:
          application/json:
            schema:
              $ref: '#/components/schemas/PaymentEventV1'
      responses:
        '200':
          description: Webhook accepted
          content:
            application/json:
              schema:
                $ref: '#/components/schemas/WebhookAckV1'
components:
  schemas:
    PaymentEventV1:
      type: object
      required:
        - event_id
        - type
        - amount
        - currency
        - status
      properties:
        event_id:
          type: string
          format: uuid
        type:
          type: string
          enum:
            - payment.created
            - payment.succeeded
            - payment.failed
            - payment.refunded
        amount:
          type: number
          minimum: 1
        currency:
          type: string
          enum:
            - usd
            - eur
            - gbp
        customer_id:
          type: string
          description: Legacy string customer identifier
        status:
          type: string
          enum:
            - pending
            - succeeded
            - failed
            - refunded
        created_at:
          type: string
          format: date-time
        metadata:
          type: object
          additionalProperties: true
    WebhookAckV1:
      type: object
      required:
        - received
        - event_id
      properties:
        received:
          type: boolean
        event_id:
          type: string
        duplicate:
          type: boolean
`;

const PAYMENT_WEBHOOK_NEW = `
openapi: 3.1.0
info:
  title: Payment Webhook API
  version: 2.0.0
paths:
  /v1/webhooks/payment:
    post:
      operationId: receivePaymentEvent
      summary: Receive a payment lifecycle webhook
      requestBody:
        required: true
        content:
          application/json:
            schema:
              $ref: '#/components/schemas/PaymentEventV2'
      responses:
        '200':
          description: Webhook accepted
          content:
            application/json:
              schema:
                $ref: '#/components/schemas/WebhookAckV2'
components:
  schemas:
    PaymentEventV2:
      type: object
      required:
        - event_id
        - type
        - amount
        - currency
        - status
        - idempotency_key
      properties:
        event_id:
          type: string
          format: uuid
        type:
          type: string
          enum:
            - payment.created
            - payment.succeeded
            - payment.failed
            - payment.refunded
        amount:
          type: integer
          minimum: 100
          description: Amount in minor units (cents)
        currency:
          type: string
          enum:
            - usd
            - eur
            - gbp
        customer_id:
          type: integer
          description: Numeric customer identifier
        status:
          type: string
          enum:
            - succeeded
            - failed
            - refunded
        idempotency_key:
          type: string
          minLength: 8
        created_at:
          type: string
          format: date-time
        metadata:
          type: object
          additionalProperties: true
        livemode:
          type: boolean
    WebhookAckV2:
      type: object
      required:
        - received
        - event_id
      properties:
        received:
          type: boolean
        event_id:
          type: string
        duplicate:
          type: boolean
        processed_at:
          type: string
          format: date-time
`;

const paymentWebhookFixtures: ReplayFixture[] = [
  {
    id: 'pay-001',
    label: 'Successful card charge (USD)',
    operation: 'POST /v1/webhooks/payment',
    direction: 'request',
    payload: {
      event_id: '3f7c1b9e-5a2d-4c8f-9b1a-2d6e8f0a4c11',
      type: 'payment.succeeded',
      amount: 1250,
      currency: 'usd',
      status: 'succeeded',
      created_at: '2025-11-02T14:03:11Z',
      idempotency_key: 'idem_01H8Z3K4Q9',
      metadata: { order_ref: 'A-1042' },
    },
  },
  {
    id: 'pay-002',
    label: 'Failed card charge (GBP)',
    operation: 'POST /v1/webhooks/payment',
    direction: 'request',
    payload: {
      event_id: 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d',
      type: 'payment.failed',
      amount: 4200,
      currency: 'gbp',
      status: 'failed',
      created_at: '2025-11-03T09:12:44Z',
      idempotency_key: 'idem_01H8Z5M2X7',
    },
  },
  {
    id: 'pay-003',
    label: 'Refund settled in EUR',
    operation: 'POST /v1/webhooks/payment',
    direction: 'request',
    payload: {
      event_id: '7d4e2f10-9c3b-4a58-b6d7-1e0f2a3b4c5d',
      type: 'payment.refunded',
      amount: 1500,
      currency: 'eur',
      status: 'refunded',
      created_at: '2025-11-04T18:45:02Z',
      idempotency_key: 'idem_01H8Z7P4R2',
      metadata: { reason: 'customer_request' },
    },
  },
  {
    id: 'pay-004',
    label: 'Minimum amount boundary (100 cents)',
    operation: 'POST /v1/webhooks/payment',
    direction: 'request',
    payload: {
      event_id: 'c9b8a7f6-e5d4-4c3b-8a19-0f1e2d3c4b5a',
      type: 'payment.succeeded',
      amount: 100,
      currency: 'eur',
      status: 'succeeded',
      created_at: '2025-11-05T07:01:59Z',
      idempotency_key: 'idem_01H8Z9T6V4',
    },
  },
  {
    id: 'pay-005',
    label: 'Legacy string customer id',
    operation: 'POST /v1/webhooks/payment',
    direction: 'request',
    payload: {
      event_id: '2b3c4d5e-6f70-4a8b-9c0d-1e2f3a4b5c6d',
      type: 'payment.succeeded',
      amount: 2500,
      currency: 'usd',
      customer_id: 'cus_9f2ab',
      status: 'succeeded',
      created_at: '2025-11-06T11:22:33Z',
      idempotency_key: 'idem_01H8ZB8W1Y',
    },
  },
  {
    id: 'pay-006',
    label: 'Pending status removed in v2',
    operation: 'POST /v1/webhooks/payment',
    direction: 'request',
    payload: {
      event_id: '5e6f7a8b-9c0d-4e1f-8a2b-3c4d5e6f7a8b',
      type: 'payment.created',
      amount: 1250,
      currency: 'usd',
      status: 'pending',
      created_at: '2025-11-06T12:00:00Z',
      idempotency_key: 'idem_01H8ZC0X3A',
    },
  },
  {
    id: 'pay-007',
    label: 'Missing idempotency key',
    operation: 'POST /v1/webhooks/payment',
    direction: 'request',
    payload: {
      event_id: '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d',
      type: 'payment.succeeded',
      amount: 9900,
      currency: 'usd',
      status: 'succeeded',
      created_at: '2025-11-07T08:15:20Z',
    },
  },
  {
    id: 'pay-008',
    label: 'Fractional amount in dollars',
    operation: 'POST /v1/webhooks/payment',
    direction: 'request',
    payload: {
      event_id: '1f2e3d4c-5b6a-4f8e-9d0c-1b2a3f4e5d6c',
      type: 'payment.succeeded',
      amount: 42.5,
      currency: 'usd',
      status: 'succeeded',
      created_at: '2025-11-07T13:40:05Z',
      idempotency_key: 'idem_01H8ZE2Z5C',
    },
  },
  {
    id: 'pay-009',
    label: 'Amount below the new 100-cent floor',
    operation: 'POST /v1/webhooks/payment',
    direction: 'request',
    payload: {
      event_id: '8c7b6a5f-4e3d-4c2b-9a10-2f3e4d5c6b7a',
      type: 'payment.succeeded',
      amount: 75,
      currency: 'eur',
      status: 'succeeded',
      created_at: '2025-11-08T10:05:45Z',
      idempotency_key: 'idem_01H8ZF4B7E',
    },
  },
  {
    id: 'pay-010',
    label: 'Unsupported JPY currency (already invalid)',
    operation: 'POST /v1/webhooks/payment',
    direction: 'request',
    payload: {
      event_id: '4d5e6f70-8a9b-4c1d-9e2f-3a4b5c6d7e8f',
      type: 'payment.succeeded',
      amount: 5000,
      currency: 'jpy',
      status: 'succeeded',
      created_at: '2025-11-08T16:30:00Z',
    },
  },
  {
    id: 'pay-ack-001',
    label: 'Acknowledgement envelope',
    operation: 'POST /v1/webhooks/payment',
    direction: 'response',
    statusCode: 200,
    payload: {
      received: true,
      event_id: 'evt_9c1d2e3f',
    },
  },
  {
    id: 'pay-ack-002',
    label: 'Duplicate acknowledgement',
    operation: 'POST /v1/webhooks/payment',
    direction: 'response',
    statusCode: 200,
    payload: {
      received: true,
      event_id: 'evt_9c1d2e3f',
      duplicate: true,
    },
  },
];

/* ------------------------------------------------------------------ */
/* Preset 2 — E-Commerce Order API v2 -> v3                            */
/* ------------------------------------------------------------------ */

const ORDER_FULFILLMENT_OLD = `
openapi: 3.1.0
info:
  title: Order Fulfillment API
  version: 2.0.0
paths:
  /v2/orders:
    post:
      operationId: createOrder
      summary: Create a fulfilment order
      requestBody:
        required: true
        content:
          application/json:
            schema:
              $ref: '#/components/schemas/OrderCreateV2'
      responses:
        '201':
          description: Order created
          content:
            application/json:
              schema:
                $ref: '#/components/schemas/OrderV2'
  /v2/orders/{id}:
    get:
      operationId: getOrder
      summary: Read an order
      parameters:
        - name: id
          in: path
          required: true
          schema:
            type: string
      responses:
        '200':
          description: Order
          content:
            application/json:
              schema:
                $ref: '#/components/schemas/OrderV2'
components:
  schemas:
    OrderItemV2:
      type: object
      required:
        - sku
        - quantity
        - unit_price_cents
      properties:
        sku:
          type: string
          pattern: '^[A-Z0-9]{4,12}$'
        quantity:
          type: integer
          minimum: 1
        unit_price_cents:
          type: integer
          minimum: 0
    OrderCreateV2:
      type: object
      required:
        - customer_id
        - currency
        - items
      properties:
        customer_id:
          type: string
        currency:
          type: string
          enum:
            - usd
            - eur
            - gbp
            - cad
        items:
          type: array
          minItems: 1
          items:
            $ref: '#/components/schemas/OrderItemV2'
        notes:
          type: string
          maxLength: 500
    OrderV2:
      type: object
      required:
        - id
        - currency
        - status
        - total_cents
      properties:
        id:
          type: string
        currency:
          type: string
          enum:
            - usd
            - eur
            - gbp
            - cad
        status:
          type: string
          enum:
            - pending
            - paid
            - shipped
            - delivered
        total_cents:
          type: integer
          minimum: 0
        tracking_number:
          type: string
`;

const ORDER_FULFILLMENT_NEW = `
openapi: 3.1.0
info:
  title: Order Fulfillment API
  version: 3.0.0
paths:
  /v2/orders:
    post:
      operationId: createOrder
      summary: Create a fulfilment order
      requestBody:
        required: true
        content:
          application/json:
            schema:
              $ref: '#/components/schemas/OrderCreateV3'
      responses:
        '201':
          description: Order created
          content:
            application/json:
              schema:
                $ref: '#/components/schemas/OrderV3'
  /v2/orders/{id}:
    get:
      operationId: getOrder
      summary: Read an order
      parameters:
        - name: id
          in: path
          required: true
          schema:
            type: string
      responses:
        '200':
          description: Order
          content:
            application/json:
              schema:
                $ref: '#/components/schemas/OrderV3'
components:
  schemas:
    OrderItemV3:
      type: object
      required:
        - sku
        - quantity
        - unit_price_cents
      properties:
        sku:
          type: string
          pattern: '^[A-Z]{2}[0-9]{4}$'
          description: Two-letter warehouse class followed by four digits
        quantity:
          type: integer
          minimum: 1
        unit_price_cents:
          type: integer
          minimum: 0
    OrderCreateV3:
      type: object
      required:
        - customer_id
        - currency
        - items
        - warehouse_region
      properties:
        customer_id:
          type: string
        currency:
          type: string
          enum:
            - usd
            - eur
        warehouse_region:
          type: string
        items:
          type: array
          minItems: 1
          items:
            $ref: '#/components/schemas/OrderItemV3'
        notes:
          type: string
          maxLength: 500
        priority:
          type: string
          enum:
            - standard
            - express
    OrderV3:
      type: object
      required:
        - id
        - currency
        - status
        - total_cents
      properties:
        id:
          type: string
        currency:
          type: string
          enum:
            - usd
            - eur
            - gbp
            - cad
        status:
          type: string
          enum:
            - pending
            - paid
            - shipped
            - delivered
        total_cents:
          type: integer
          minimum: 0
        tracking_number:
          type: string
        warehouse_region:
          type: string
`;

const orderFulfillmentFixtures: ReplayFixture[] = [
  {
    id: 'ord-001',
    label: 'Single-item USD order',
    operation: 'POST /v2/orders',
    direction: 'request',
    payload: {
      customer_id: 'cust_8812',
      currency: 'usd',
      warehouse_region: 'us-east',
      items: [{ sku: 'AB1234', quantity: 2, unit_price_cents: 1499 }],
    },
  },
  {
    id: 'ord-002',
    label: 'EUR order with delivery notes',
    operation: 'POST /v2/orders',
    direction: 'request',
    payload: {
      customer_id: 'cust_4401',
      currency: 'eur',
      warehouse_region: 'eu-central',
      items: [{ sku: 'CD5678', quantity: 1, unit_price_cents: 999 }],
      notes: 'Leave at reception',
    },
  },
  {
    id: 'ord-003',
    label: 'Multi-line USD order',
    operation: 'POST /v2/orders',
    direction: 'request',
    payload: {
      customer_id: 'cust_1199',
      currency: 'usd',
      warehouse_region: 'us-west',
      items: [
        { sku: 'EF9012', quantity: 3, unit_price_cents: 2599 },
        { sku: 'GH3456', quantity: 1, unit_price_cents: 450 },
      ],
      priority: 'express',
    },
  },
  {
    id: 'ord-004',
    label: 'EUR bulk order',
    operation: 'POST /v2/orders',
    direction: 'request',
    payload: {
      customer_id: 'cust_7720',
      currency: 'eur',
      warehouse_region: 'eu-west',
      items: [{ sku: 'IJ7890', quantity: 5, unit_price_cents: 250 }],
    },
  },
  {
    id: 'ord-005',
    label: 'Missing warehouse_region',
    operation: 'POST /v2/orders',
    direction: 'request',
    payload: {
      customer_id: 'cust_3005',
      currency: 'usd',
      items: [{ sku: 'AB1234', quantity: 1, unit_price_cents: 1999 }],
    },
  },
  {
    id: 'ord-006',
    label: 'GBP currency dropped in v3',
    operation: 'POST /v2/orders',
    direction: 'request',
    payload: {
      customer_id: 'cust_5510',
      currency: 'gbp',
      warehouse_region: 'uk-south',
      items: [{ sku: 'KL2345', quantity: 1, unit_price_cents: 1299 }],
    },
  },
  {
    id: 'ord-007',
    label: 'CAD currency dropped in v3',
    operation: 'POST /v2/orders',
    direction: 'request',
    payload: {
      customer_id: 'cust_6621',
      currency: 'cad',
      warehouse_region: 'ca-central',
      items: [{ sku: 'MN6789', quantity: 2, unit_price_cents: 899 }],
    },
  },
  {
    id: 'ord-008',
    label: 'Legacy six-character SKU',
    operation: 'POST /v2/orders',
    direction: 'request',
    payload: {
      customer_id: 'cust_8890',
      currency: 'usd',
      warehouse_region: 'us-east',
      items: [{ sku: 'ABC123', quantity: 1, unit_price_cents: 1799 }],
    },
  },
  {
    id: 'ord-009',
    label: 'Long legacy SKU outside the new pattern',
    operation: 'POST /v2/orders',
    direction: 'request',
    payload: {
      customer_id: 'cust_9902',
      currency: 'eur',
      warehouse_region: 'eu-central',
      items: [{ sku: 'LEGACY99', quantity: 4, unit_price_cents: 320 }],
    },
  },
  {
    id: 'ord-get-001',
    label: 'Shipped USD order read',
    operation: 'GET /v2/orders/{id}',
    direction: 'response',
    statusCode: 200,
    payload: {
      id: 'ord_1001',
      currency: 'usd',
      status: 'shipped',
      total_cents: 2998,
      tracking_number: '1Z999AA10123456784',
    },
  },
  {
    id: 'ord-get-002',
    label: 'Delivered EUR order read',
    operation: 'GET /v2/orders/{id}',
    direction: 'response',
    statusCode: 200,
    payload: {
      id: 'ord_1002',
      currency: 'eur',
      status: 'delivered',
      total_cents: 999,
    },
  },
  {
    id: 'ord-get-003',
    label: 'Paid GBP order read',
    operation: 'GET /v2/orders/{id}',
    direction: 'response',
    statusCode: 200,
    payload: {
      id: 'ord_1003',
      currency: 'gbp',
      status: 'paid',
      total_cents: 4500,
    },
  },
];

/* ------------------------------------------------------------------ */
/* Preset 3 — AI Agent Tool-Call & Settlement API v1 -> v2             */
/* ------------------------------------------------------------------ */

const AGENT_TOOL_OLD = `
openapi: 3.1.0
info:
  title: Agent Tool Protocol
  version: 1.0.0
paths:
  /v1/agents/execute:
    post:
      operationId: executeAgentTool
      summary: Execute a tool call on behalf of an agent
      requestBody:
        required: true
        content:
          application/json:
            schema:
              $ref: '#/components/schemas/AgentExecuteV1'
      responses:
        '200':
          description: Tool result
          content:
            application/json:
              schema:
                $ref: '#/components/schemas/AgentResultV1'
  /v1/agents/sessions/{id}:
    delete:
      operationId: closeAgentSession
      summary: Close an agent session
      parameters:
        - name: id
          in: path
          required: true
          schema:
            type: string
      responses:
        '200':
          description: Session closed
          content:
            application/json:
              schema:
                $ref: '#/components/schemas/SessionCloseV1'
components:
  schemas:
    SettlementV1:
      type: object
      required:
        - amount_cents
        - currency
      properties:
        amount_cents:
          type: integer
          minimum: 1
        currency:
          type: string
          enum:
            - usd
            - eur
    AgentExecuteV1:
      type: object
      required:
        - agent_id
        - tool
        - input
      properties:
        agent_id:
          type: string
        tool:
          type: string
          enum:
            - search
            - calculator
            - code_interpreter
            - http_request
        input:
          type: object
          additionalProperties: true
        session_id:
          type: string
        max_tokens:
          type: integer
          minimum: 1
          maximum: 8192
        settlement:
          $ref: '#/components/schemas/SettlementV1'
    AgentResultV1:
      type: object
      required:
        - result
        - usage
      properties:
        result:
          type: object
          additionalProperties: true
        usage:
          type: object
          required:
            - input_tokens
            - output_tokens
          properties:
            input_tokens:
              type: integer
              minimum: 0
            output_tokens:
              type: integer
              minimum: 0
        settlement_id:
          type: string
    SessionCloseV1:
      type: object
      required:
        - closed
      properties:
        closed:
          type: boolean
`;

const AGENT_TOOL_NEW = `
openapi: 3.1.0
info:
  title: Agent Tool Protocol
  version: 2.0.0
paths:
  /v1/agents/execute:
    post:
      operationId: executeAgentTool
      summary: Execute a tool call on behalf of an agent
      requestBody:
        required: true
        content:
          application/json:
            schema:
              $ref: '#/components/schemas/AgentExecuteV2'
      responses:
        '200':
          description: Tool result
          content:
            application/json:
              schema:
                $ref: '#/components/schemas/AgentResultV2'
components:
  schemas:
    SettlementV2:
      type: object
      required:
        - amount_cents
        - currency
      properties:
        amount_cents:
          type: integer
          minimum: 1
        currency:
          type: string
          enum:
            - usd
    AgentExecuteV2:
      type: object
      required:
        - agent_id
        - tool
        - input
        - trace_id
      properties:
        agent_id:
          type: string
        tool:
          type: string
          enum:
            - search
            - calculator
            - code_interpreter
        input:
          type: object
          additionalProperties: true
        session_id:
          type: string
        trace_id:
          type: string
        max_tokens:
          type: integer
          minimum: 1
          maximum: 4096
        temperature:
          type: number
          minimum: 0
          maximum: 2
        settlement:
          $ref: '#/components/schemas/SettlementV2'
    AgentResultV2:
      type: object
      required:
        - result
        - usage
      properties:
        result:
          type: object
          additionalProperties: true
        usage:
          type: object
          required:
            - input_tokens
            - output_tokens
          properties:
            input_tokens:
              type: integer
              minimum: 0
            output_tokens:
              type: integer
              minimum: 0
        settlement_id:
          type: string
        trace_id:
          type: string
`;

const agentToolFixtures: ReplayFixture[] = [
  {
    id: 'agt-001',
    label: 'Web search tool call',
    operation: 'POST /v1/agents/execute',
    direction: 'request',
    payload: {
      agent_id: 'agt_research_01',
      tool: 'search',
      input: { query: 'latest EU AI Act amendments' },
      trace_id: 'trace_7f3a9c',
      max_tokens: 1024,
      settlement: { amount_cents: 120, currency: 'usd' },
    },
  },
  {
    id: 'agt-002',
    label: 'Calculator tool call',
    operation: 'POST /v1/agents/execute',
    direction: 'request',
    payload: {
      agent_id: 'agt_finance_02',
      tool: 'calculator',
      input: { expression: '(4821*17)/3' },
      trace_id: 'trace_2b8d4e',
      max_tokens: 512,
    },
  },
  {
    id: 'agt-003',
    label: 'Code interpreter session call',
    operation: 'POST /v1/agents/execute',
    direction: 'request',
    payload: {
      agent_id: 'agt_code_03',
      tool: 'code_interpreter',
      input: { language: 'python', code: 'print(2**10)' },
      session_id: 'sess_8812',
      trace_id: 'trace_9c1f7a',
      max_tokens: 2048,
      settlement: { amount_cents: 75, currency: 'usd' },
    },
  },
  {
    id: 'agt-004',
    label: 'Search at the new token ceiling',
    operation: 'POST /v1/agents/execute',
    direction: 'request',
    payload: {
      agent_id: 'agt_research_01',
      tool: 'search',
      input: { query: 'post-quantum TLS adoption' },
      trace_id: 'trace_4e5d6c',
      max_tokens: 4096,
      settlement: { amount_cents: 250, currency: 'usd' },
    },
  },
  {
    id: 'agt-005',
    label: 'Missing trace_id',
    operation: 'POST /v1/agents/execute',
    direction: 'request',
    payload: {
      agent_id: 'agt_ops_04',
      tool: 'calculator',
      input: { expression: '365*24' },
      max_tokens: 256,
      settlement: { amount_cents: 40, currency: 'usd' },
    },
  },
  {
    id: 'agt-006',
    label: 'http_request tool removed in v2',
    operation: 'POST /v1/agents/execute',
    direction: 'request',
    payload: {
      agent_id: 'agt_ops_04',
      tool: 'http_request',
      input: { url: 'https://status.example.com/health' },
      trace_id: 'trace_6a7b8c',
      max_tokens: 256,
    },
  },
  {
    id: 'agt-007',
    label: 'Token budget above the new ceiling',
    operation: 'POST /v1/agents/execute',
    direction: 'request',
    payload: {
      agent_id: 'agt_research_01',
      tool: 'search',
      input: { query: 'all prior filings' },
      trace_id: 'trace_1d2e3f',
      max_tokens: 6000,
      settlement: { amount_cents: 500, currency: 'usd' },
    },
  },
  {
    id: 'agt-008',
    label: 'EUR settlement dropped in v2',
    operation: 'POST /v1/agents/execute',
    direction: 'request',
    payload: {
      agent_id: 'agt_finance_02',
      tool: 'calculator',
      input: { expression: '1000/3' },
      trace_id: 'trace_8e9f0a',
      max_tokens: 128,
      settlement: { amount_cents: 60, currency: 'eur' },
    },
  },
  {
    id: 'agt-ack-001',
    label: 'Search result envelope',
    operation: 'POST /v1/agents/execute',
    direction: 'response',
    statusCode: 200,
    payload: {
      result: { answer: 'Three amendments are pending.' },
      usage: { input_tokens: 42, output_tokens: 118 },
      settlement_id: 'stl_1001',
    },
  },
  {
    id: 'agt-ack-002',
    label: 'Calculator result envelope',
    operation: 'POST /v1/agents/execute',
    direction: 'response',
    statusCode: 200,
    payload: {
      result: { value: 8192 },
      usage: { input_tokens: 12, output_tokens: 8 },
    },
  },
  {
    id: 'agt-ack-003',
    label: 'Result envelope with trace id',
    operation: 'POST /v1/agents/execute',
    direction: 'response',
    statusCode: 200,
    payload: {
      result: { ok: true },
      usage: { input_tokens: 5, output_tokens: 2 },
      settlement_id: 'stl_1003',
      trace_id: 'trace_7f3a9c',
    },
  },
  {
    id: 'agt-del-001',
    label: 'Session close endpoint',
    operation: 'DELETE /v1/agents/sessions/{id}',
    direction: 'response',
    statusCode: 200,
    payload: { closed: true },
  },
];

/* ------------------------------------------------------------------ */
/* Registry                                                            */
/* ------------------------------------------------------------------ */

export const DEMO_PRESETS: DemoPreset[] = [
  {
    id: 'payment-webhook',
    title: 'Payment Webhook v1 → v2',
    tagline:
      'Stripe-style payment webhooks tighten customer ids, amount units, status enums and idempotency.',
    category: 'Payments',
    oldSpecYaml: PAYMENT_WEBHOOK_OLD,
    newSpecYaml: PAYMENT_WEBHOOK_NEW,
    fixtures: paymentWebhookFixtures,
  },
  {
    id: 'order-fulfillment',
    title: 'Order Fulfillment v2 → v3',
    tagline:
      'Checkout orders gain warehouse routing, stricter SKUs and a narrower currency set.',
    category: 'E-commerce',
    oldSpecYaml: ORDER_FULFILLMENT_OLD,
    newSpecYaml: ORDER_FULFILLMENT_NEW,
    fixtures: orderFulfillmentFixtures,
  },
  {
    id: 'agent-tool-protocol',
    title: 'Agent Tool Protocol v1 → v2',
    tagline:
      'AI agent tool calls require trace ids, drop http_request, cap tokens and retire session deletion.',
    category: 'AI Infrastructure',
    oldSpecYaml: AGENT_TOOL_OLD,
    newSpecYaml: AGENT_TOOL_NEW,
    fixtures: agentToolFixtures,
  },
];

export function getPresetById(id: string): DemoPreset | undefined {
  return DEMO_PRESETS.find((preset) => preset.id === id);
}
