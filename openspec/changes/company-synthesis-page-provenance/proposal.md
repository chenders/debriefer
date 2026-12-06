# Company synthesis and page provenance (offline PR scope)

## Status and authority

Continued offline PR preparation covers isolating the preserved implementation,
local changes, tests, commits and independent review. No merge, deployment,
gateway activation or live inference is authorized. This branch stacks on the
AI transport branch; that branch remains unreviewed. Publication of this company
scope awaits the shared-contract checkpoint, which is pending an identified
JobSearch owner or owner-directed substitute. A read-only checker is evidence,
not approval authority.

## Implemented contract

- HTTP accepts optional strict public `context.companyDomain` and
  `context.searchHints`; unknown context fields are rejected. Domain values are
  hostnames; hints are trimmed, limited to eight entries of 120 characters each.
- Web and site search append public hints. Library callers also receive count,
  length and control-character normalization; structured exact-name source
  behavior is not changed. A shared helper avoids divergent hint handling.
- Web search retains ordered sanitized `metadata.pages[{url,title,text}]` and
  legacy `metadata.urls`. Aggregate finding text remains compatible.
- Synthesis includes stable per-prompt finding IDs, source/reliability facts,
  safe supplied citation URLs, whitelisted public identity context, and each
  valid page's own passage. Without valid pages it marks aggregate evidence as
  lacking page-level provenance. Unsafe schemes and credential-bearing URLs
  are omitted from prompt citations.
- The parser still returns a summary string. Instructions distinguish claims,
  inferences and unknowns, and request identity match/mismatch/mixed; they do not
  verify model truth or guarantee citation correctness.
- The AI branch's HTTP 400 `synthesis_unavailable` pre-source gate remains
  unchanged. No routed HTTP synthesis or new callback inference is activated.

## Scope and exclusions

Included: public HTTP context schema and route forwarding, shared source-query
hint handling, web-search page metadata, pure synthesis helper, actual legacy
synthesis route wiring, tests and documentation.

Excluded: OAuth, gateway activation, new AI routing machinery, person validator
activation, typed company extraction, source manifests and JobSearch changes.
Pre-existing preserved source/schema hunks were explicitly selected; mixed
inactive routing and callback machinery were not copied. Stacking shares base
files with AI transport and is not a claim of disjoint changes.

## Gates

Full build, tests, lint/type-check, root formatting, security hooks and fresh
independent exact-head review are required. Hosted CI remains required before
merge; no merge is authorized here. Counts and commit evidence belong in the
PR report rather than fixed claims in this proposal. Shared-contract confirmation
remains pending and must not be reported as completed.
