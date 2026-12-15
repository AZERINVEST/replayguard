# ReplayGuard

**Don't guess what breaks. Prove it.**  
Proof-based API & Webhook Compatibility Engine built for the **Fireworks Ultra-fast Buildathon** (*Indie Track · Nexus Auto — Open weights only*).

---

## Why ReplayGuard?

Schema linters tell you an API change *might* be risky. **ReplayGuard proves which real client payloads actually break.**

1. **Deterministic OpenAPI 3.x Diff (`src/core/openapi-diff.ts`):** Cycle-safe `$ref` resolution across YAML/JSON specs detecting removed operations, removed fields, type mutations (`string → integer`), enum narrowing, newly required fields, nullable removals, and tightened constraints.
2. **Historical Payload Replay Engine (`src/core/replay-engine.ts`):** Replays real saved JSON requests, responses, and webhooks against both Old and New schemas with Ajv v8 + `ajv-formats`, surfacing exact failing JSONPaths and a canonical deterministic **SHA-256** verification digest.
3. **Strict AI Separation + Fireworks Nexus Auto (`src/core/fireworks-client.ts`):** The deterministic engine decides `PASS / FAIL` (zero LLM hallucination). Fireworks open-weight inference explains real-world client impact and generates a backwards-compatible TypeScript `adaptRequest` migration shim.
4. **Runnable CI Regression Suite (`src/core/vitest-generator.ts`):** Exports a standalone, self-contained `vitest` regression test file ready for CI/CD.
5. **CLI + Live Web Workbench (`src/cli.ts`, `src/server.ts`, `public/index.html`):** Run locally in CI (`replayguard check`) or interactively in the browser with 3 instant 1-click `#DEMO` presets and a dedicated `/proof` tab.

---

## Built with Fireworks Nexus (Open Weights Only)

Every core module of ReplayGuard (`openapi-diff.ts`, `replay-engine.ts`, `vitest-generator.ts`, `fireworks-client.ts`, `presets.ts`, `cli.ts`, `server.ts`, and all 18 Vitest tests) was authored using **Claude Code routed 100% through Fireworks Nexus (`nexus auto --providers fireworks`)** with zero Anthropic subscription.

Verified build-time Nexus telemetry is bundled in [`proof/nexus-build-usage.json`](proof/nexus-build-usage.json) and rendered live in the app's **Proof & Nexus** (`/proof`) tab.

---

## Quick Start

```bash
npm install
npm test          # 18/18 Vitest unit + API tests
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

## Architecture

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
