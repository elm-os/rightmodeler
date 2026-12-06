# Operating the evidence contract

Use this guide when reading a verdict or deciding whether a model substitution has enough evidence.
The values and identifiers below come from the TypeScript kernel and the active Phase A pipeline
policy. Do not replace a lower bound with a point estimate or silently reinterpret a count's unit.

## Evidence ladder

Choose the strongest applicable signal in this order:

1. Deterministic verification: tests, schemas, typed tool checks, or another executable oracle.
2. Reference comparison against the accepted output for the same case.
3. Trajectory evaluation across calls, tools, state, and the terminal result.
4. Calibrated LLM judge for behavior that the earlier rungs cannot decide.
5. Abstain when the evidence is insufficient.

Only promote a check to deterministic evidence after a mutation test shows that corrupting the
output makes the check fail. The kernel keeps evaluator kinds as separate estimands, requires the
predeclared case/stratum/evaluator matrix to be complete, and binds the decision to the weakest
worst-case bound. Evidence from one evaluator kind cannot fill missing trials or diversity for
another.

Prefer a configured external evaluator when it is reachable. Otherwise the pipeline warns and
uses the built-in judge. That is provider precedence within an evaluation rung, not permission to
skip stronger deterministic or trajectory evidence.

## Minimums and units

- `MIN_REVIEW_TRIALS = 10`: included, assessed executions **per evaluator kind**.
- `MIN_DISTINCT_STEPS = 2`: distinct `stepId` values **per evaluator kind**. A family bound to
  its call sites by trace key (the literal AI SDK telemetry `functionId`, or the `functionId` in
  its traces at a call site that takes it from the caller) needs
  `min(2, bound call sites)` instead, because its evidence covers every call site that produced
  it. The review-trial and trajectory minimums never relax.
- `MIN_DISTINCT_TRAJECTORIES = 5`: distinct `trajectoryId` values **per evaluator kind**.
- `EXCLUDED_FRACTION_MAX = 0.05`: maximum excluded fraction per evaluator kind; exactly 5% passes,
  while anything greater abstains.
- `DEFAULT_PASS_FRACTION = 0.75`: raw pass-rate shortlist filter for every evaluator kind. This is
  not the release gate.
- Statistical intervals use a fixed 95% confidence. Repeated cases from a trajectory use a
  trajectory-cluster bootstrap; otherwise the kernel uses Wilson intervals.

The kernel's release gate policy accepts a quality floor in `(0.8, 1.0]` and an availability floor
in `(0, 1.0]`. The CLI narrows both: a `--policy` file accepts a quality floor only in `(0.8, 1)`,
greater than `0.8` and less than `1`, with a default of `0.85`, and the availability floor is fixed
at `0.70`, with no policy setting. The quality floor applies to the worst-case quality lower bound
and the availability floor to the availability lower bound. These are fractions, not percentages.
The CLI stamps the active Phase A gate policy version as `phase-a-v3-<digest>`, where `<digest>` is
the first 12 hexadecimal characters of a SHA-256 digest over the base version and the effective
policy (quality floor, shortlist size, and model allow and deny lists). A changed policy gets a new
version, so shortlist and replay run again instead of pooling evidence gathered under the old one.

## Abstention reasons

The exported `ABSTAIN_REASONS` values are:

- `insufficient_availability`: the availability lower bound is below the configured floor.
- `excluded_fraction_exceeded`: the largest per-kind excluded fraction is greater than `0.05`.
- `insufficient_review_trials`: a kind has fewer than 10 included assessed executions.
- `insufficient_distinct_steps`: a kind covers fewer than 2 distinct step IDs, or, for a family
  bound by trace key, fewer than `min(2, bound call sites)`.
- `bound_call_sites_not_replayable`: every call site bound to the family, by its trace key or by
  its own traces, needs tools or structured output, which Mode A replay cannot run, so replay is
  skipped before any spend.
- `ambiguous_call_site_binding`: none of the family's traced cases can be tied to a call site of
  this family alone, because several scanned call sites use the traced model, or the call site that
  produced them also produced another family's traces. Replay is skipped before any spend. For AI
  SDK calls, set a string-literal telemetry `functionId` equal to the family name on the call that
  produced the traces. The family name comes from the traces (`rightmodeler.family`,
  `gen_ai.prompt.name`, `gen_ai.agent.name`, or the AI SDK `functionId`), so the two must match.
  Call sites of other SDKs carry no trace key; give the call site its own model id, or split the
  families so each call site serves one. An AI SDK call site that takes its `functionId` from the
  caller (a helper that passes it on) gives each traced family a step of its own there. Such a
  family still lands here when it shares that call site with a family that has two or more call
  sites of its own, or with traced cases that have no family: give every call through the helper a
  `functionId`, and every reference case a `name`. Under `--modeb-config` no family gets such a
  step, because the step map names scanned call sites only; a family spread over two such call
  sites then lands here. Such a family needs confirmation: without `--modeb-config` it stays
  `recommend (unconfirmed)`, and its blocker asks for a literal `functionId` on each call, which is
  the remedy. A `functionId` that starts with a literal (`"task-" + name`) is read as that literal;
  pass the whole `functionId` as one value.
- `unmatched_call_site_binding`: no scanned call site matches the family's traces (no call site
  pins the traced model and none carries its trace key), or its cases come from a published corpus
  whose traces were not ingested in this run. Replay is skipped before any spend. Point `--repo` at
  the code that produced the traces and `--traces` at the traces the corpus was built from, or give
  the call site a trace key as above.
- `insufficient_distinct_trajectories`: a kind covers fewer than 5 distinct trajectory IDs.
- `holdout_below_floor_minimum`: the family's holdout split has fewer cases than the smallest
  all-pass holdout that can clear the quality floor, so replay is skipped before any spend. Supply
  more traces for that family and rerun.
- `missing_deterministic_evidence`: a family marked as requiring deterministic evidence has none;
  the recorded observed/required pair is `0/1`.
- `required_abstention`: fewer required-abstention executions abstained than were required.
- `incomplete_evidence_coverage`: covered executions do not equal all executions.
- `incomplete_evaluator_coverage`: the observed assignment matrix differs from the predeclared
  case/stratum/evaluator matrix, including duplicates or unexpected cells.
- `cascade_isolated`: confirmation isolated a nonempty culprit set. Operationally this produces
  `reject`, even though the reason is part of the exported reason enum.
- `cascade_inconclusive`: confirmation could not resolve the cascade and produces `abstain`.
- `selection_candidate_verdict_missing`: a candidate in the swap set reached selection with no
  shortlist verdict recorded for it.
- `selection_missing_shortlist_verdicts`: the family reached selection with no shortlist-split
  verdicts at all, so no winner can be chosen.
- `replay_operational_block`: replay could not run for the family for an operational reason,
  such as an exhausted budget lease or a blocked provider; the block is recorded, not scored.
- `provider_catalog_drift`: the provider catalog no longer carries a model the evidence
  depends on, so the family cannot be priced or replayed as recorded. A model written in the code
  that the catalog does not list, such as the key in `modelFor("router")`, ends here only when the
  cases at that call site ran more than one model, or one the catalog does not list either. When
  they all ran one listed model, that model is the current model, the run warns
  `scanned_model_not_in_catalog`, and `apply` refuses the call with `model_outside_call`.
- `confirmation_model_metadata_missing`: confirmation needed model metadata that the recorded
  evidence does not carry.
- `confirmation_recorded_content_missing`: confirmation needed recorded case content that is
  absent from the store.

Cascade decisions take precedence. Otherwise the kernel chooses the first applicable reason in
this order: review trials, distinct steps, distinct trajectories, deterministic evidence,
required abstentions, evidence coverage, evaluator coverage, availability, excluded fraction.
Report the selected reason plus its observed and required values; do not substitute a friendlier
reason later in the list.

The exported `EVIDENCE_EXCLUSION_REASONS` values name malformed or absent execution evidence:

- `attribution_ambiguous`: the execution's attempt attribution is ambiguous, so its outcome
  cannot be assigned to one logical call.
- `attribution_lost`: no attempt could be attributed to the execution, so there is no request
  evidence behind its outcome.
- `attribution_substituted`: the response came from another model, from a gateway cache, or
  from a request the gateway changed, so it is not evidence about the requested candidate.
- `assessment_evidence_missing`: an attributable non-judge execution has no assessment and no
  more specific named absence.
- `judge_evidence_incomplete`: judge evidence is absent or its assessment lacks the required
  position-swap consistency metadata.

These executions stay in the worst-case denominator but are excluded from the conditional-quality
numerator and denominator. They count toward the excluded-fraction ceiling; if too few complete
trials remain, the family abstains under the applicable evidence minimum.

An attempt with non-empty output but missing or zero output-token usage records
`usage.status = "usage_unreported"`. Its token usage and catalog-price cost are estimates, so
`costIsEstimate` is true. The execution remains attributable and included; this state is not an
evidence exclusion.

## Release gate IDs

- `zero-unsafe-substitutions`: the total unsafe-substitution count must be zero.
- `quality`: at least one verdict must exist, and every evaluator kind's worst-case-imputed lower
  bound must meet the configured quality floor.
- `evidence-coverage`: at least one execution must exist, and every execution must have evidence.
- `required-abstention`: satisfied required abstentions must equal required abstentions. `0/0`
  passes.
- `availability`: at least one verdict must exist, and every verdict's availability lower bound
  must meet the configured floor.

The CLI gives three of these gates constant inputs: it flags no execution as an unsafe
substitution or as a required abstention, and it marks every execution covered. In a CLI run,
`zero-unsafe-substitutions` and `required-abstention` therefore pass, and `evidence-coverage`
passes whenever at least one execution exists. Do not present them as findings: the CLI does not
detect unsafe substitutions, and a `reject` comes only from confirmation isolating a culprit
(`cascade_isolated`). The CLI also marks no family as requiring deterministic evidence, so the
abstention reasons `missing_deterministic_evidence`, `required_abstention` and
`incomplete_evidence_coverage` never fire in a CLI run.

All release gates bind. A candidate clearing the `0.75` shortlist pass fraction is not a release
recommendation. Selection also requires the held-out winner's multiplicity-corrected 95% lower
bound to meet the quality floor.

## Candidate selection

By default, a step's shortlist holds the catalog models that cost less than its recorded model at
a blended per-token price (input weighted three to one over output), support the tools, structured output,
context, and output length it needs, and pass the release policy's allow and deny lists;
zero-priced models need `--include-free`. By default only models released on or after the UTC
day 90 days before the shortlist is planned qualify, both window ends are inclusive UTC days, and
a model with no release date is left out while a window applies. `--released-since` and
`--released-until` move the window. Inside the window, models are ranked cheapest first, a model
placed behind any model that costs no more and is no older, and `shortlistTop` keeps the first
ones. When the catalog's priced models carry fewer than two distinct release dates, the default
window is not applied (`release_window_skipped`) and models are ranked by price. `--include-newer`
adds a second list after that one: models priced above zero, at or above the recorded model's
blended price, released strictly after it and inside the same window, ranked the same way and cut
to `shortlistTop` on its own. A recorded model with no release date adds nothing to it
(`newer_release_date_unknown`). `--candidate` replaces the ranked shortlist with the named
models, each kept in a family where it qualifies on capability at every call site, at any price
and whatever its release date; it still needs a per-token price, and a zero-priced one needs
`--include-free`. Each step's `droppedByReleaseWindow` counts the models the window left out. A
family whose shortlist is empty abstains with `selection_missing_shortlist_verdicts`; when the window emptied a call
site, the run warns `shortlist_no_recent_candidates`, and when no call site has a candidate it
stops with exit 2 `no_recent_candidates`.

A candidate whose blended list price is above the recorded model's at any call site of the family
with a known recorded price is report only (`report_only_candidate`, before any spend). It goes
through shortlist, held-out selection and every release gate as any candidate does. When it
clears them, the family's `decisionDisplay` is `recommend (report only)`, its
`effectiveRecommendation` is false, its `reportOnly` field gives both prices, and the result's
`reportOnlyExists` is true. `apply` refuses it with `candidate_costs_more`, and refuses with
`candidate_price_unknown` when the candidate's price is unknown or no call site of the family
has a known recorded price. A candidate at the same list price is not report only. Only the
cheapest shortlist passer goes on to the held-out half, and its held-out lower bound is adjusted
for every candidate replayed in the family, so more candidates need more held-out cases.

## Judge selection and execution

Candidate and reference families must both be known. Exclude a judge catalog entry when its
family is missing, `unknown`, the candidate family, or the reference family; when its id has no
`/` and its family is the id itself, because a bare id names no vendor; when its declared
type is not `language`; when declared output modalities omit text; when it has no pricing; or
when its id is `<id>-fast` and `<id>` is also in the catalog, because a gateway answers that
faster service tier as the base model (the shortlist skips such an id as a candidate too, and
also a batch tier, `<id>-batch` or `<id>:batch`, whose `<id>` is listed). An id
ending in `-fast` with no base model listed is ranked like any other. Never borrow either
evaluated family. The built-in judge is checked before replay calls any model, also when it
stands in for an unreachable external evaluator: a candidate or recorded model whose bare id
names no vendor stops the run with exit 2 `judge_family_unknown`, and no eligible third-vendor
judge stops it with exit 2 `no_neutral_judge`. When the judge runs through a plan route
(`claude-login` or `codex-login`), candidates from the judge's vendor are left out with a
`judge_vendor_candidates_dropped` warning. When the catalog publishes no prices, price at least
one third-family model with `--pricing-file` or `--catalog-reference`.

Rank eligible judges by the sum of equal-weight percentile signals for release/creation recency,
context length, and prompt-plus-completion price. Missing signals score zero. When
`--catalog-reference` joins a model, its recency is the reference's release date, and the date
the gateway declares counts only when the reference gives none. Break equal sums by
higher raw recency, then context, then price, then lexicographically larger model ID. Malformed or
non-finite numeric catalog signals fail loudly. Preserve the full strongest-first ranking for
run-level fallback.

The judge runs two calls with reference and candidate positions swapped, at temperature zero
except on a plan route, whose CLI cannot set temperature. It must return exactly `verdict`,
`score`, and `justification` as strict JSON. Send a strict `response_format` JSON schema when the
selected catalog entry advertises structured output; otherwise append an explicit
strict-JSON-only instruction and omit `response_format`. A plan route always gets the schema:
`claude` through `--json-schema` with `--max-turns 3`, so it can correct a non-matching answer
twice, and `codex` through `--output-schema`. Before the unchanged exact schema validation,
extraction may remove one surrounding Markdown code fence and leading prose before the first
balanced JSON object. Invalid or incomplete JSON still fails.

Kernel scores, not the judge's numeric score, bind: `equivalent = 1`, `minor_drift = 0.6`, and
`divergent = 0`. Only two `equivalent` verdicts pass. A position disagreement becomes
`minor_drift`, fails, and records `orderConsistent: false`. After three consecutive terminal judge
failures, each recorded as `response_malformed` or `provider_error`, mark that model unusable with a
warning and a zero-cost `SpendEvent` note, switch to the next-ranked eligible model, and re-judge
only the affected pending cells. A retirement applies to that model on that judge route only,
and one caused by rate limits is not kept for a later run. A plan's usage limit is never a
judge failure: it stops the run with exit 2 `plan_usage_limit`, and the unjudged cells are
judged when the run resumes after the reset. A judge whose response names another model is
retired at that first response instead: no new call goes to it, its calls still waiting for
budget are cancelled, and once the calls already under way return, the affected cells are
re-judged with the next-ranked judge; the `judge_unusable` warning names the model that answered.
Try at most four judge models. The replay driver publishes the terminal execution only after
complete judge evidence is persisted or every judge is exhausted, so an interrupted pending cell
is retried rather than resumed as complete.

## Judge preference

For a candidate that costs more than the recorded model, the built-in judge is also asked for its
preference. Only cases where the candidate's answer succeeded and the gate judge did not find it
equivalent to the accepted output are asked: the candidate's shortlist cases, and the held-out
winner's held-out cases. The judge gets the recorded request (system prompt and messages) and
both answers as fenced untrusted data under the neutral labels `RESPONSE 1` and `RESPONSE 2`,
never which answer was accepted, any model id, price or latency. It is asked in both orders, at
temperature zero where the route allows it, and gives a short reason and then `1`, `2` or
`no_preference`. The two orders combine into `candidate`, `accepted` or `no_preference`
only when they agree; anything else is `inconsistent`. A malformed answer is a failed call,
never a preference. The rubric version is `preference-swap-v1`.

The readout counts every bucket over the differing cases (`asked`), the cases with no answer yet
(`unanswered`, which includes answers under an older rubric version), and how many preferred
candidate answers were longer than the accepted one, because length is a known judge bias. From
six decisive cases (`candidate` plus `accepted`) on, it adds a 95% Wilson interval on the
candidate share of the decisive cases. A failed call writes no preference and is asked again the
next time the replay stage runs; it never retires a judge or counts toward judge failover. Each
call reserves its worst case under the budget like a gate judge call. Confirmation makes no
preference calls, and under an external evaluator the readout is `not_measured`.

The preference is the judge's opinion, not ground truth. It never enters a verdict, a release
gate, selection or `decisionDisplay`, and it says nothing about the cases judged equivalent.
Present it as counts, never as a bare percentage or a measurement of quality.

## Reading the final result

Check, in order: terminal family state; abstention or cascade reason; evaluator assignment
coverage; minimum counts with units; excluded and unavailable cases; weakest worst-case lower
bound; all five gate results; and held-out selection-adjusted lower bound. Preserve excluded
cases as failures in the worst-case bound. Never report quality only among successful responses
without the separate availability gate.
