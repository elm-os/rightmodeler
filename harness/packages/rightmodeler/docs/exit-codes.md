# Exit codes

rightmodeler reserves exit codes `0` through `3` for machine-readable outcomes. Runtime and command-line failures use `10` or greater.

## Pipeline commands

- `0`: the command completed and no recommendation is being reported. Planning and partial `--through` runs also return `0` when successful. A complete run whose only validated swaps cost more than the recorded model returns `0` too: those families show `recommend (report only)`, the result sets `reportOnlyExists` to true and `recommendationExists` to false, and `apply` does not open a pull request for them.
- `1`: a complete `init` or `report` found an actionable recommendation.
- `2`: the run needs input at a resumable boundary, such as missing traces, a cancelled trace prompt, provider configuration, required confirmation configuration, or a plan's usage limit (rerun after it resets).
- `3`: the cost budget was reached at a resumable boundary.
- `10` or greater: command-line or runtime failure.

## Apply

- `0`: changes were applied, or a dry run was clean.
- `1`: the change was refused by a machine gate, including `candidate_costs_more` for a report-only result (see [GitHub](github.md)).
- `2`: no completed run in the store (for example `stage_not_completed`); the JSON error on standard error names the remedy.
- `10` or greater: runtime failure.

See [GitHub](github.md) for tokens, reviewers and refusal codes.

## Rollback

- `0`: the rollback pull request was opened, or already exists.
- `1`: the rollback was refused by a machine gate.
- `10` or greater: runtime failure.

## Drift

- `0`: the drift check completed.
- `2`: `--traces` is missing.
- `10` or greater: runtime failure.

## Watch

- `0`: no action was required.
- `1`: review or continuous-integration actions were taken.
- `2`: another watcher holds the lock, or the store has no completed run. A held lock prints a result with `"status":"lock_held"` on standard output; a missing run prints an error such as `stage_not_completed` on standard error and nothing on standard output.
- `10` or greater: runtime failure.

Use `--output json` for one result object or `--output jsonl` for stage events followed by the result. Errors use the selected machine-readable mode on standard error. See [Commands](commands.md) for command-specific options.

## Error codes

- `active_corpus_usage_unavailable` (exit `2`): publish a corpus version built from traces that include token usage, then rerun. In reference cases, set `usage.prompt_tokens` and `usage.completion_tokens` on every line.
- `ambiguous_trace_format` (exit `2`): pass a trace file that unambiguously matches one supported format.
- `budget_cap_refusal` (exit `3`): the run reached the cost boundary; raise `--max-cost-usd` to the cap named in the remedy and rerun.
- `coverage_gate_failed` (exit `2`): add matcher coverage for the listed AI dependency surfaces, or pass `--matchers <file>` with declarative matchers that close them.
- `empty_traces_directory` (exit `2`): point `--traces` at a directory containing `.json`, `.jsonl` or `.jsonl.zst` trace files, or at a single trace file.
- `git_repository_has_no_commits` (exit `2`): create the first commit, then rerun the command.
- `invalid_catalog_reference` (exit `2`): pass `--catalog-reference` an http(s) URL or a readable file that returns an OpenAI-compatible `/models` document, or remove it, then rerun.
- `invalid_matchers_file` (exit `2`): fix the listed matcher definitions in the `--matchers` file and rerun.
- `invalid_modeb_config` (exit `2`): fix the named field in the `--modeb-config` file and rerun.
- `invalid_option` (exit `2`): correct the option and rerun; use `rightmodeler <command> --help` for accepted values.
- `invalid_policy_file` (exit `2`): fix the named field in the `--policy` file and rerun; `qualityFloor` must be greater than 0.8 and less than 1, `shortlistTop` a positive integer, `allowModels` and `denyModels` arrays of model ids.
- `invalid_pricing_file` (exit `2`): fix `--pricing-file` to map each model id to non-negative `input` and `output` USD per token and, optionally, a positive integer `maxOutputTokens`, then rerun.
- `judge_family_unknown` (exit `2`): the catalog's model ids name no vendor, so the built-in judge could share a vendor with the candidate or the recorded model; use a gateway whose ids carry their vendor (`vendor/model`), or grade with `--evaluator`.
- `missing_provider_configuration` (exit `2`): pass `--base-url <url>` and, if needed, `--api-key-env <environment-variable-name>` naming a populated variable.
- `missing_traces_path` (exit `2`): pass `--traces <path>` pointing to an existing trace file or directory. If your app does not record prompts and outputs, write reference cases instead (`rightmodeler docs reference-cases`).
- `mixed_trace_formats` (exit `2`): split the directory so every file uses the same trace format, or pass one file with `--traces`.
- `modeb_cloud_unavailable` (exit `2`): install the optional sandbox SDK and set its credentials, or set `"backend": "docker"` in the `--modeb-config` file, then rerun.
- `named_candidates_ineligible` (exit `2`): none of the models named with `--candidate` can be tried at any call site, and the message gives each one's reason; name models that support what each call site needs, or remove `--candidate` to use the automatic shortlist.
- `no_neutral_judge` (exit `2`): the catalog has no priced model from a vendor other than both the candidate's and the recorded model's, which the built-in judge needs; list or price one (a multi-vendor gateway, `--catalog-reference` or `--pricing-file`), run the judge through another vendor's CLI with `--judge-route`, or grade with `--evaluator`.
- `no_priced_candidates` (exit `2`): point `--base-url` at a catalog that publishes per-token pricing, pass `--catalog-reference <url>`, expose priced LiteLLM `GET /model/info`, or pass `--pricing-file <path>`, then rerun.
- `no_recent_candidates` (exit `2`): no model cheaper than a recorded model (with `--include-newer`, no model cheaper than it or released after it) was released inside the release window; pass an earlier `--released-since` (a date such as `2026-01-01`, or a number of days such as `365d`), name the models to try with `--candidate <id>`, or, if the catalog's release dates are placeholders, pass `--catalog-reference <url>` with a model list that publishes real ones.
- `no_replayable_call_sites` (exit `2`): point `--repo` at a service with plain text completions, or add a matcher for a text call site, then rerun.
- `not_git_repository` (exit `2`): run the command again from a Git repository with at least one commit. The same code reports a `git` that is not installed or not on `PATH`, and a repository Git refuses because another account owns its folder; the message says which, and the remedy names the fix, such as the `git config --global --add safe.directory` command Git printed.
- `plan_cli_unavailable` (exit `2`): the CLI a plan route runs is missing, older than the verified version, or changed an output shape, or `CI` is set; install or update it (`claude update`, or `npm install -g @openai/codex@latest` for `codex`), unset `CI` on your own machine, or use an API route with `--base-url`.
- `plan_login_required` (exit `2`): sign the CLI in to your plan (`claude auth login`, or `codex login` with ChatGPT) and remove any API key setting it would use, or use an API route with `--base-url`; finished calls are kept.
- `plan_usage_limit` (exit `2`): a plan you are signed in to reached its usage limit; rerun the same command after the reset time in the message, and completed replay and judge calls are kept and not repeated; or choose a route that does not use this plan with `--route` or `--judge-route`.
- `release_dates_unavailable` (exit `2`): the provider catalog gives its priced models fewer than two distinct release dates, so `--released-since`, `--released-until` and `--include-newer` cannot be applied; pass `--catalog-reference <url>` with a model list that publishes release dates, name the models to try with `--candidate <id>`, or remove those options.
- `stage_not_completed` (exit `2`): run `rightmodeler init --through <stage>` first, then rerun the command.
- `unknown_candidate` (exit `2`): a `--candidate` is not in the provider catalog, or matches more than one catalog model; pass each `--candidate` as the provider's `/models` list spells it (`vendor/model`), then rerun.
- `unusable_trace_input` (exit `2`): the selected discovered trace could not be adapted; rerun and choose a different trace file.
- `usage_error` (exit `10`): the command line is invalid; `message` carries the parser text.

## Candidate selection warnings

These arrive as `warning` events before any model call and do not change the exit code.

- `release_window_skipped`: the catalog's priced models carry fewer than two distinct release dates, so the default release window is not applied and candidates are ranked by price.
- `shortlist_no_recent_candidates`: the release window left a family no cheaper model (with `--include-newer`, no cheaper or newer model) at any of its call sites; the message counts the models it left out.
- `shortlist_candidate_left_out`: a model named with `--candidate` cannot be tried in a family, with the reason.
- `newer_release_date_unknown`: the catalog gives a family's recorded model no release date, so `--include-newer` adds no models there.
- `report_only_candidate`: a candidate costs more than the recorded model in a family, with both list prices; it is replayed, judged and reported, and rightmodeler does not open a pull request for it.
- `scanned_model_not_in_catalog`: the model written at a call site (for example the key in `modelFor("router")`) is not in the provider catalog, and every recorded case of the family at that call site ran one model that is, so that model is used as the current model. `apply` refuses to edit such a call with `model_outside_call`.
