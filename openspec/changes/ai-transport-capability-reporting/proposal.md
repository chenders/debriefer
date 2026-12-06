# AI transport and capability reporting (offline PR scope)

## Status and authority

This standalone proposal describes the implementation prepared for PR #37.
The owner's continued offline PR preparation authority covers code isolation,
tests, commits, publication and independent review. It does not authorize a
merge, deployment, gateway activation, credentials or live paid inference.
Historical umbrella investigations remain preserved in the original checkout;
they are not runtime proof or prerequisites silently imported by this PR.

## Goal and implemented boundaries

Offer provider-neutral library transport without claiming guarded paid HTTP
synthesis works.

- Explicit policy wins; inferred precedence is LAN configuration (including
  partial configuration), OpenRouter, deliberate legacy Anthropic, then off.
  Partial policy errors do not authorize switching providers.
- Optional LAN-to-OpenRouter failover is explicit and limited to one transient
  retry. Cancellation, refusal, truncation, authentication and other client
  errors do not fail over. Anthropic is never an automatic fallback.
- Preserve served model and token facts. Unknown cost is omitted, not free.
  OpenRouter auto exclusions are configurable defense-in-depth, not universal
  proof of vendor exclusion.
- Custom AI callback clients bypass ambient policy parsing. Provider factories
  are available to library callers; library clients do not enforce a shared
  research spending ceiling.
- Plain health remains unchanged. Opt-in capability health uses existing
  authentication and returns fixed safe codes, not keys, URLs or raw errors.
- Unavailable synthesis returns HTTP 400 with `code: "synthesis_unavailable"`
  before constructing or dispatching sources. Noop remains usable; deliberate
  Anthropic remains compatibility, not verified-budget enforcement.
- LAN/OpenRouter HTTP synthesis stays fail-closed, including otherwise valid
  configuration. Source estimates cannot establish a shared AI spending bound.
  The budget module is a refusal gate, not an activated spending adapter.

## Scope and exclusions

Included: AI provider/client/synthesizer modules and callback factory; server
configuration, safe capabilities, refusal gate, health/debrief integration,
optional source callback injection; Docker environment forwarding, tests and
architecture documentation. Optional source callbacks are library wiring, not
activation of routed HTTP synthesis or background inference.

Excluded: company identity/context/query changes, page-level provenance and
company synthesis prompts, pre-existing OAuth token handling, offline
`routing-capabilities.ts` investigation artifacts, and gateway activation.
Company work overlaps some files; separate descriptions are not proof of
non-overlapping hunks. No JobSearch checkout is edited by this PR.

## Acceptance and evidence

Tests must cover provider precedence, explicit fallback boundaries, actual
model/token facts, safe health output, pre-source synthesis refusal, Noop and
legacy compatibility, and custom-client/environment isolation. Unit tests mock
HTTP and must not use ambient credentials for inference.

Full build, tests, lint, type-check, root formatting and PII/secrets hooks are
required. Counts and exact-head results belong in the PR evidence, not stale
proposal claims. Fresh independent complete-diff review and hosted CI remain
required gates. This proposal does not constitute a passing review or merge
authorization.
