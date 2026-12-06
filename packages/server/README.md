# @debriefer/server

Express REST API exposing the debriefer research engine over HTTP.

## Run

```bash
# From the repo root
npm run build
node packages/server/dist/index.js
```

The server listens on port 8090 by default.

## Environment Variables

| Variable             | Default                    | Description                                                                                                 |
| -------------------- | -------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `PORT`               | `8090`                     | Port the server listens on                                                                                  |
| `ANTHROPIC_API_KEY`  | —                          | Explicit Anthropic opt-in (including legacy key-only configuration)                                         |
| `DEBRIEFER_API_KEYS` | —                          | Comma-separated Bearer tokens. If set, all requests must supply a valid token. Auth is disabled when unset. |
| `DEFAULT_BUDGET`     | `1.0`                      | Default per-request cost limit in USD                                                                       |
| `DEFAULT_MODEL`      | `claude-sonnet-4-20250514` | Synthesis model override; routed defaults are provider-specific                                             |
| `CORS_ORIGIN`        | `*`                        | Allowed CORS origin                                                                                         |

## AI routing and current spending gate

The AI library exports `createAIClient`, `OpenAICompatibleClient`, and
`ClientSynthesizer`; `createAIDefaults` uses the same policy or an injected client.
No new SDK dependency is needed. Keys are read only from runtime environment.

| Variable                     | Meaning                                                                                                                     |
| ---------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `DEBRIEFER_AI_PROVIDER`      | Explicit `lan`, `openrouter`, `anthropic`, or `off`; wins over inference                                                    |
| `DEBRIEFER_AI_BASE_URL`      | LAN OpenAI-compatible base URL, e.g. `http://middledude:4000/v1`                                                            |
| `DEBRIEFER_AI_API_KEY`       | LAN bearer key (never put a value in source or documentation)                                                               |
| `DEBRIEFER_AI_MODEL`         | LAN model; default `lan-smart-router`                                                                                       |
| `DEBRIEFER_AI_FALLBACK`      | Explicit `openrouter` or `off` (default off); LAN transient errors only                                                     |
| `OPENROUTER_API_KEY`         | Direct OpenRouter bearer key                                                                                                |
| `OPENROUTER_MODEL`           | Default `openrouter/auto`; no pinned vendor-specific model                                                                  |
| `OPENROUTER_EXCLUDED_MODELS` | Comma-separated auto-router wildcard exclusions; defaults `anthropic/*,*/claude-*`; explicit empty value removes exclusions |

Without an explicit provider: a configured LAN endpoint/key takes precedence,
then OpenRouter key, then deliberate legacy `ANTHROPIC_API_KEY`, otherwise off.
Partial LAN configuration fails rather than switching vendors. Library failover
makes at most one attempt to configured OpenRouter after network/timeout,
408/429/5xx errors; never Anthropic, auth/client errors, refusal/truncation, or
caller cancellation. Telemetry records provider/model and failover facts.

**HTTP server routed synthesis is currently fail closed (HTTP 400).** Both LAN
and OpenRouter need a credible tokenizer/output/billing ceiling and synchronous
shared reservations covering sources, callbacks, synthesis, and possible failed
attempts before finite-budget inference can be enabled. OpenRouter documents
`provider.max_price`, but that alone does not establish a whole-dive spend bound.
The server makes no routed paid calls and never skips an invalid LAN primary to
paid OpenRouter. `synthesis: false` still works. Existing explicit Anthropic
synthesis stays compatible; its historical estimates and callbacks are not a
new guarded-budget guarantee. Library routing is usable for callers providing
their own spending policy, not evidence of operational server routing.

Unknown library cost is **unaccounted**, not free: `AICompletionResponse.costUsd`
is absent unless pricing is supplied and complete observed token usage is valid.
Missing or incomplete token usage is rejected, not reported as measured zero.
Generic synthesis retains the numeric
contract's zero placeholder and emits `ai.cost_unknown`; do not use that zero
to assert an enforced spending cap. Reported response models and tokens are retained;
requested aliases are not substituted for missing transport model observations.
Redirects are refused without failover; eligible body I/O failures can fail over,
but malformed JSON cannot. Observational telemetry cannot change inference outcomes.

OpenRouter's `openrouter/auto` dynamically selects a model and **may select an
Anthropic model unless request/account/router policy excludes it**. The client
sends default exclusions using the documented `auto-router` plugin for this slug;
other explicit model slugs require their own policy. Neither LAN underlying-model
policy nor live enforcement was verified. See
[OpenRouter auto-router documentation](https://openrouter.ai/docs/guides/routing/routers/auto-router).

## Optional safe capability reporting

Plain `GET /api/health` is unchanged. `GET /api/health?capabilities=1` adds an
`ai` object with configured `provider`, `synthesisAvailable`,
`finiteBudgetRoutedSynthesisAvailable` (currently always false), fixed
`configurationErrors` and `missingBounds` reason codes. Existing authentication
protects this query too. No keys, URLs, model overrides or upstream error bodies
are returned. Legacy Anthropic `synthesisAvailable:true` describes its historical
opt-in behavior, **not** a verified spending guarantee.

Synthesis HTTP 400s now include additive `code: "synthesis_unavailable"` and
`reasons` containing fixed codes such as `lan_base_url_invalid`,
`lan_charge_capability_contract_missing`,
`openrouter_account_endpoint_pool_unverified`,
`openrouter_ancillary_price_ceiling_unverified`, and
`shared_dive_reservation_missing`. Validation occurs before source creation.
Noop (`synthesis:false`) remains usable with unavailable or malformed optional
routed configuration. Invalid provider/fallback environment enums still fail
startup validation with fixed messages.

This is operational hygiene; it does not enable paid routed inference.

## Endpoints

### GET /api/health

Returns server status, version, and uptime.

```json
{ "status": "ok", "version": "0.1.0", "uptime": 42 }
```

### GET /api/sources

Returns metadata for all available research sources. Supports optional category filtering.

**Query parameters**

| Parameter  | Description                                                     |
| ---------- | --------------------------------------------------------------- |
| `category` | Filter by category (repeatable). Omit to return all categories. |

### POST /api/debrief

Runs research on a single subject and returns findings, optionally synthesized by the configured provider (subject to the spending gate above).

**Request body**

| Field        | Type       | Required | Default          | Description                                        |
| ------------ | ---------- | -------- | ---------------- | -------------------------------------------------- |
| `name`       | `string`   | Yes      | —                | Subject name to research                           |
| `categories` | `string[]` | No       | all categories   | Limit sources to these categories                  |
| `budget`     | `number`   | No       | `DEFAULT_BUDGET` | Per-request cost ceiling in USD (must be positive) |
| `synthesis`  | `boolean`  | No       | `true`           | Whether to synthesize findings                     |
| `model`      | `string`   | No       | `DEFAULT_MODEL`  | Model override for synthesis                       |
| `prompt`     | `string`   | No       | built-in default | System prompt override for synthesis               |

Optional `context` accepts only `companyDomain` (a hostname, not a URL) and
`searchHints` (at most eight trimmed, nonempty strings of 120 characters).
Unknown context fields are rejected. These public identity hints reach research
and synthesis; do not put private notes in them.

Web-search findings retain ordered sanitized `metadata.pages` objects with
`url`, `title` and `text`, plus legacy `metadata.urls`. Text-only custom fetchers
cannot report the actual fetched URL; their results retain aggregate text and
legacy URLs but omit exact `metadata.pages` provenance. Synthesis renders valid
pages separately with finding IDs and safe citation URLs. Missing or malformed
pages fall back to aggregate evidence explicitly marked as lacking page-level
provenance. The narrative result remains a summary string; prompt instructions
do not independently verify identity, facts or citation correctness.

## Example curl Commands

**Health check**

```bash
curl http://localhost:8090/api/health
```

**List sources**

```bash
curl http://localhost:8090/api/sources
```

**List sources filtered by category**

```bash
curl "http://localhost:8090/api/sources?category=news"
```

**Debrief with synthesis (requires ANTHROPIC_API_KEY)**

```bash
curl -X POST http://localhost:8090/api/debrief \
  -H "Content-Type: application/json" \
  -d '{"name": "Andrei Tarkovsky"}'
```

**Debrief without synthesis**

```bash
curl -X POST http://localhost:8090/api/debrief \
  -H "Content-Type: application/json" \
  -d '{"name": "Andrei Tarkovsky", "synthesis": false}'
```

**Debrief with authentication**

```bash
curl -X POST http://localhost:8090/api/debrief \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer your-token-here" \
  -d '{"name": "Andrei Tarkovsky", "budget": 0.5}'
```

## Docker

See `docker/` directory for Docker and docker-compose setup.

## Documentation

See the [monorepo README](https://github.com/chenders/debriefer) for full documentation.

## License

MIT
