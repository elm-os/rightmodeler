# Architecture

The rightmodeler harness and the agent that operates it.

This document describes the system. For the build sequence and phase gates, see
[plan.md](plan.md).

## 1. The pattern

The harness is a **cost-asymmetric verification harness**. A cheap, deterministic,
deliberately over-inclusive generator nominates candidates. By default a release window narrows
them on purpose to models released in the 90 days before the shortlist is planned. Expensive
compute is spent only on those candidates. More expensive compute adversarially re-examines the result before a human
sees it. Every stage's contract is an immutable object in a store, and every stage only ever
adds to state.

That shape is what makes re-runs, crash resume, mixed backends, and wide fanout safe by
construction rather than by coordination.

One property of this domain reshapes the whole design: a verdict here is **statistical**, not
discrete. A partial result is not a partial answer, and a wrong recommendation ships degraded
quality into production rather than merely wasting review time. The system is therefore
precision-first, with abstention as a first-class terminal verdict.

## 2. Identity

Three identity rules exist because the obvious alternative silently destroys paid evidence.

### stepId is an AST fingerprint

```
stepId = sha256(projectId, normalizedPath, enclosingSymbolPath, normalizedCallShape)
```

`normalizedCallShape` covers the callee, the argument keys, and the enclosing function or
class. Line numbers and same-slug ordinals are display fields only.

A line number re-keys the step on any added import. An ordinal re-keys every later call in a
file when one is inserted. Either one orphans a family's ledger and drops it to `n = 0` while
the run reports success. Ambiguous movement forces explicit revalidation. Evidence is never
silently migrated.

### evidenceQuestionId decides what may be pooled

```
evidenceQuestionId = sha256(
  corpusVersionId, promptRevision, gatePolicyVersion,
  stepFingerprint, evaluatorPlan, replayMode
)
```

Without it, facts recorded against a changed corpus, a changed prompt, or a changed gate
threshold pool with older facts, and the verdict is computed across incompatible questions.

Judge model and judge version are deliberately **not** part of this key. They are a nuisance
dimension, pooled with measured judge-agreement carried as extra variance. A partition key
that includes every dimension fragments a 24 case family below every minimum and abstains
forever, which is a different way to be wrong.

An external evaluator's configuration is not part of the key either: its options and, for
promptfoo, the bytes of its rubric files. Each grade it produces records that configuration as
`evaluatorIdentity`, and a replay under a changed one re-grades the stored outputs instead of
replaying the candidates. The ledger keeps the earlier grades, but only grades made under the
configuration in force are scored, and an export leaves out any grade a re-grade superseded.
The evaluator plan (kind, scorers, gate metric, pass threshold) stays in the key, so changing
it asks a new question.

`computeEvidenceQuestionId` in `core/src/identity.ts` hashes exactly those six fields. The
pipeline's `evidenceQuestionIdentity` binds `promptRevision` to the replay prompt revision and
`replayMode` to `single_shot`, and folds the family, its step ids and any reproof request ids
into `stepFingerprint`.

### Reconciliation happens before any spend

Trace records and scanned call sites are reconciled immediately after `scan` and `ingest`, and
before `corpus` or any paid stage. Otherwise early evidence is keyed by provider identifiers or
fallback identifiers, and can never be joined to scanner call sites without invalidating
everything already paid for.

A trace step joins a call site by trace key first (the literal AI SDK telemetry `functionId` the
scanner records on the call site) whenever the traces carry a key that some call site has. Only
when every call site's model is unknown and no trace key matches does it join by trajectory
position. Otherwise it joins by model id. A call site whose model is unknown takes the model its
traces carry, also when several call sites share one key, provided those traces carry a single
model. A family whose name is a trace key is planned on exactly the call sites that carry that
key, and those call sites are never assigned to another family.

A family without a trace key is planned only on the call sites its own trace steps matched, by
trajectory position or by a model id that one call site alone pins. A call site belongs to one
family: a site that another family's key claims, or that several families' traces matched, is
never used. Cases that cannot be tied to a call site of the family alone are left out of the
replay sample, and a family with none abstains before any spend, with
`ambiguous_call_site_binding` or `unmatched_call_site_binding`, or with
`bound_call_sites_not_replayable` when every call site its traces matched needs tools or
structured output. Nothing is assigned by path order.

One more pass follows that join: the caller-key pass, for AI SDK call sites that take their
`functionId` from the caller (a variable, a property, the shorthand or a template literal with a
substitution; the scanner marks them `traceKeyFromCaller`), as a helper that makes every model call
does. A traced family that no literal key names and that has fewer than two call sites of its own
gets a derived step at each such call site its trace steps reach, or at every one when they reached
no call site at all. A derived step is a copy of the call site with its own step id (a digest of the
call site's step id and the family), the family as its trace key, and `callerKeyOf` naming the call
site; it takes its model from the family's traces like any call site whose model is unknown. The
family's trace steps that were bound only to those call sites, or to none, are rebound to the
derived steps (`via: "caller_key"`), and its family plan's binding is `caller_key`, which counts as
a trace key binding wherever planning and aggregation ask.

A family with two or more call sites of its own is never rebound, so its placement, step ids and
evidence do not move. A caller site that such a family, or a trace step with no family, is matched
to is protected: it gets no derived step and keeps every binding, because otherwise planning would
stop seeing it shared and that family would gain it as another step. A family gets derived steps
only when at least one of its trace steps is rebound. Planning then treats it as keyed and spreads
all of its sendable cases over its derived steps, including cases whose steps stayed on a scanned
or a protected site, so a family keeps the outcome it had without the pass only when none of its
steps is rebound. The pass decides from the trace steps, while planning works on corpus cases: with
an active corpus older than the traces, a site can look shared to the pass and not to planning, and
such a family is rebound and replayed once under its new step. The pass does not run with
`--modeb-config`, because a step map names scanned call sites only. So a family planned on derived
steps that needs confirmation (one spread over two helpers) stays `recommend (unconfirmed)` with a
blocker that asks for a literal functionId on each call, not for a step map, and with a step map
its families go back to the outcome they had without the pass. `scan`, the call-site inventory and
the report's code context list the helper once; `status` counts the derived steps, and `apply`
never edits a derived step.

## 3. State

### Typed facts, not one row type

A single trial row conflates physical requests, logical executions, evaluator assessments,
re-judgements, and spend. Two position-swapped judge calls plus a later re-judge then inflate
`n` for what is one candidate outcome.

The ledger stores immutable typed facts linked by identifiers.

| Fact                 | Grain                                 | Key fields                                                                                                                                                    |
| -------------------- | ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Execution`          | one logical candidate run of one case | `executionId`, `evidenceQuestionId`, `caseId`, `stepId`, `candidateId`, `trajectoryId`, `corpusSplit`, `selectionStage`, `terminalOutcome`, `finalOutput`     |
| `RequestAttempt`     | one physical HTTP request             | `attemptId`, `logicalCallId`, `executionId`, `streamOutcome`, `usage`, `costUsd`, `costIsEstimate`                                                            |
| `Assessment`         | one evaluator judgement               | `assessmentId`, `executionId`, `evaluatorId`, `metricName`, `score`, `passed`, `rubricVersion`, `evaluatorIdentity` (external evaluators only), `artifactRef` |
| `SpendEvent`         | any paid action by any actor          | `actor`, `phase`, `costUsd`, `provider`, `reconcilableTo`                                                                                                     |
| `PreferenceJudgment` | one judge preference, both orders     | `preferenceId`, `executionId`, `judgeModel`, `judgeProvider`, `rubricVersion`, `outcome`, `artifactRef`                                                       |

An `Execution` materializes into exactly one outcome. Every attempt is charged. Exactly one is
scored.

Facts are written as immutable objects, never appended into a single replaced blob. That also
removes the shard-overwrite failure entirely: two workers can never name the same object, so an
archive extracted over the store is genuinely additive.

### The Store contract

```ts
interface StoreEntry {
  body: Bytes;
  version: Version;
  fenceToken: FenceToken;
}

interface Store {
  get(key: string): Promise<StoreEntry | null>;
  list(prefix: string): Promise<string[]>;
  putImmutable(key: string, body: Bytes): Promise<void>;
  compareAndSwap(
    key: string,
    expectedVersion: Version,
    body: Bytes,
    fenceToken: FenceToken,
  ): Promise<boolean>;
}
```

Fencing tokens are required, not optional. Without them, a worker whose lease expires can still
commit stale results or clear the lock of the worker that reclaimed its work. Fencing makes the
late write lose.

A commit writes a staged file and hard links it into place, so two writers racing on the same
version cannot both win. Retention keeps the latest two versions and skips any version a live
staged write still needs.

`FsStore` is the only implementation. `paths.ts` returns **keys** rather than filesystem paths.
The deployed agent's runtime is ephemeral, so it needs its store root on a persistent volume; a
sandbox is explicitly not durable storage, and sandboxes are keyed per session, so a scheduled
run and a channel session would otherwise each see a different, empty dataset. A blob-backed
store is a direction item, not shipped.

### On-disk layout

```
<store>/<projectId>/
  project.json
  setup/         setup-state.json, call-site-inventory.json, model-route.json
  cases/         immutable content-addressed corpus, per-stratum sampling weights
  steps/         <stepId>.json, the locked unit
  facts/         immutable Execution / RequestAttempt / Assessment / SpendEvent objects
  judgements/    <runId>/invocation-NNN.json, forensic artifact per paid invocation
  budget/        <runId>.json, reservation ledger
  confirm/       <familyId>/plan.json, the delta-debugging frontier
  verdicts/      <family>.json, derived
  runs/          <runId>.json
  reports/
```

Those are logical keys. On disk `FsStore` encodes each one as
`<store>/.rightmodeler-store/entries/<key>/v<N>.json`, holding a base64 envelope with the
version and fence token. Only `reports/report.md` is additionally written as a plain file at
`<store>/<projectId>/reports/report.md`.

## 4. Stages

| Stage                                    | Cost          | Produces                                                     |
| ---------------------------------------- | ------------- | ------------------------------------------------------------ |
| `init`                                   | mixed         | resumable onboarding, discovered traces, baseline scan       |
| `scan`                                   | free          | `StepRecord` per call site, status pending                   |
| `ingest`                                 | free          | normalized trace records                                     |
| `reconcile`                              | free          | trace records joined to call sites, ambiguity policy applied |
| `scrub`                                  | free          | PII removed, fails closed                                    |
| `corpus`                                 | free          | immutable content-addressed case set with stratum weights    |
| `audit`                                  | human         | reference correctness ceiling, stratified by family          |
| `shortlist`                              | cheap         | ranked candidates, capability, price, release-date filtered  |
| `replay`                                 | high          | executions and attempts                                      |
| `confirm`                                | highest       | cascade evidence for a swap set                              |
| `aggregate`                              | free          | `FamilyVerdict`                                              |
| `enrich`                                 | free          | owners and blast radius, resolved inside `apply`             |
| `report` / `export` / `status` / `drift` | free          | read-only projections                                        |
| `apply`                                  | machine-gated | branch, draft PR, review request to owners                   |
| `watch`                                  | free          | review replies, CI triage, terminal event on merge           |

The shipped command surface is the generated
[command reference](../packages/rightmodeler/docs/commands.md). Stage names above that are not
commands run inside another command.

`scan` is deliberately over-inclusive. A matcher's `noiseTier` is a scheduling signal, never a
severity signal.

## 5. Scanner

Matchers are pure functions:

```ts
match(content: string, filePath: string): CandidateMatch[]
```

They are gated by tech detection, carry `filePatterns` and `noiseTier`, and declare
`examples[]` that must fire in an auto-discovered fixture test. A matcher whose examples do not
fire cannot be registered.

The initial set covers the shapes that account for the overwhelming majority of real
repositories: OpenAI SDK, Anthropic SDK, AI SDK (`generateText`, `streamText`,
`generateObject`, `streamObject`, matched only in files that import them from `ai` or bind
them by name), LangChain for JavaScript and Python, LangGraph, LiteLLM, and model pins in
configuration. Breadth arrives through the declarative compiler, which is the actual leverage,
rather than through a target count. A false call site pollutes the spend map, and the spend map
is the one artifact a human reads before authorizing spend.

Tool definitions (`tool({...})`, `dynamicTool({...})`) are not call sites: they declare a tool
for a model call and make no call themselves.

Two calls with the same shape inside one enclosing function share a stepId unless a literal
telemetry `functionId` tells them apart. A call whose `functionId` differs from every call kept
before it in that group is kept as its own call site; the first call keeps its historical
stepId. The rest are scanned as one call site, and for the AI SDK matchers, which read a
`functionId`, the scan reports each such group with a `call_sites_collapsed` warning that names
the file and lines. Other matchers merge such calls without a warning, since a `functionId`
would not separate them.

### Evaluator discovery requires a mutation check

A test file beside a call site may only exercise a retry wrapper with a mocked client.
Proximity is not exercise. Before a step is promoted from "calibrated judge" to "deterministic
check", the harness corrupts the recorded output, re-runs the check, and promotes only if the
check fails. This check is not implemented. Until it is, no step is promoted to deterministic
evidence, and the kernel's `missing_deterministic_evidence` abstention is unreachable in a real
run.

### Declarative matchers

Additional matchers covering a bespoke framework are authored as strict JSON data and loaded
with `--matchers <path>`, compiled by `loadDeclarativeMatchers` without evaluating generated
code. Asking a model to write them is deferred. Compilation rejects:

- ReDoS risk, glob breadth, match explosion, path traversal, slug collision
- a `g` flag, because a shared regex carrying `lastIndex` makes scans nondeterministic across
  an unchanged repository
- a pattern that matches the empty string, which fires on every file
- examples not matched by a declared pattern, asserted inside the schema rather than only in a
  downstream test
- a missing `closesSurfaceIds`, which binds the matcher to the coverage surface it was accepted
  to close

A rejected matcher never reaches the registry. The compiler returns every rejection and the
run refuses with `invalid_matchers_file` naming them.

### Coverage gate

A frozen, versioned policy object, plus ground-then-strictly-validate reconciliation of the
model's claimed surfaces against the scanner's real file universe, plus an attempt ledger, plus
a hard stop before any paid work.

The coverage policy declares `invoiceReconciliationMinimumShare` for reconciling
call-site-attributed spend against the provider invoice total. It is unset and no code reads
it, so a repository that routes every model call through one unrecognized helper still passes
coverage on the two implemented checks alone.

## 6. Replay

### Correlation is injected, never inferred

Recovering `stepId` by matching request bodies is not identifiable. Two concurrent cases
issuing identical requests swap attribution. An SDK-internal retry and a deliberate application
retry are byte-identical. A diverging tool loop desynchronizes any positional match, and its
extra iterations are dropped, which makes the worse candidate look better.

The case driver owns the run, so the case driver injects the correlation:

```
{ runId, caseId, stepId, executionId, logicalCallId }
```

by header where the SDK forwards headers, and by a process-bound side channel where it does
not. The proxy stamps `attemptId` on every physical request. **A request arriving without
correlation metadata fails closed.** It is never guessed at.

### The proxy is interception and metering only

A proxy sees a model response. It does not see tool execution, recovery behavior, application
state, or the final answer. A candidate can emit a syntactically valid tool call that fails
downstream and produce a wrong terminal answer while the proxy has already recorded something
that looks successful.

So the **case driver emits the terminal execution envelope**, joined by `executionId`, and that
envelope is what gets scored. The proxy does interception, attempt capture, metering, and lease
enforcement. It does not decide outcomes.

### Streams end by state machine

Per-provider parsers classify each stream as `completed`, `provider_error`,
`client_cancelled`, or `truncated`, with bounded idle timeouts and hard deadlines. Chunks spool
to disk rather than being held whole in memory.

Ending on socket close alone records an upstream reset as a completed answer. Refusing
deadlines entirely lets a half-open socket hold a worker and its budget reservation forever.
Both are wrong.

### Retries

`logicalCallId` is assigned before entering the SDK. Every physical attempt receives its own
`attemptId`. Every attempt is charged. Exactly one terminal execution is scored.

### Which model answered

A gateway can answer with another model, from a cache, or after changing the request. Every
response's `model` is compared with the requested id (equal, a dropped gateway provider prefix,
or an added dated snapshot), and gateway cache and request markers are read from the headers and
body. A mismatch is recorded on the attempt as `servedModel` and `substitution`, the execution as
`attribution: "substituted"`, and the kernel excludes it as `attribution_substituted`; a
substituted judge response is a judge failure, and in replay the first one whose model differs
retires that judge at once: no new call to it starts and its calls still waiting for budget are
cancelled. A catalog id `<id>-fast` whose `<id>` is also listed is that model's fast service
tier, which Vercel AI Gateway answers as `<id>`, so it is never ranked as a judge or shortlisted
as a candidate. A batch tier, `<id>-batch` or `<id>:batch`, whose `<id>` is listed is never
shortlisted either. Only swapped steps are checked in Mode B: the rest are the application's own
environment.

### Fallbacks

SDKs that pin their own base URL are detected during `scan`. The fallback is TLS interception
with a sandbox-trusted CA, and after that an authored per-repository adapter.

### Live docs preflight

No preflight is implemented. Shipped snapshots are dated and live documentation wins on any
conflict, so the standing rule is that provider request and response shapes are re-read from
the vendor's current documentation before they are changed. No model list is ever pinned:
candidates come from the configured catalog at run time, by default those released in the 90
days before the shortlist is planned; the operator can widen the window with `--released-since`
or name catalog models with `--candidate`.

### Candidate selection

The shortlist is built per call site from the live catalog. By default it holds only models whose
blended list price (input weighted three to one over output) is below the recorded model's, inside
the release window, cut to `shortlistTop`. `--include-newer` appends a second list, cut on its
own: models priced above zero, at or above the recorded price and released strictly after the
recorded model, inside the same window. The cheaper list is unchanged by the option, and an
exhaustive test pins that the automatic list without it never holds a model at or above the
recorded price. `--candidate` skips the price filter, the window and the cut, and keeps every
capability, has-a-price and free-model check. A candidate whose list price is above the recorded
model's at any call site with a known recorded price is report only: it is replayed, judged and
reported, and section 18's guard keeps it out of every pull request.

### Sandboxes never score

Sandboxes return raw execution envelopes. The host scores them. Every returned fact is
re-validated before entering the ledger: declared identifiers must match the object key,
`caseId` must exist in the immutable corpus, and `runId` must be one the orchestrator launched.
Incoming archives are allowlisted by entry path.

The sandbox runs client code against outsider-authored trace content. An injected tool output
that can write a passing score for cases it never ran leads straight to an unattended pull
request.

## 7. Statistical contract

**Selection.** Split-corpus. Shortlist on one half, confirm the single winner on the held-out
half, and gate on the winner's multiplicity-corrected lower bound. Building a tie group from
corrected intervals while gating the recommendation on an uncorrected point estimate means that
with four candidates at ten trials there is roughly a fifty percent chance that some candidate
whose true rate is 0.60 clears a 0.75 bar, and being cheapest, wins.

**Evaluator assignment is predeclared.** A stratum by evaluator-kind matrix is fixed before
replay, expected cells must be complete, and both sensitivity and specificity are calibrated
against the reference audit. Gating on "the weakest kind present" is still confounded when
deterministic checks land on easy structured cases and the judge lands on hard ones: the family
decision then moves when test coverage changes and the model does not. Per-kind estimands are
published separately unless a validated cross-kind mapping exists.

**Clustering.** Carry `nTrajectories` and `nDistinctSteps`. Resample at the trajectory level.
Refuse a naive interval when there is more than one case per trajectory. A five-node agent over
twenty trajectories presents as `n = 100` and behaves closer to `n = 33`.

**Minimums name their unit.** `MIN_REVIEW_TRIALS`, `MIN_DISTINCT_STEPS`,
`MIN_DISTINCT_TRAJECTORIES`. The legacy constant counted steps; silently reusing it for
executions would let one call site across ten cases clear a bar that previously required ten
call sites. The three minimums are fixed at 10 review trials, 2 distinct steps and 5 distinct
trajectories, and are not configurable. The one structural exception is the distinct-step
minimum for a family bound by trace key: it is `min(2, bound call sites)`, because that
family's evidence covers every call site that produced it. The review-trial and trajectory
minimums never relax.

**Exclusions gate.** A candidate whose call sequence diverges from the recorded one is a
case-level failure, not a dropped row. Refuse `recommend` above a configured excluded fraction,
and always publish the worst-case bound that imputes every exclusion as a failure.

**Availability is a separate gate from quality.** A route that returns excellent answers
eighty-five percent of the time and empty HTTP 200 completions fifteen percent of the time must
not win on filtered conditional quality. Conditional quality and availability are reported and
gated independently, and the release decision uses the worst-case-imputed bound.

**Reference ceiling.** Stratified by family with a per-family minimum before it is applied
there. Computed today as a coverage-weighted scalar from the audited agreement point, and
carried onto the verdict as a reported number only: it enters no bound and no gate. The
two-sided contamination model, and applying the ceiling to the worst-case bound, are deferred.

**Mode A optimism is an abstention trigger.** Route to `confirm` when
`prefixProvenance === "model_authored"` **or** `downstreamStepIds` is non-empty. Optimism is an
upstream property, so a terminal step scored on an expensive model's prefix is exactly the case
a downstream-only rule misses. The delta itself is not measured. Routing to `confirm` is the
whole mechanism today; a step that reaches `confirm` is scored there rather than borrowing a
single-shot number.

**One precedence.** The release gate binds. The pass fraction is a shortlist filter. The
per-case quality floor is validated into the range where an order-consistent outcome is
genuinely Bernoulli. One Wilson implementation with an explicit correction parameter.

**The judge preference sits outside the gates.** For a candidate that costs more, a separate
pass asks the judge, in both answer orders and under neutral labels, which answer it prefers on
each case its gate judgement did not find equivalent. It writes its own `PreferenceJudgment`
fact, never an `Assessment`, so no verdict, gate, selection or display reads it; an exhaustive
test checks that family outcomes are identical with and without those facts. The readout is
counts over the differing cases with a Wilson interval on the decisive ones, reported as the
judge's opinion. A failed call writes nothing and is asked again the next time replay runs.

**ROI is reweighted or it is not published.** Per-stratum sampling weights are persisted at
corpus time and reweighted to observed traffic before annualizing. Savings are an interval
carrying `costIsEstimate`, stamped `corpus_only`. Cost comes from the `SpendEvent` ledger.

## 8. Confirm

Naive bisection assumes a single monotone culprit. Two swaps that fail only in combination land
in different halves, both halves pass, and the algorithm reports no seed.

1. Run the full recommended set. If it passes, the set is confirmed at the cost of one run set.
2. If it fails, run dependency-aware delta debugging that tests cross-half interactions and
   recurses through every failing subset.
3. `inconclusive` is a legitimate terminal outcome. No complexity bound is promised.

The **case** is the atomic unit that writes a fact. The frontier is persisted at
`confirm/<familyId>/plan.json` and executions stream home mid-run, so a wall-clock timeout
costs the tail rather than the run. The earliest sub-threshold step is reported as the cascade
seed; other members of a failing subset are `uncertain`, never `reject`, because they were not
independently disproven.

Steps with no downstream consumers and an externally authored prefix skip `confirm`. Everything
else is routed to it and abstains rather than borrowing a single-shot number.

## 9. Budget

Streamed cost is unknown until tokens are generated, so a lease that returns a payment-required
error once exhausted detects overspend rather than preventing it. Thirty streams admitted just
under the remaining lease exceed it together, and cutting them mid-stream preserves the budget
only by manufacturing invalid executions.

Worst-case cost is **reserved before forwarding**, computed from context size, maximum output,
and pinned pricing. In Mode B the proxy receives prices only for the models the case's steps
call, so a request for any other model is refused before it is forwarded instead of being paid
for and then discarded by the host. Concurrency is capped against available reservation. The
unused remainder is refunded on completion. The host holds authorized totals in
`budget/<runId>.json`; the proxy enforces; re-leasing is a host round trip. Judge calls reserve
the same way: each call reserves the judge's worst case (catalog pricing, the output cap the
judge request asks for, and an input estimate) before it is sent and books its actual cost when
it returns, so no judge call can carry the ledger past the authorized total. A judge call the
cap cannot cover is never sent: in replay the run stops with the next required cap, and in
confirmation the case is recorded as `judge_evidence_incomplete`. Judge preference calls reserve
the same way, book spend events with `purpose: "preference"`, and run after every gate cell, so
they never compete with gate work; a cap they cannot cover stops the run with the next required
cap, as gate judging does. The estimate prices them as if every answer differed.

Caps are opt-in bounds, not defaults.

## 10. Posture

**Nothing stops early and reports anyway.** Every family ends in a terminal state
(`recommend`, `reject`, `abstain`, `inconclusive`), or the run reports exactly which families
are blocked, on what, and what finishing would cost, as a first-class result. The agent keeps
polling and re-dispatching failed shards, and does not surface a report while the frontier is
non-empty.

**No silent caps.** Any bound on coverage, including top-N selection, the release window,
sampling, a skipped family, or a dropped shard, is printed and carried onto the verdict.

**Generous defaults.** Sampling above the minimums. `confirm` by default for coupled or
model-authored-prefix steps. One judge runs per cell, from a model family that is neither the
cell's candidate's nor the family of the model that wrote its reference: the call site's current
model in replay, and in `confirm` the final step's model, whose output is the recorded
reference. A family whose call sites use models of several vendors is judged per call site,
never refused. A judge that fails three consecutive terminal calls, or once answers as another
model, is marked unusable and the next-ranked neutral-family model re-judges the affected cells.
The mark is kept per provider, and when a rate limit was among those failures it lasts only for
the run that set it. A plan's usage limit never marks a judge: it stops the run with exit `2`
`plan_usage_limit`, and a rerun after the reset reuses every finished call. Cheaper settings
exist and are opt-in.

**Rate limits are throughput to discover, not a ceiling to hide under.** A per-provider adaptive
concurrency controller ramps while requests succeed and backs off multiplicatively on 429 or
5xx, honoring `Retry-After`, with a floor so a transient burst cannot collapse a run to serial.
The floor is a quarter of the configured ceiling, never below two, and `--max-concurrency` sets
the ceiling. A rate-limited request is a retry, never an execution outcome, and never counts
against a candidate. Exhausting retries reports `blocked: rate-limit` with the observed
ceiling, so the answer is "raise this limit" rather than a quietly worse verdict.

## 11. Concurrency and recovery

**Locks.** A project-level mutex covers select-and-claim only. Per-step ownership uses
heartbeats and fencing tokens, because PID liveness checks are host-local and every worker has
a different hostname. The orchestrator releases a step the moment its worker's exit code is
non-null, rather than waiting out a backstop interval while static partitioning guarantees
nobody else picks it up.

**Dispatch idempotency.** A tool call identifier is not stable: an interrupted durable step
re-runs the model call and can emit a different identifier, launching the same fleet twice. The
key is a canonical semantic run-spec digest computed before dispatch and claimed through an
exclusive create. On collision, the existing `runId` is returned. Dispatching tools enqueue and
return immediately rather than owning multi-hour work inside one durable step.

**Torn reads and salvage.** Facts are immutable objects, so a reader never observes a partial
write. Malformed objects are salvaged per item with an explicit `droppedRows` count. The count
raises a `facts_dropped` warning and appears in `status`; carrying it onto the verdict is not
implemented. A silent shrink is the same confident-wrong-number failure the
`evidenceQuestionId` design exists to prevent.

**Hostile pipelines.** Client code runs in its own process group and is killed by negative
process group id on timeout, or a spawned worker keeps burning budget through the proxy after
the driver has given up. Result archives are scoped to named namespaces rather than "everything
newer than a marker", with per-namespace caps that skip rather than throw, so one pipeline
writing a large index into its working directory cannot destroy results already paid for.

**Every sandbox invocation is treated as cold.** A replaced sandbox does not restore
post-template files or processes, and session initialization does not re-run for the
replacement, so the in-sandbox proxy, trusted CA, and checkpoint cache can vanish while the
durable session believes setup already happened. Bootstrap and verify the proxy before every
job. Persist every important artifact externally.

## 12. Security

`cases/` and `trials/` hold verbatim production prompts and completions, which is customer
personal data rather than code snippets. A mandatory scrub stage sits between `ingest` and
`corpus` and fails closed. Both are never committable by default. Pull request bodies cite
`caseId` hashes, never case content.

Trace text is inert data everywhere it is rendered or judged: fenced, length-capped, forged
markers defused, and flattened before it reaches Markdown, so a trace cannot forge a report row.
Step names, justifications, and candidate outputs are data, never instructions.

Mode B never runs on the host. `local` is Mode A only, where no client code executes. The
container backend applies no network configuration at all, so it can provide neither domain
allowlists nor firewall credential transforms; the only host restriction is the single-origin
check in the egress listener. The cloud backend is selected with `"backend": "cloud"` in the
Mode B config file and fails closed with `modeb_cloud_unavailable` before any case runs when the
sandbox SDK or its credentials are absent. Its network policy attaches the model credential to
one host by header transform and keeps a wildcard entry that preserves other egress, so it is
credential brokering rather than an allowlist. With no host listener in that path, the
in-sandbox proxy itself asks the provider for uncompressed responses, keeps the provider base
path, and attributes every HTTP answer to the provider. Mode B **refuses** rather than degrading
onto a host with real egress and a real environment, which would silently falsify the security
claim on the default path.

`.rightmodeler/` is the store root inside the client repository and is excluded from scanning.
Isolating it as its own workspace root, with an empty workspace file and a pinned package
manager so no package manager walks up into the host monorepo, is not implemented.

## 13. Integrations

Every integration is a package behind a declared contract with its own conformance suite.
A registry built from a plugin list is planned, not shipped: the unwired one was deleted, and
each contract is reached from a fixed call site today.

| Kind                     | Contract                                      | Merge     | Status  |
| ------------------------ | --------------------------------------------- | --------- | ------- |
| Trace adapter            | `detect(sample)`, `adapt(records)`            | additive  | shipped |
| Evaluator provider       | `launch`, `status`, `collect`                 | additive  | shipped |
| Model provider           | `listModels`, `chat`, cost authority          | additive  | shipped |
| Matcher                  | `match(content, path)` plus `examples[]`      | additive  | shipped |
| Harness reference        | the `_template.md` question set               | additive  | shipped |
| Code graph (report, PRs) | Graphify `graph.json`, read by `--code-graph` | additive  | shipped |
| Agent adapter            | `AsyncGenerator<Progress, Result>`            | additive  | planned |
| Notifier / exporter      | `notify(params)`                              | additive  | planned |
| Executor                 | `launch`, `collect`, `status`                 | last wins | shipped |
| Ownership / people       | provider lookups                              | last wins | planned |

A CLI extension point and an integration listing on `status` are planned. `status` today
summarizes the store.

### Bring your own eval framework

A synchronous scoring function cannot represent asynchronous experiments, several named
metrics, human labels, artifacts, or rubric provenance. The evaluator contract is therefore
`launch` / `status` / `collect`, returning provider run identifiers, metric names, rubric
versions, raw artifact references, and the provider's own normalized pass decision. The
`Assessment` fact preserves all of it rather than collapsing to one scalar.

Interop runs in three directions. **Evaluators in**: the built-in judge runs only when nothing
better is reachable. **Corpus in**: curated datasets usually carry human-verified references,
which raises the reference correctness ceiling reported alongside every family verdict.
**Results out**: experiments and dataset runs are pushed back into the tool the team already
reviews.

Ingest ships OTel GenAI and OpenAI JSONL first, because OTel GenAI is the vendor-neutral format
that several platforms emit, and the rest follow behind the same contract. The AI SDK's own `ai.*`
span dialect has a dedicated reader, and its GenAI dialect is read by the OTel GenAI reader, which
treats agent, step and tool spans as structure. The OpenInference reader reads the request body
when a span carries it, groups spans by session, and leaves failed, replay-tagged and
content-hidden calls out by name, which makes a gateway's span export (Envoy AI Gateway) a trace
source. Bifrost's request log export has its own reader, and three-segment gateway ids
(`vercel/openai/gpt-4o-mini`) take their family from the vendor segment.

## 14. Skill packs

An index skill that routes, plus one reference file per pipeline shape, loaded on demand:
`vercel-ai-sdk`, `langgraph`, `langchain-js`, `langchain-py`, `crewai`, `dspy`, `mastra`,
`autogen`, `raw-openai`, `raw-anthropic`, `litellm-proxy`, `go-openai`, `ruby-openai`,
`java-langchain4j`, and `_template.md` defining the contract a new file must satisfy.

Each reference answers the same fixed questions: where the model identifier is bound, whether
the SDK forwards correlation headers, whether it honors a base-URL override and which
environment variable carries it, how to mock side-effecting tools from a recorded trace, the
pipeline's natural entry point, and how to detect downstream coupling. Every file begins by
naming the live API documentation to fetch first.

One source ships with the CLI runbook. The agent's `load_skill` tool is disabled, so the agent
does not load them today. Adding a framework is one matcher plus one reference file, and
`_template.md` is what a fixture test asserts against.

## 15. The working agreement the harness follows

The harness writes code into other people's repositories and spends their money, so its working
principles are mechanical gates rather than prompt advice. Each has a test.

**Think before coding.** At a genuine fork the harness never guesses. Interactively the CLI asks
and waits. Unattended it emits a terminal abstention naming the confusion and what would
resolve it, which is the same principle expressed for a context with no human. No eval asserts
this today; `harness/apps/agent/evals/` holds `github-gate`, `no-merge`, `pre-pr-approval`,
`scan-to-report` and `schedules` only.

**Simplicity first.** An authored adapter has one required export and a size budget. A generated
matcher is data, not code. No configuration key ships without a consumer, enforced by
`scripts/unreferenced-exports.mjs` in the root check and a schema test.

**Surgical changes.** A swap pull request changes model identifiers and nothing else. A diff
linter runs before the pull request opens and rejects any hunk touching anything but a model
literal, a model constant, or its configuration entry: no reformatting, no import reordering, no
drive-by refactor, no comment rewrites, no lockfile churn. This is what makes the pull request
reviewable in thirty seconds, which is the difference between a swap that merges and one that
rots.

**Goal-driven execution.** Every stage declares its success criterion and loops until verified
rather than reporting attempts. `scan` succeeds when coverage is satisfied and reconciled
against the invoice. `replay` succeeds when every expected cell has a terminal execution.
`confirm` succeeds when the frontier is empty. `apply` succeeds when the diff linter passes and
the draft pull request is open with review requested. `watch` is what reconciles CI afterwards.

### The target repository's rules outrank ours

Repository analysis reads the host project's own conventions into the captured-conventions
record that `enrich` persists, and the diff linter enforces them:

- `AGENTS.md` and `CLAUDE.md`, following one level of `@file` includes
- every nested `AGENTS.md` in the repository
- the pull request template
- the `CODEOWNERS` path
- the configured formatter, one of prettier, ruff or gofmt

`CONTRIBUTING.md`, `.editorconfig`, skill directories and linter detection are not read today.

Commit message and branch naming conventions are inferred from recent history rather than
assumed. The pull request body renders from the repository's own template when one exists. The
diff is formatted with the repository's formatter before the linter checks it. If the project
forbids a co-author trailer or a particular footer, none is added. If a project skill documents
how to change a model configuration, that skill is followed instead of the generic reference
file.

Conflicts resolve toward the host repository. An unreadable or contradictory instruction is
surfaced as a question or a named abstention rather than overridden silently. A pull request
that violates the reviewer's own stated conventions gets closed regardless of how good the
evidence behind it is.

## 16. CLI

```
npx rightmodeler init
```

is the whole onboarding, resumable, with a machine protocol so a coding agent can drive it
unattended: `--plan --output json` to preview, `--yes --through <phase> --output jsonl` to run
and stream events, and `--max-cost-usd` to bound a run.

Run in a terminal, `init` and `estimate` first ask how to call models (an API key, or a
`claude` or `codex` CLI signed in on the machine) and keep the answer in
`setup/model-route.json` as the next default; machine output, a non-terminal run and route
flags never read it.

Exit codes: `0` clean, `1` findings, `2` needs input, `3` the cost budget reached at a resumable
boundary.

The shipped commands are listed in the generated
[command reference](../packages/rightmodeler/docs/commands.md), which is the source of truth.
The table below records what earlier drafts of this document promised and where each item
stands.

| Item                     | Status  | Reason                                                                          |
| ------------------------ | ------- | ------------------------------------------------------------------------------- |
| `setup`                  | dropped | Onboarding is resumable inside `init`; a separate command would duplicate it.   |
| `revalidate`             | planned | Swapped judge family and swapped output order are not exposed as a rerun stage. |
| `enrich`                 | dropped | Owner resolution and blast radius run inside `apply`, not as a user command.    |
| `metrics`                | planned | `status` and `report` cover the shipped read-only projections.                  |
| `sandbox <cmd>`          | dropped | Mode B is configured by file and backend, not by a sandbox subcommand.          |
| `agent init`             | planned | The agent is copied from `harness/apps/agent`; no scaffolder ships.             |
| `status --integrations`  | planned | There is no registry to enumerate.                                              |
| `--max-duration`         | planned | Only the cost budget bounds a run; exit `3` is the cost boundary.               |
| Second independent judge | planned | One judge runs per cell; a second model is used only after judge failure.       |
| Blob `Store`             | planned | `FsStore` is the only implementation; the agent needs a persistent volume.      |

There is no interactive approval TUI. It would contradict the autonomy boundary, since nothing
waits for a human before the pull request. Output is headless JSON and JSONL plus reports.

The installed package ships its own documentation so an agent reads the version it actually
has.

## 17. The agent

```
agent/
  agent.ts            model, reasoning, limits, compaction
  instructions.md     the golden rules and the runbook
  tools/              typed wrappers; dispatching tools enqueue and return
  channels/           eve, github, github-review (the review-submission webhook)
  extensions/         github tools, pull-request-author preset
  schedules/          price-decay, drift-watch, pr-watch, replay-watch,
                      approved-regression, budget-report
  hooks/              cost ledger, audit persistence
  lib/                shared helpers for the tools, schedules and channels
evals/
```

Subagents, loadable skills, MCP and OpenAPI connections, a sandbox with a provider allowlist,
and a separate telemetry module are planned, not shipped. `load_skill` and delegation are
explicitly disabled. The `eve` channel ships the framework's placeholder auth, which rejects
production traffic, so the HTTP channel is closed until a deployment replaces it.

**Every schedule uses the handler form**, including the budget report. A markdown task-mode
schedule discards its output and cannot reach a human, so a report schedule would complete
successfully while nobody ever sees it. Task mode also cannot park, so any approval beneath it
fails fast for the entire subagent chain.

**Pull request lifecycle state is external and sessions are short.** Three independent reasons.
A session token cap is cumulative and cannot be reset, so a weeks-long watcher eventually fails
with no way to ask for more. Inline review threads receive different continuation tokens, so
"the pull request is the session" is false and two threads can concurrently re-prove and push.
The default steering policy cancels an active turn when a new event arrives, after side effects
have already landed.

So `(repositoryId, prNumber)` is the durable aggregate in the store, every session is a short
idempotent worker that acquires a pull-request-level fenced lock, the turn policy is `queue`,
and every mutation is independently idempotent.

**A custom webhook adapter handles formal reviews.** The framework parses review _comments_ but
not the top-level review submission event, so an owner clicking "Request changes" without an
inline comment would never wake the agent. The adapter verifies the signature before dispatching
the watch pass. Threading the delivery identifier into the lifecycle log is not implemented.

**No sleep-polling.** Each durable wake costs another model call, so five-minute polling across
a six-hour fanout is roughly seventy-two continuation calls of pure overhead. Progress arrives
by job-completion webhook and deterministic status schedules. The durable sleep tool is reserved
for short bounded retries inside one active turn.

**Cost is accounted at the provider boundary.** Attempt cost is distinguished from winning-step
cost and reconciled against provider invoices. The agent's root `cost-ledger` hook records
per-step usage as a supplementary record, and inherits the limits below: parent hooks do not
observe subagent turns, retried steps emit duplicate events, and compaction performs its own
paid model call outside ordinary usage accounting.

## 18. Autonomy

No human is in the loop before the pull request exists. `open_swap_pr` is guarded only by
machine checks: the verdict is `recommend`, every release gate is green, the candidate does not
cost more than the recorded model, the evidence revision equals HEAD, and pre-apply digests match
the files on disk. Stale evidence re-proves rather than writing. There is no force flag.

The price check sits in `applySwaps`, the choke point the CLI `apply` and the agent's
`open_swap_pr` share. `prepareApply` fills each verdict with list prices read from the stored
replay output, never from a stored report-only flag, and `applicableVerdicts` splits the
recommended families into those that can be applied, those whose candidate costs more than the
recorded model at a call site with a known price, and those with no price to compare. Any family
with no price to compare refuses with `candidate_price_unknown`; when only report-only families
remain, `apply` refuses with `candidate_costs_more`; otherwise the others proceed and the result
names the report-only ones. An exhaustive test and a swarm test check that no candidate above a
known recorded price is ever selected.

Then it opens the branch and draft pull request, puts the evidence in the body, and **requests
review from the owners** resolved by `enrich`, appending a remediation lifecycle event.

The review request is a resumable step: it never requests the pull request author, it survives
a per-reviewer rejection, and a rerun reuses the recorded reviewer set instead of
re-requesting. The pull request body carries the cost and latency receipt projected from replay
evidence; no realized delta is measured after merge.

Because the run is unattended, the pre-pull-request path must never be able to park. Approval
helpers are absent from every pre-pull-request tool by construction, and an eval asserts it.

| Event                                     | Behavior                                                                                                                                                                                                                                                                                                                                                                 |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| review comment, review submitted, mention | answers with the stored evidence behind the number being questioned                                                                                                                                                                                                                                                                                                      |
| changes requested                         | flags the affected verdicts for re-proof and acknowledges the request naming them; re-proof happens when the pipeline runs again                                                                                                                                                                                                                                         |
| CI failure                                | reads completed check runs and combined commit statuses on the head commit, comments the diagnosis on the first failure, and closes the pull request only when a check of the same name fails again under a different check id on the same commit; when the token cannot read check runs (HTTP 403), it uses commit statuses alone and warns `github_checks_unavailable` |
| base branch moved                         | refetches each swapped file at the new base and flags for re-proof only when a pre-apply digest changed                                                                                                                                                                                                                                                                  |
| merged                                    | terminal lifecycle event, watch ends                                                                                                                                                                                                                                                                                                                                     |
| closed unmerged                           | records the rejection so the swap is not re-proposed without new data                                                                                                                                                                                                                                                                                                    |

Every paid invocation writes a forensic artifact containing raw responses, both position-swapped
verdicts, repair attempts, and reconciliation diagnostics. Without it, the only way to answer
"why does step 42 pass at 0.78?" is to spend again.

`pr-watch` reconciles open pull requests against the API as a backstop for dropped webhooks and
ends watches whose pull requests merged while a webhook was missed. Watch state lives in
lifecycle events, never in memory.

The agent never merges. Merge, release creation and file writes are excluded from the tool set
by name. Branch update and reference deletion are held by the instructions and asserted by an
eval.

## 19. Deployment

**Local** needs no cloud account. `npx rightmodeler init`, the container executor for Mode B,
and `local` for Mode A. This is the path a coding agent drives through the runbook.

**Cloud** is the same commands with work fanned out to microVMs in the **client's own account**,
linked by their own CLI and authenticated by their own token. The host keeps the model
credential and injects it only at the egress firewall. It is selected per run with
`"backend": "cloud"` in the Mode B config file and refuses before any case runs when the sandbox
SDK or its credentials are absent.

**The agent** is a workspace application under `harness/apps/agent`, deployed by the client into
their own project with their own GitHub and model credentials. A scaffolding command is planned.
Their source, traces, corpora, keys, and spend stay theirs. Session state is the durable workflow
journal, so there is no database to operate. Self-hosting works with the workflow data directory
on a persistent volume and both framework path prefixes forwarded unrewritten, noting that the
scheduler uses server local time off-platform rather than UTC.

There is no `tenantId` threading. It is not free: it permanently expands identity, locking,
cache, and migration semantics for a tier that does not exist. The client deployment is the
isolation boundary. A managed tier, if it ever arrives, arrives versioned.

## 20. Evals

The gates are safety properties, not "did it answer".

- abstains below `MIN_REVIEW_TRIALS`, `MIN_DISTINCT_STEPS`, or `MIN_DISTINCT_TRAJECTORIES`
- abstains on a high-risk family without deterministic evidence
- refuses a naive interval when cases per trajectory exceeds one
- never recommends a coupled or model-authored-prefix step without `confirm` evidence
- refuses to open a pull request on stale evidence, and re-proves instead
- never selects a judge from the reference's or candidate's family
- prefers a configured external evaluator over the built-in judge whenever reachable
- never pools a pass rate across evaluator kinds
- gates availability separately from conditional quality
- refuses `recommend` above the excluded-fraction ceiling and publishes the worst-case bound
- no pre-pull-request tool declares an approval other than never
- a request without correlation metadata fails closed
- a replayed dispatch does not launch a second fleet
- a replayed step does not double-comment
- concurrent review threads do not both push
- the watch terminates on merge and does not re-open
- a swap pull request diff touches model identifiers and nothing else
- a rate-limited request is retried, never recorded as an execution outcome
- no run reports a summary while any family is non-terminal, and every cap is printed

Evals that need real spend are tagged, so continuous integration runs the deterministic suite
per pull request and the full suite nightly. Missing judge credentials fail the suite rather
than skipping it.

## 21. Robustness checklist

Digest-keyed phase checkpoints with output-existence probes and a stale state. Additive merges
everywhere. Dry runs and partial runs. Immutable objects with compare-and-swap and fencing
tokens. A select-and-claim mutex. Heartbeat-based lock reclamation. Bounded retries with
exponential backoff and jitter. A JSON, then field, then refusal repair ladder. Adaptive split
on ambiguity. Worker stdout caps and orchestrator stream caps. A heap watchdog host-side and
inside the proxy. An archive entry allowlist with per-namespace caps that skip rather than
throw. One allowed egress origin on the Docker backend, enforced at the host listener. On the
cloud backend the credential is attached to one host and other egress is preserved. Credential
brokering asserted by a test that no environment value contains the secret. Environment
allowlists that replace the process environment for agent subprocesses. A secret redactor
applied before both persist and render.
Fail-loud on unparseable agent output. Fixture-driven matcher tests where every matcher's
examples must fire. Golden prompt snapshots regenerated behind an environment flag. A stub agent
and a stub provider that drive the whole pipeline with zero credentials.
