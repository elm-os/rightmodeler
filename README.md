# rightmodeler

[![License: MIT](https://img.shields.io/badge/License-MIT-black.svg)](LICENSE)

Cheaper or newer model swaps for production AI, validated on your own traces and opened as draft PRs.

We think the biggest bottleneck in maintaining software is the human in the loop: not the
judgment, the work. In a production AI system a new model ships every few weeks, and each
one restarts the same manual job: notice it, pull real traces, build a replay, grade the
outputs, write it up so it survives review, migrate, and do it again. rightmodeler takes
the work out of the loop, not the judgment; today, the final yes stays yours. The usual
shortcuts, such as blind swaps or general benchmarks, do not hold up. What holds up is
one pinned model per step, validated on your own traces and changed through code review.
We start with validation because autonomy is earned with evidence: the direction
is production AI that maintains and optimizes itself inside the policy you set, reached
one validated change at a time. The [manifesto](https://www.rightmodeler.com/manifesto)
makes the full argument.

rightmodeler is a validation framework for model swaps. It reads the model calls your app
already recorded, replays the recorded steps on cheaper or newer candidate models from
your provider's live catalog, and has a judge from a different vendor, or your own
evaluator, grade every answer against the output you accepted. Replay sends recorded text
conversations: cases whose conversation carries tool calls, tool definitions or non-text
parts are left out of the replay sample today, and the run says how many. It abstains
when the evidence is thin. By default it tries only models that cost less than the
current one; models you name with `--candidate` are tested at any price, and
`--include-newer` adds newer models at any price. A candidate that costs more than the
current model at list price is report only: the report shows its evidence, and `apply`
does not open a pull request for it. When a swap clears every release gate and does not
cost more, `rightmodeler apply` opens a draft pull request that changes only model
identifiers, with the evidence attached, for you to review and merge.

It runs offline beside your app, on your machine or in CI, never in your app's request
path. It is open source under the MIT license, with no rightmodeler account, no
rightmodeler server and no telemetry. The [self-hosted agent](#self-hosted-agent) runs the
maintenance loop on a schedule. [Crucible](https://github.com/elm-os/crucible) adds open-source,
self-hosted observability and analytics for AI agents and MCP servers, and rightmodeler
replays its traces to validate cheaper or newer models.

> [!IMPORTANT]
> **`RIGHTMODELER_API_KEY` is not a rightmodeler key.** rightmodeler has no accounts
> and issues no keys. `RIGHTMODELER_API_KEY` is only the default _name_ of the
> environment variable the CLI reads **your model provider's key** from: the key for
> the OpenAI-compatible endpoint you pass with `--base-url`. If your key already lives
> in another variable, name it with `--api-key-env`, for example
> `--api-key-env OPENROUTER_API_KEY`. Only `estimate`, replay and Mode B confirmation
> call your provider, so every stage before replay runs without a key.

## What you need

| You need                                            | Details                                                                                                                                                                       |
| --------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Node.js 24 or newer                                 | Run `npx rightmodeler`, or install it with `npm install -g rightmodeler`.                                                                                                     |
| Your app's Git repository, with at least one commit | It is scanned for model call sites. Run from it or pass `--repo <dir>`. The `git` command must be on `PATH`.                                                                  |
| Traces of your app's model calls                    | With token usage on each call. See [Traces](#traces).                                                                                                                         |
| A way to call models                                | An OpenAI-compatible endpoint with a priced model catalog, or the `claude` or `codex` CLI signed in on this machine. See [Two ways to call models](#two-ways-to-call-models). |
| That endpoint's key in an environment variable      | `RIGHTMODELER_API_KEY` by default, or any variable you name with `--api-key-env`.                                                                                             |
| A GitHub token (optional)                           | Only for the pull-request commands. See [From verdict to pull request](#from-verdict-to-pull-request).                                                                        |
| Docker with a running daemon (optional)             | Only for [Mode B confirmation](#mode-b-confirmation) on its default backend. On Windows, Docker Desktop running Linux containers.                                             |

## Quick start

Run these from your app's repository. First add `.rightmodeler/` to its `.gitignore`,
because the store the CLI keeps there holds content from your traces. The provider
here is OpenRouter, as an example; any endpoint that meets
[the endpoint contract](#the-endpoint) works the same way.

```bash
# 1. Preview the pipeline stages. Free: needs no traces or key and writes nothing.
npx rightmodeler init --plan

# 2. Run the local stages: scan your code for model call sites, read and scrub the
#    traces, and build the replay cases. Free: no provider call, no key.
npx rightmodeler init --through shortlist --traces ./traces.jsonl
#    Then preview each family's cases (a family is the calls that do one job) and
#    any abstention already known before replay.
npx rightmodeler init --plan

# 3. Export YOUR model provider's key.
export OPENROUTER_API_KEY=...

# 4. Project the worst-case spend. Reads the provider's /models catalog with the key
#    from step 3; calls no model and costs nothing.
npx rightmodeler estimate --traces ./traces.jsonl \
  --base-url https://openrouter.ai/api/v1 --api-key-env OPENROUTER_API_KEY

# 5. Run the full pipeline. This spends money: it replays your recorded calls on
#    cheaper candidates and pays the judge model to grade every answer. Set
#    --max-cost-usd from the projected cost that step 4 printed; the run stops
#    before any call the cap cannot cover.
npx rightmodeler init --traces ./traces.jsonl \
  --base-url https://openrouter.ai/api/v1 --api-key-env OPENROUTER_API_KEY \
  --max-cost-usd 25

# 6. Read the verdicts. Free.
cat .rightmodeler/project/reports/report.md
```

On Windows, rightmodeler runs natively, without WSL, from PowerShell, the Command
Prompt or Git Bash, with Git for Windows installed. Put each command on one line,
set the key with `$env:OPENROUTER_API_KEY = "..."` in PowerShell, and read the
report with `Get-Content`. If Windows PowerShell 5.1 blocks `npx`, run `npx.cmd`,
or `rightmodeler.cmd` after a global install. See
[Windows](harness/packages/rightmodeler/docs/getting-started.md#windows) for the rest.

Without `--max-cost-usd` a run is uncapped. Every run resumes from its checkpoints:
when one stops for a missing input or the spend cap, fix what the message names, or
raise the cap, and rerun the same command; do not delete `.rightmodeler/` to restart.

## Two ways to call models

Replay and the judge call models in one of two ways. Run in a terminal, `init` and
`estimate` ask which before anything else, print the equivalent flags and remember
the answer for the repository.

- **An API key** for an OpenAI-compatible endpoint, as [The key](#the-key) and
  [The endpoint](#the-endpoint) describe. It is the only way in CI and for Mode B
  confirmation.
- **A plan you already have**, through the `claude` or `codex` CLI signed in on this
  machine (`--route claude-login` or `--route codex-login`). rightmodeler runs your own
  installed CLI under the login it already holds, never reads that login, and keeps
  API key variables away from it. The calls use your plan's usage limits, and your
  recorded prompts go to that vendor under your plan's data settings.

The judge must come from a vendor other than the models it grades, so a plan route
always names its judge route too, such as `--route codex-login --judge-route
claude-login`. `npx rightmodeler docs model-routes` covers both ways, what a plan
route measures and its limits.

## The key

Every replay and judge call goes straight to the endpoint you pass with `--base-url`,
with no rightmodeler server in between, and the key goes only to that host (on a cloud
Mode B backend, by way of the sandbox platform's egress firewall). The CLI never takes
the key as an argument, prompts for it or loads a `.env` file. For a gateway, use the
key the gateway asks for.

```bash
export RIGHTMODELER_API_KEY=...   # your provider's key, in the default variable
npx rightmodeler init --traces ./traces.jsonl \
  --base-url https://openrouter.ai/api/v1 --max-cost-usd 25

# Or keep the variable you already have and name it.
npx rightmodeler init --traces ./traces.jsonl --base-url https://openrouter.ai/api/v1 \
  --api-key-env OPENROUTER_API_KEY --max-cost-usd 25
```

## The endpoint

Any model provider or gateway works when it meets this contract:

- **`--base-url`** is its OpenAI-compatible root, usually ending in `/v1`. rightmodeler
  reads `GET <base-url>/models` and sends `POST <base-url>/chat/completions`.
- **The catalog** lists the model your traces recorded (a bare `gpt-4o-mini` also
  matches `openai/gpt-4o-mini`, unless two vendors list it), prices the text models to
  try as candidates (by default cheaper ones released in the last 90 days, newer ones at
  any price with `--include-newer`, or the ones you name with `--candidate <id>`), and
  prices a judge model from a vendor other than both
  the current model's and the candidate's. When your own evaluator grades the replays,
  the judge serves only as its fallback and for Mode B confirmation.
- **A catalog without prices** takes `--catalog-reference <url-or-path>`, a priced
  upstream list fetched without your key, or your own `--pricing-file <path>`.

Two endpoints whose catalogs are priced, as examples:

| Example                                                                          | `--base-url`                      | `--api-key-env`      |
| -------------------------------------------------------------------------------- | --------------------------------- | -------------------- |
| [OpenRouter](https://www.rightmodeler.com/integrations/openrouter)               | `https://openrouter.ai/api/v1`    | `OPENROUTER_API_KEY` |
| [Vercel AI Gateway](https://www.rightmodeler.com/integrations/vercel-ai-gateway) | `https://ai-gateway.vercel.sh/v1` | `AI_GATEWAY_API_KEY` |

When a provider or gateway has a page on the
[integrations hub](https://www.rightmodeler.com/integrations), that page gives its
exact flags, such as its `--catalog-reference` and `--header` values; any other
endpoint follows the contract above. `npx rightmodeler docs getting-started` covers
every pricing source, and `npx rightmodeler docs gateways` what a gateway route needs.

## Traces

rightmodeler reads the traces your stack already records, such as OpenTelemetry GenAI
spans, exports from tracing and evaluation platforms, gateway request logs and
coding-agent sessions. It detects the format from the content, and every replayed call
needs its recorded token usage. A gateway whose request logs hold no prompts, such as
Vercel AI Gateway's per Vercel's docs, is not a trace source: pass the telemetry your
app recorded instead.

- `--traces <path>` takes a file or a directory. Every trace file in a directory must
  use the same format.
- Without `--traces`, `init` and `estimate` look for trace files in the repository and
  in your local coding-agent sessions for it. In a terminal they let you pick one,
  `--yes` takes the newest, and otherwise they stop and ask for `--traces`. A rerun
  reuses the trace already read.
- `npx rightmodeler docs getting-started` lists the trace sources the installed
  version reads, and each source's page on the
  [integrations hub](https://www.rightmodeler.com/integrations) shows how to get its
  traces onto disk. If your app records none yet, the
  [OpenAI SDK page](https://www.rightmodeler.com/integrations/openai-sdk) shows a
  JSONL log you can write yourself.
- If your app does not record prompts, write reference cases: test inputs run through
  your own prompt builders, each with an output your team accepts, in that JSONL shape.
  A verdict on them measures agreement with the outputs in that file.
  `npx rightmodeler docs reference-cases` covers the format and how many cases to write.

## What you get

Everything is written inside the analyzed repository, or under `--store <dir>`:

```text
.rightmodeler/
├── project/reports/report.md   # the report you read
└── .rightmodeler-store/        # versioned checkpoints and evidence; read it through the CLI
```

rightmodeler groups the traced calls into families, the calls that do one job such as
summarizing an article. `report.md` has one row per family and the evidence behind
each decision, which is one of:

| Decision                  | Meaning                                                                                                                                          |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `recommend`               | The candidate cleared every release gate on held-out cases, and needed no confirmation or passed it. `apply` acts on these.                      |
| `recommend (report only)` | The candidate cleared every release gate but costs more than the recorded model at list price. `apply` does not open a pull request for it.      |
| `recommend (gated)`       | The verdict favored the swap, but held-out selection or a release gate failed.                                                                   |
| `recommend (unconfirmed)` | The step feeds a later model-written step, so the swap waits for [Mode B confirmation](#mode-b-confirmation).                                    |
| `reject`                  | [Mode B confirmation](#mode-b-confirmation) traced a downstream failure to the swap.                                                             |
| `abstain`                 | The evidence is too thin or unusable. The report names the reason.                                                                               |
| `inconclusive`            | The evidence is complete, but the candidate's worst-case quality falls short of the quality floor, so the swap does not clear the release gates. |

For scripts, `--output json` or `jsonl` ends with one result object holding the
verdicts and the report path, `npx rightmodeler report --output json` prints the full
report and `npx rightmodeler status` summarizes the store. Exit code 1 from `init` or
`report` means an actionable recommendation and is a success, 2 means the run needs
input and 3 that it hit the spend cap. A run whose only recommendations are report only
exits 0, and its result sets `reportOnlyExists`; `npx rightmodeler docs exit-codes` has the rest.

## What leaves your machine

- **Local stages, `report` and `status`:** nothing. Email addresses and phone numbers
  are redacted before the replay cases are built.
- **`estimate`:** reads your endpoint's model catalog and prices with your key, and any
  `--catalog-reference` list without it; on a plan route, the CLI's own model list and
  a public price list read without a key. No model is called.
- **Replay and Mode B confirmation:** the scrubbed recorded conversations, and the
  judge's inputs (the task, the recorded output and the candidate's; for a candidate
  that costs more, the recorded request too), go to your endpoint, or on a plan route to that vendor through its CLI. During Mode B, your
  app's model calls go there too, and its other calls go wherever your app sends them.
- **Feedback through the coding-agent skill:** nothing unless you say yes. The agent
  first shows you the exact text it would send to rightmodeler.com, which the skill
  limits to what happened, the agent's name, the CLI version, the command, the exit
  code and the error code, plus a reply address if you give one.
- **Anything else:** only a service that a command, flag or config file you pass
  names, such as an external evaluator, `corpus import` or `export`, a cloud Mode B
  backend, or GitHub for the pull-request commands.

## From verdict to pull request

```bash
# A GitHub token in any variable. The GitHub CLI's token works.
export GITHUB_TOKEN="$(gh auth token)"

# Run every gate and read GitHub, but write nothing.
npx rightmodeler apply --owner <owner> --github-token-env GITHUB_TOKEN --dry-run

# Open the draft pull request.
npx rightmodeler apply --owner <owner> --github-token-env GITHUB_TOKEN

# One reconcile pass over the open pull request. Run it on a schedule.
npx rightmodeler watch --owner <owner> --pr <number> --github-token-env GITHUB_TOKEN

# Open a draft pull request that restores the files a merged swap changed.
npx rightmodeler rollback --owner <owner> --pr <number> --github-token-env GITHUB_TOKEN
```

- `apply` opens a draft pull request that changes model identifiers only, with the
  evidence for each swap in its body. rightmodeler never merges: a person reviews and
  merges. It leaves out a family shown as `recommend (report only)`, and refuses with
  `candidate_costs_more` when every recommended family is report only; edit that model
  identifier by hand.
- These commands act on `<owner>/<name>` on GitHub, where `<name>` defaults to this
  directory's name; pass `--github-repo <name>` when it differs.
  `npx rightmodeler docs github` covers the tokens, preconditions and refusals.

## Automate it

CI runs the same `init` without a terminal: pass `--traces`, `--base-url`,
`--api-key-env` and `--max-cost-usd`, keep the provider key in the CI system's
secrets, and protect a `.rightmodeler/` kept between runs like the traces themselves.
`npx rightmodeler docs github-actions` prints a ready GitHub Actions workflow pinned to
the installed version, and the integrations hub has a page for each CI recipe.

## Mode B confirmation

A swap whose output feeds a later model-written step can break that step even when its
own answers pass. Such a family stays `recommend (unconfirmed)`, and `apply` skips it,
until Mode B confirms it: it runs your app on recorded cases in a sandbox (a
Docker container by default) with the candidate model in place and judges the final
output. Pass `--modeb-config <file.json>`; your real key never enters the sandbox. The
sandbox has ordinary network access, so point your app's tools at test fixtures, not
production services. `npx rightmodeler docs modeb` prints the config, the runtime
contract and its backends.

## Docs

- `npx rightmodeler --help` lists every command, and `npx rightmodeler <command> --help`
  lists its options, such as a release policy, custom headers and your own evaluator
  in place of the judge; `npx rightmodeler docs evaluators` covers the evaluators.
- `npx rightmodeler docs` lists the guides packaged with the installed version, and
  `npx rightmodeler docs <topic>` prints one, for example
  `npx rightmodeler docs getting-started`. The same guides are in
  [harness/packages/rightmodeler/docs](harness/packages/rightmodeler/docs/).
- The [integrations hub](https://www.rightmodeler.com/integrations) has a page for each
  integration with its setup commands and limits, and
  [rightmodeler.com](https://www.rightmodeler.com) has guides and comparisons.

## Use it from a coding agent

```bash
npx skills add elm-os/rightmodeler --skill rightmodeler
```

Then invoke `rightmodeler` in your coding agent. The skill is a runbook over the same
CLI: it asks for what it does not know (the repository, the trace path, the base URL,
the name of the variable that holds your key and the spend cap), runs the pipeline,
presents each family's verdict and opens the pull request. It never asks for the key's
value and never merges. Every command checks the installed copies of the skill, and
one that predates the CLI gives a `skill_outdated` warning: rerun the install command
above, with `--global` for a copy in your home folder.

## Self-hosted agent

[rightmodeler agent](harness/apps/agent/README.md), in this repository, is the
maintenance loop on a schedule, built on the same CLI. It runs a weekly catalog and price
check that flags cheaper new or repriced models, a daily drift check on new traces whose
proposals a person approves, and one regression replay for each merged swap set, and it
follows up on swap pull requests as review and CI report back. On your word it replays a
new candidate; once a replay clears every gate, it opens the draft pull request with the
evidence attached, unless the candidate costs more, which it only reports. It never merges and carries no merge capability. Collaborators can also
hand it work by mentioning its GitHub App.

A person sets the policy (the quality floor, which models are allowed, an optional spend
cap), gives the word before a new candidate replays, and decides whether each draft pull
request merges. A watch pass can close a swap pull request whose CI failure repeats, and
each merged swap set gets its one regression replay without a fresh word. Rolling back is
one `rightmodeler rollback` command, run by a person, that opens the pull request
restoring the exact pre-swap files.

The agent is self-hosted today; the hosted version has a
[waitlist](https://www.rightmodeler.com/agent). It is not on npm: build it from a clone
and run it on one long-lived host, as its README describes.

## Contributing

Contributions are welcome. [CONTRIBUTING.md](.github/CONTRIBUTING.md) covers the
setup, the workspace layout, the commands and the pull request conventions. The
canonical skill source lives in `skills/rightmodeler`; do not edit the generated copies
under `.agents/skills/` or `.claude/skills/`.

A new integration needs no edit to this README. Its page data under
`apps/web/src/content/integrations/data` builds its page on the integrations hub, and
the packaged doc for its kind under `harness/packages/rightmodeler/docs/` covers it in
the CLI. CONTRIBUTING.md lists the steps.

To report a security issue, follow [SECURITY.md](.github/SECURITY.md) rather than
opening a public issue. Participation is governed by our
[Code of Conduct](.github/CODE_OF_CONDUCT.md).

## License

MIT. See [LICENSE](LICENSE).
