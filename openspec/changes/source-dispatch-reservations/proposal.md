# Source dispatch reservations

## Problem

Checking per-subject cost only after a phase dispatches every source permits
unaffordable work. Failure/null results report no cost, so success-only accounting
can also reopen budget in later phases.

## Contract

For configured per-subject limits, admit sources against committed source-declared
estimates before lookup. Retain reservations across null/failure/underreported
results; account for each source's higher reported cost independently. Concurrent
phases admit an affordable ordered subset. Sequential phases reserve only attempted
sources and stop on first success. Skip invalid paid estimates and unaffordable
sources without firing attempt hooks. Preserve no-limit dispatch behavior.

Reported total cost remains distinct from reservations. Telemetry records skipped
sources and committed phase amounts. No public source interface or dependency is
added.

## Limits

Declared estimates are not verified billing ceilings. Actual source charges may
exceed estimates; injected AI callbacks and synthesis are not covered. This change
does not authorize gateway activation or claim a whole-dive/batch spending bound.
Free sources may still invoke separately paid callbacks.

## Verification

Mocked tests cover concurrent/sequential admission, failure/null/underreport
retention across phases, higher reported spend alongside failed reserves, invalid
estimates, free sources, no-limit behavior and attempt-hook suppression. Build,
full tests/lint/type-check, formatting and enabled security hooks must pass on
this isolated branch. Independent complete-diff review and hosted CI remain gates
before merge.
