# ReplayGuard

**Don't guess what breaks. Prove it.**  
Proof-based API & Webhook Compatibility Engine built for the **Fireworks Ultra-fast Buildathon** (*Indie Track · Nexus Auto — Open weights only*).

---

## Why ReplayGuard?

Schema linters tell you an API change *might* be risky. **ReplayGuard proves which captured client fixtures actually break.**

1. **Deterministic OpenAPI 3.x Diff (`src/core/openapi-diff.ts`):** Cycle-safe `$ref` resolution (including `components/schemas`, `requestBodies`, `responses`, `allOf`, OpenAPI 3.0 `nullable: true` & boolean `exclusiveMinimum/Maximum`, and `{param}` path matching) across YAML/JSON specs.
2. **Captured Payload Replay Engine (`src/core/replay-engine.ts`):** Replays captured JSON requests, responses, and webhooks against both Old and New schemas with Ajv v8 + `ajv-formats`, surfacing exact failing JSONPaths and a canonical deterministic **SHA-256** verification digest.
3. **Zero-LLM-Dependency for Compatibility Verdicts + Fireworks Nexus Auto (`src/core/fireworks-client.ts`):** Ajv determines `PASS / FAIL`; Fireworks Nexus Auto (`model: "auto"`, open weights only) explains client impact and suggests migration adapters.
4. **Deterministic Migration Safety Gate (`src/core/migration-verifier.ts`):** Zero-eval safety verifier that classifies failing fixtures as `SAFE_MIGRATED`, `BLOCKED_UNSAFE` (never silently corrupting monetary amounts, currencies, statuses, or tools), or `MANUAL_REVIEW`.
5. **Runnable CI Regression Gate (`src/core/vitest-generator.ts`):** Exports a standalone `vitest` suite where baseline-valid fixtures assert `valid === true` (so breaking changes fail CI loudly!).

---

## Built with Fireworks Nexus (Open Weights Only)

Every core module of ReplayGuard (`openapi-diff.ts`, `replay-engine.ts`, `vitest-generator.ts`, `fireworks-client.ts`, `migration-verifier.ts`, `presets.ts`, `cli.ts`, `server.ts`, and all 20 Vitest tests) was authored using **Claude Code routed 100% through Fireworks Nexus (`nexus auto --providers fireworks`)** with zero Anthropic subscription.

Verified build-time Nexus telemetry is bundled in [`proof/nexus-build-usage.json`](proof/nexus-build-usage.json) and rendered live in the app's **Proof & Nexus** (`/proof`) tab.

---

## Quick Start

```bash
npm install
npm test          # 20/20 Vitest unit + API + safety gate tests
npm run build
npm start         # http://localhost:3080
```

### CLI Usage (CI/CD Gate)

```bash
# Run built-in Payment Webhook v1 -> v2 demo (exits 1 when breaking payloads confirmed)
npm run cli -- demo payment-webhook

# Check your own OpenAPI specs & historical JSON fixtures + export Vitest suite
npm run cli -- check \
  --old ./old-openapi.yaml \
  --new ./new-openapi.yaml \
  --fixtures ./fixtures.json \
  --out-test ./replayguard.regression.test.ts
```

### Optional Live Fireworks Inference

Copy `.env.example` to `.env` and set `FIREWORKS_API_KEY` to enable live Fireworks open-weight impact reasoning & telemetry. Without a key, ReplayGuard runs 100% deterministically and honestly discloses `mode: "deterministic-fallback"` in `/proof`.

---

## Limitations & Honest Disclosure

- **Schema vs. business semantics:** Ajv replay proves JSON Schema / OpenAPI contract compatibility; it does not execute backend business logic or database constraints.
- **Fixture coverage:** Proof quality scales with how well your captured fixtures represent production traffic (built-in `#DEMO` presets use realistic synthetic fixtures).
- **Observed throughput metric:** Displayed `tok/s` is end-to-end observed output throughput (`completion_tokens / total_http_latency_s`), including network round-trip.
- **In-memory rate limiting:** Single-instance per-IP rate limiting (60/15m on `/api/analyze`, 20/15m on live Fireworks) and SHA-256 LRU caching are designed for demo protection rather than distributed multi-region enforcement.

## Live Demo & Walkthrough Video

- **2-Minute Demo Video (YouTube):** https://youtu.be/_x7RQGAtkqk
- **Web Workbench:** https://replayguard-fireworks.onrender.com
- **Proof & Fireworks Nexus Telemetry:** https://replayguard-fireworks.onrender.com/proof

```
Old OpenAPI 3.x + New OpenAPI 3.x + Real JSON Payloads
                │
                ▼
  ┌──────────────────────────┐
  │  Deterministic Core      │  ← OpenAPI $ref Diff + Ajv v8 Replay + SHA-256 Digest
  └─────────────┬────────────┘
                │ Verified PASS/FAIL + exact JSONPaths
                ▼
  ┌──────────────────────────┐
  │  Fireworks Nexus Auto    │  ← Open-weight impact summary + TS migration shim
  └─────────────┬────────────┘
                ▼
   Web Workbench (/#DEMO, /proof)  ·  Standalone Vitest Suite  ·  CI CLI
```
