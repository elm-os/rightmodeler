# Commands

This file is generated from the CLI definitions. Run `pnpm docs:generate` after changing a command.

See [Getting started](getting-started.md) for the shortest complete workflow and [Exit codes](exit-codes.md) for automation behavior.

## `rightmodeler`

```text
Usage: rightmodeler [options] [command]

Validate swaps to cheaper or newer models on your own traces.

Options:
  -V, --version        output the version number
  --repo <dir>         repository to analyze (default: current directory)
  --store <dir>        store directory
  --output <mode>      output mode (choices: "human", "json", "jsonl", default:
                       "human")
  -h, --help           display help for command

Commands:
  init [options]       run the resumable Phase A pipeline
  estimate [options]   project replay spend before paid model calls
  scan [options]       run through the scan stage
  ingest [options]     run through the ingest stage
  reconcile [options]  run through the reconcile stage
  scrub [options]      run through the scrub stage
  shortlist [options]  run through the shortlist stage
  replay [options]     run through the replay stage
  aggregate [options]  run through the aggregate stage
  confirm [options]    run through the confirm stage
  corpus [options]     build or import the replay corpus
  export [options]     export trials and verdicts to an evaluation provider
  audit                manage the reference audit
  apply [options]      open a draft pull request for validated model swaps
  rollback [options]   open a draft pull request restoring a prior model swap
  drift [options]      detect drift against the active replay corpus
  watch [options]      reconcile one open model-swap pull request
  report [options]     write report.md and report.json
  status [options]     summarize the current store
  docs [name]          print documentation packaged with this CLI
  help [command]       display help for command
```

## `rightmodeler init`

```text
Usage: rightmodeler init [options]

run the resumable Phase A pipeline

Options:
  --traces <path>                     trace input file or directory
  --matchers <path>                   declarative matcher definitions JSON file
  --include-free                      include zero-priced models in candidate
                                      shortlists
  --include-newer                     also shortlist models released after the
                                      recorded model, at any price; one that
                                      costs more is report only and never opened
                                      as a pull request
  --released-since <date-or-days>     shortlist only models released on or after
                                      this UTC date (YYYY-MM-DD) or this many
                                      days before the shortlist is planned
                                      (180d); 90d when omitted
  --released-until <date>             shortlist only models released on or
                                      before this UTC date (YYYY-MM-DD); alone,
                                      it ends a 90-day window
  --candidate <id>                    replay this catalog model instead of the
                                      automatic shortlist, at any price or
                                      release date, in each family where it fits
                                      every call site; one that costs more than
                                      the recorded model is report only
                                      (repeatable)
  --modeb-config <path>               versioned Mode B runtime configuration
                                      JSON file
  --base-url <url>                    OpenAI-compatible provider base URL
  --api-key-env <name>                environment variable containing the
                                      provider API key
  --route <kind>                      where candidate replays run: api (the
                                      --base-url endpoint), claude-login or
                                      codex-login (the claude or codex CLI
                                      signed in on this machine); a plan route
                                      needs --judge-route (choices: "api",
                                      "claude-login", "codex-login")
  --judge-route <kind>                where the built-in judge runs: api,
                                      claude-login or codex-login; use a vendor
                                      other than the candidates' (choices:
                                      "api", "claude-login", "codex-login")
  --max-cost-usd <amount>             optional hard spend cap in USD; omit to
                                      run uncapped so every case and judge cell
                                      completes
  --max-concurrency <n>               maximum concurrent provider requests
  --pricing-file <path>               JSON map from model id to per-token input
                                      and output USD, for catalogs without
                                      pricing
  --header <header>                   extra HTTP header for every provider
                                      request, as 'name: value' (repeatable)
  --catalog-reference <url-or-path>   upstream /models URL or file that fills
                                      pricing, context and capabilities the
                                      provider catalog lacks, and supplies
                                      release dates
  --policy <path>                     release policy JSON file: quality floor,
                                      shortlist size, model allow and deny lists
  --evaluator <provider>              external evaluator provider (choices:
                                      "braintrust", "langfuse", "langsmith",
                                      "promptfoo")
  --evaluator-base-url <url>          external evaluator API base URL
  --evaluator-api-key-env <name>      environment variable containing the
                                      evaluator API key
  --evaluator-public-key-env <name>   environment variable containing the
                                      Langfuse public key
  --evaluator-project-id <id>         Braintrust project or LangSmith dataset
                                      identifier
  --evaluator-command <path>          promptfoo executable path or command
  --evaluator-config <path>           promptfoo assertions configuration file
  --evaluator-scorer <name>           external evaluator scorer name
                                      (repeatable)
  --evaluator-gate-metric <name>      scorer metric used for release gates
  --evaluator-gate-threshold <value>  fallback pass threshold when the evaluator
                                      omits a pass decision
  --plan                              print stage states without executing
  --through <stage>                   stop after this stage (choices: "scan",
                                      "ingest", "reconcile", "scrub", "corpus",
                                      "audit-sample", "shortlist", "replay",
                                      "aggregate", "confirm", "report")
  --code-graph <path>                 Graphify graph.json for static code
                                      context in the report; never evidence
  --yes                               accept the newest discovered trace and the
                                      saved model route without prompting
  -h, --help                          display help for command
```

## `rightmodeler estimate`

```text
Usage: rightmodeler estimate [options]

project replay spend before paid model calls

Options:
  --traces <path>                     trace input file or directory
  --matchers <path>                   declarative matcher definitions JSON file
  --include-free                      include zero-priced models in candidate
                                      shortlists
  --include-newer                     also shortlist models released after the
                                      recorded model, at any price; one that
                                      costs more is report only and never opened
                                      as a pull request
  --released-since <date-or-days>     shortlist only models released on or after
                                      this UTC date (YYYY-MM-DD) or this many
                                      days before the shortlist is planned
                                      (180d); 90d when omitted
  --released-until <date>             shortlist only models released on or
                                      before this UTC date (YYYY-MM-DD); alone,
                                      it ends a 90-day window
  --candidate <id>                    replay this catalog model instead of the
                                      automatic shortlist, at any price or
                                      release date, in each family where it fits
                                      every call site; one that costs more than
                                      the recorded model is report only
                                      (repeatable)
  --modeb-config <path>               versioned Mode B runtime configuration
                                      JSON file
  --base-url <url>                    OpenAI-compatible provider base URL
  --api-key-env <name>                environment variable containing the
                                      provider API key
  --route <kind>                      where candidate replays run: api (the
                                      --base-url endpoint), claude-login or
                                      codex-login (the claude or codex CLI
                                      signed in on this machine); a plan route
                                      needs --judge-route (choices: "api",
                                      "claude-login", "codex-login")
  --judge-route <kind>                where the built-in judge runs: api,
                                      claude-login or codex-login; use a vendor
                                      other than the candidates' (choices:
                                      "api", "claude-login", "codex-login")
  --max-cost-usd <amount>             optional hard spend cap in USD; omit to
                                      run uncapped so every case and judge cell
                                      completes
  --max-concurrency <n>               maximum concurrent provider requests
  --pricing-file <path>               JSON map from model id to per-token input
                                      and output USD, for catalogs without
                                      pricing
  --header <header>                   extra HTTP header for every provider
                                      request, as 'name: value' (repeatable)
  --catalog-reference <url-or-path>   upstream /models URL or file that fills
                                      pricing, context and capabilities the
                                      provider catalog lacks, and supplies
                                      release dates
  --policy <path>                     release policy JSON file: quality floor,
                                      shortlist size, model allow and deny lists
  --evaluator <provider>              external evaluator provider (choices:
                                      "braintrust", "langfuse", "langsmith",
                                      "promptfoo")
  --evaluator-base-url <url>          external evaluator API base URL
  --evaluator-api-key-env <name>      environment variable containing the
                                      evaluator API key
  --evaluator-public-key-env <name>   environment variable containing the
                                      Langfuse public key
  --evaluator-project-id <id>         Braintrust project or LangSmith dataset
                                      identifier
  --evaluator-command <path>          promptfoo executable path or command
  --evaluator-config <path>           promptfoo assertions configuration file
  --evaluator-scorer <name>           external evaluator scorer name
                                      (repeatable)
  --evaluator-gate-metric <name>      scorer metric used for release gates
  --evaluator-gate-threshold <value>  fallback pass threshold when the evaluator
                                      omits a pass decision
  --yes                               accept the newest discovered trace and the
                                      saved model route without prompting
  --approved-run <digest>             scope projection to one merged approved
                                      swap
  -h, --help                          display help for command
```

## `rightmodeler scan`

```text
Usage: rightmodeler scan [options]

run through the scan stage

Options:
  --traces <path>                  trace input file or directory
  --matchers <path>                declarative matcher definitions JSON file
  --include-free                   include zero-priced models in candidate
                                   shortlists
  --include-newer                  also shortlist models released after the
                                   recorded model, at any price; one that costs
                                   more is report only and never opened as a
                                   pull request
  --released-since <date-or-days>  shortlist only models released on or after
                                   this UTC date (YYYY-MM-DD) or this many days
                                   before the shortlist is planned (180d); 90d
                                   when omitted
  --released-until <date>          shortlist only models released on or before
                                   this UTC date (YYYY-MM-DD); alone, it ends a
                                   90-day window
  --candidate <id>                 replay this catalog model instead of the
                                   automatic shortlist, at any price or release
                                   date, in each family where it fits every call
                                   site; one that costs more than the recorded
                                   model is report only (repeatable)
  --modeb-config <path>            versioned Mode B runtime configuration JSON
                                   file
  -h, --help                       display help for command
```

## `rightmodeler ingest`

```text
Usage: rightmodeler ingest [options]

run through the ingest stage

Options:
  --traces <path>                  trace input file or directory
  --matchers <path>                declarative matcher definitions JSON file
  --include-free                   include zero-priced models in candidate
                                   shortlists
  --include-newer                  also shortlist models released after the
                                   recorded model, at any price; one that costs
                                   more is report only and never opened as a
                                   pull request
  --released-since <date-or-days>  shortlist only models released on or after
                                   this UTC date (YYYY-MM-DD) or this many days
                                   before the shortlist is planned (180d); 90d
                                   when omitted
  --released-until <date>          shortlist only models released on or before
                                   this UTC date (YYYY-MM-DD); alone, it ends a
                                   90-day window
  --candidate <id>                 replay this catalog model instead of the
                                   automatic shortlist, at any price or release
                                   date, in each family where it fits every call
                                   site; one that costs more than the recorded
                                   model is report only (repeatable)
  --modeb-config <path>            versioned Mode B runtime configuration JSON
                                   file
  -h, --help                       display help for command
```

## `rightmodeler reconcile`

```text
Usage: rightmodeler reconcile [options]

run through the reconcile stage

Options:
  --traces <path>                  trace input file or directory
  --matchers <path>                declarative matcher definitions JSON file
  --include-free                   include zero-priced models in candidate
                                   shortlists
  --include-newer                  also shortlist models released after the
                                   recorded model, at any price; one that costs
                                   more is report only and never opened as a
                                   pull request
  --released-since <date-or-days>  shortlist only models released on or after
                                   this UTC date (YYYY-MM-DD) or this many days
                                   before the shortlist is planned (180d); 90d
                                   when omitted
  --released-until <date>          shortlist only models released on or before
                                   this UTC date (YYYY-MM-DD); alone, it ends a
                                   90-day window
  --candidate <id>                 replay this catalog model instead of the
                                   automatic shortlist, at any price or release
                                   date, in each family where it fits every call
                                   site; one that costs more than the recorded
                                   model is report only (repeatable)
  --modeb-config <path>            versioned Mode B runtime configuration JSON
                                   file
  -h, --help                       display help for command
```

## `rightmodeler scrub`

```text
Usage: rightmodeler scrub [options]

run through the scrub stage

Options:
  --traces <path>                  trace input file or directory
  --matchers <path>                declarative matcher definitions JSON file
  --include-free                   include zero-priced models in candidate
                                   shortlists
  --include-newer                  also shortlist models released after the
                                   recorded model, at any price; one that costs
                                   more is report only and never opened as a
                                   pull request
  --released-since <date-or-days>  shortlist only models released on or after
                                   this UTC date (YYYY-MM-DD) or this many days
                                   before the shortlist is planned (180d); 90d
                                   when omitted
  --released-until <date>          shortlist only models released on or before
                                   this UTC date (YYYY-MM-DD); alone, it ends a
                                   90-day window
  --candidate <id>                 replay this catalog model instead of the
                                   automatic shortlist, at any price or release
                                   date, in each family where it fits every call
                                   site; one that costs more than the recorded
                                   model is report only (repeatable)
  --modeb-config <path>            versioned Mode B runtime configuration JSON
                                   file
  -h, --help                       display help for command
```

## `rightmodeler shortlist`

```text
Usage: rightmodeler shortlist [options]

run through the shortlist stage

Options:
  --traces <path>                  trace input file or directory
  --matchers <path>                declarative matcher definitions JSON file
  --include-free                   include zero-priced models in candidate
                                   shortlists
  --include-newer                  also shortlist models released after the
                                   recorded model, at any price; one that costs
                                   more is report only and never opened as a
                                   pull request
  --released-since <date-or-days>  shortlist only models released on or after
                                   this UTC date (YYYY-MM-DD) or this many days
                                   before the shortlist is planned (180d); 90d
                                   when omitted
  --released-until <date>          shortlist only models released on or before
                                   this UTC date (YYYY-MM-DD); alone, it ends a
                                   90-day window
  --candidate <id>                 replay this catalog model instead of the
                                   automatic shortlist, at any price or release
                                   date, in each family where it fits every call
                                   site; one that costs more than the recorded
                                   model is report only (repeatable)
  --modeb-config <path>            versioned Mode B runtime configuration JSON
                                   file
  -h, --help                       display help for command
```

## `rightmodeler replay`

```text
Usage: rightmodeler replay [options]

run through the replay stage

Options:
  --traces <path>                     trace input file or directory
  --matchers <path>                   declarative matcher definitions JSON file
  --include-free                      include zero-priced models in candidate
                                      shortlists
  --include-newer                     also shortlist models released after the
                                      recorded model, at any price; one that
                                      costs more is report only and never opened
                                      as a pull request
  --released-since <date-or-days>     shortlist only models released on or after
                                      this UTC date (YYYY-MM-DD) or this many
                                      days before the shortlist is planned
                                      (180d); 90d when omitted
  --released-until <date>             shortlist only models released on or
                                      before this UTC date (YYYY-MM-DD); alone,
                                      it ends a 90-day window
  --candidate <id>                    replay this catalog model instead of the
                                      automatic shortlist, at any price or
                                      release date, in each family where it fits
                                      every call site; one that costs more than
                                      the recorded model is report only
                                      (repeatable)
  --modeb-config <path>               versioned Mode B runtime configuration
                                      JSON file
  --base-url <url>                    OpenAI-compatible provider base URL
  --api-key-env <name>                environment variable containing the
                                      provider API key
  --route <kind>                      where candidate replays run: api (the
                                      --base-url endpoint), claude-login or
                                      codex-login (the claude or codex CLI
                                      signed in on this machine); a plan route
                                      needs --judge-route (choices: "api",
                                      "claude-login", "codex-login")
  --judge-route <kind>                where the built-in judge runs: api,
                                      claude-login or codex-login; use a vendor
                                      other than the candidates' (choices:
                                      "api", "claude-login", "codex-login")
  --max-cost-usd <amount>             optional hard spend cap in USD; omit to
                                      run uncapped so every case and judge cell
                                      completes
  --max-concurrency <n>               maximum concurrent provider requests
  --pricing-file <path>               JSON map from model id to per-token input
                                      and output USD, for catalogs without
                                      pricing
  --header <header>                   extra HTTP header for every provider
                                      request, as 'name: value' (repeatable)
  --catalog-reference <url-or-path>   upstream /models URL or file that fills
                                      pricing, context and capabilities the
                                      provider catalog lacks, and supplies
                                      release dates
  --policy <path>                     release policy JSON file: quality floor,
                                      shortlist size, model allow and deny lists
  --evaluator <provider>              external evaluator provider (choices:
                                      "braintrust", "langfuse", "langsmith",
                                      "promptfoo")
  --evaluator-base-url <url>          external evaluator API base URL
  --evaluator-api-key-env <name>      environment variable containing the
                                      evaluator API key
  --evaluator-public-key-env <name>   environment variable containing the
                                      Langfuse public key
  --evaluator-project-id <id>         Braintrust project or LangSmith dataset
                                      identifier
  --evaluator-command <path>          promptfoo executable path or command
  --evaluator-config <path>           promptfoo assertions configuration file
  --evaluator-scorer <name>           external evaluator scorer name
                                      (repeatable)
  --evaluator-gate-metric <name>      scorer metric used for release gates
  --evaluator-gate-threshold <value>  fallback pass threshold when the evaluator
                                      omits a pass decision
  --detach                            enqueue replay and return its run
                                      identifier
  --approved-run <digest>             regression-test one merged approved swap
  -h, --help                          display help for command
```

## `rightmodeler aggregate`

```text
Usage: rightmodeler aggregate [options]

run through the aggregate stage

Options:
  --traces <path>                  trace input file or directory
  --matchers <path>                declarative matcher definitions JSON file
  --include-free                   include zero-priced models in candidate
                                   shortlists
  --include-newer                  also shortlist models released after the
                                   recorded model, at any price; one that costs
                                   more is report only and never opened as a
                                   pull request
  --released-since <date-or-days>  shortlist only models released on or after
                                   this UTC date (YYYY-MM-DD) or this many days
                                   before the shortlist is planned (180d); 90d
                                   when omitted
  --released-until <date>          shortlist only models released on or before
                                   this UTC date (YYYY-MM-DD); alone, it ends a
                                   90-day window
  --candidate <id>                 replay this catalog model instead of the
                                   automatic shortlist, at any price or release
                                   date, in each family where it fits every call
                                   site; one that costs more than the recorded
                                   model is report only (repeatable)
  --modeb-config <path>            versioned Mode B runtime configuration JSON
                                   file
  -h, --help                       display help for command
```

## `rightmodeler confirm`

```text
Usage: rightmodeler confirm [options]

run through the confirm stage

Options:
  --traces <path>                     trace input file or directory
  --matchers <path>                   declarative matcher definitions JSON file
  --include-free                      include zero-priced models in candidate
                                      shortlists
  --include-newer                     also shortlist models released after the
                                      recorded model, at any price; one that
                                      costs more is report only and never opened
                                      as a pull request
  --released-since <date-or-days>     shortlist only models released on or after
                                      this UTC date (YYYY-MM-DD) or this many
                                      days before the shortlist is planned
                                      (180d); 90d when omitted
  --released-until <date>             shortlist only models released on or
                                      before this UTC date (YYYY-MM-DD); alone,
                                      it ends a 90-day window
  --candidate <id>                    replay this catalog model instead of the
                                      automatic shortlist, at any price or
                                      release date, in each family where it fits
                                      every call site; one that costs more than
                                      the recorded model is report only
                                      (repeatable)
  --modeb-config <path>               versioned Mode B runtime configuration
                                      JSON file
  --base-url <url>                    OpenAI-compatible provider base URL
  --api-key-env <name>                environment variable containing the
                                      provider API key
  --route <kind>                      where candidate replays run: api (the
                                      --base-url endpoint), claude-login or
                                      codex-login (the claude or codex CLI
                                      signed in on this machine); a plan route
                                      needs --judge-route (choices: "api",
                                      "claude-login", "codex-login")
  --judge-route <kind>                where the built-in judge runs: api,
                                      claude-login or codex-login; use a vendor
                                      other than the candidates' (choices:
                                      "api", "claude-login", "codex-login")
  --max-cost-usd <amount>             optional hard spend cap in USD; omit to
                                      run uncapped so every case and judge cell
                                      completes
  --max-concurrency <n>               maximum concurrent provider requests
  --pricing-file <path>               JSON map from model id to per-token input
                                      and output USD, for catalogs without
                                      pricing
  --header <header>                   extra HTTP header for every provider
                                      request, as 'name: value' (repeatable)
  --catalog-reference <url-or-path>   upstream /models URL or file that fills
                                      pricing, context and capabilities the
                                      provider catalog lacks, and supplies
                                      release dates
  --policy <path>                     release policy JSON file: quality floor,
                                      shortlist size, model allow and deny lists
  --evaluator <provider>              external evaluator provider (choices:
                                      "braintrust", "langfuse", "langsmith",
                                      "promptfoo")
  --evaluator-base-url <url>          external evaluator API base URL
  --evaluator-api-key-env <name>      environment variable containing the
                                      evaluator API key
  --evaluator-public-key-env <name>   environment variable containing the
                                      Langfuse public key
  --evaluator-project-id <id>         Braintrust project or LangSmith dataset
                                      identifier
  --evaluator-command <path>          promptfoo executable path or command
  --evaluator-config <path>           promptfoo assertions configuration file
  --evaluator-scorer <name>           external evaluator scorer name
                                      (repeatable)
  --evaluator-gate-metric <name>      scorer metric used for release gates
  --evaluator-gate-threshold <value>  fallback pass threshold when the evaluator
                                      omits a pass decision
  -h, --help                          display help for command
```

## `rightmodeler corpus`

```text
Usage: rightmodeler corpus [options] [command]

build or import the replay corpus

Options:
  --traces <path>                  trace input file or directory
  --matchers <path>                declarative matcher definitions JSON file
  --include-free                   include zero-priced models in candidate
                                   shortlists
  --include-newer                  also shortlist models released after the
                                   recorded model, at any price; one that costs
                                   more is report only and never opened as a
                                   pull request
  --released-since <date-or-days>  shortlist only models released on or after
                                   this UTC date (YYYY-MM-DD) or this many days
                                   before the shortlist is planned (180d); 90d
                                   when omitted
  --released-until <date>          shortlist only models released on or before
                                   this UTC date (YYYY-MM-DD); alone, it ends a
                                   90-day window
  --candidate <id>                 replay this catalog model instead of the
                                   automatic shortlist, at any price or release
                                   date, in each family where it fits every call
                                   site; one that costs more than the recorded
                                   model is report only (repeatable)
  --modeb-config <path>            versioned Mode B runtime configuration JSON
                                   file
  -h, --help                       display help for command

Commands:
  import [options]                 import a curated provider dataset
```

## `rightmodeler corpus import`

```text
Usage: rightmodeler corpus import [options]

import a curated provider dataset

Options:
  --from <provider:dataset>  provider and dataset
  --base-url <url>           dataset provider API base URL
  --api-key-env <name>       environment variable containing the dataset
                             provider API key
  --public-key-env <name>    environment variable containing the Langfuse public
                             key
  -h, --help                 display help for command
```

## `rightmodeler export`

```text
Usage: rightmodeler export [options]

export trials and verdicts to an evaluation provider

Options:
  --to <provider>          result sink provider (choices: "braintrust",
                           "langfuse")
  --base-url <url>         result sink API base URL
  --api-key-env <name>     environment variable containing the result sink API
                           key
  --public-key-env <name>  environment variable containing the Langfuse public
                           key
  --project-id <id>        Braintrust project identifier
  --dataset-id <id>        Langfuse dataset identifier
  -h, --help               display help for command
```

## `rightmodeler audit`

```text
Usage: rightmodeler audit [options] [command]

manage the reference audit

Options:
  -h, --help          display help for command

Commands:
  sample [options]    write the audit worksheet without blocking
  tabulate [options]  tabulate a completed audit worksheet
  help [command]      display help for command
```

## `rightmodeler audit sample`

```text
Usage: rightmodeler audit sample [options]

write the audit worksheet without blocking

Options:
  --traces <path>                  trace input file or directory
  --matchers <path>                declarative matcher definitions JSON file
  --include-free                   include zero-priced models in candidate
                                   shortlists
  --include-newer                  also shortlist models released after the
                                   recorded model, at any price; one that costs
                                   more is report only and never opened as a
                                   pull request
  --released-since <date-or-days>  shortlist only models released on or after
                                   this UTC date (YYYY-MM-DD) or this many days
                                   before the shortlist is planned (180d); 90d
                                   when omitted
  --released-until <date>          shortlist only models released on or before
                                   this UTC date (YYYY-MM-DD); alone, it ends a
                                   90-day window
  --candidate <id>                 replay this catalog model instead of the
                                   automatic shortlist, at any price or release
                                   date, in each family where it fits every call
                                   site; one that costs more than the recorded
                                   model is report only (repeatable)
  --modeb-config <path>            versioned Mode B runtime configuration JSON
                                   file
  -h, --help                       display help for command
```

## `rightmodeler audit tabulate`

```text
Usage: rightmodeler audit tabulate [options]

tabulate a completed audit worksheet

Options:
  --worksheet <path>  completed worksheet JSON file
  -h, --help          display help for command
```

## `rightmodeler apply`

```text
Usage: rightmodeler apply [options]

open a draft pull request for validated model swaps

Options:
  --owner <owner>            GitHub repository owner
  --github-repo <repo>       GitHub repository name (default: the repository
                             directory name)
  --github-base-url <url>    GitHub API base URL (default:
                             "https://api.github.com")
  --github-token-env <name>  environment variable containing the GitHub token
  --dry-run                  run all machine gates without writing GitHub state
  --code-graph <path>        Graphify graph.json for static code context in the
                             pull request body; never evidence
  -h, --help                 display help for command
```

## `rightmodeler rollback`

```text
Usage: rightmodeler rollback [options]

open a draft pull request restoring a prior model swap

Options:
  --owner <owner>            GitHub repository owner
  --github-repo <repo>       GitHub repository name (default: the repository
                             directory name)
  --pr <number>              merged pull request number
  --github-base-url <url>    GitHub API base URL (default:
                             "https://api.github.com")
  --github-token-env <name>  environment variable containing the GitHub token
  -h, --help                 display help for command
```

## `rightmodeler drift`

```text
Usage: rightmodeler drift [options] [command]

detect drift against the active replay corpus

Options:
  --traces <path>    new trace batch
  -h, --help         display help for command

Commands:
  approve [options]  approve a stored corpus drift proposal
  publish [options]  publish an approved corpus drift proposal
```

## `rightmodeler drift approve`

```text
Usage: rightmodeler drift approve [options]

approve a stored corpus drift proposal

Options:
  --proposal <id>  drift proposal SHA-256 identifier
  --actor <name>   approving actor
  --reason <text>  approval reason
  -h, --help       display help for command
```

## `rightmodeler drift publish`

```text
Usage: rightmodeler drift publish [options]

publish an approved corpus drift proposal

Options:
  --proposal <id>  drift proposal SHA-256 identifier
  -h, --help       display help for command
```

## `rightmodeler watch`

```text
Usage: rightmodeler watch [options]

reconcile one open model-swap pull request

Options:
  --owner <owner>            GitHub repository owner
  --github-repo <repo>       GitHub repository name (default: the repository
                             directory name)
  --pr <number>              pull request number
  --github-base-url <url>    GitHub API base URL (default:
                             "https://api.github.com")
  --github-token-env <name>  environment variable containing the GitHub token
  -h, --help                 display help for command
```

## `rightmodeler report`

```text
Usage: rightmodeler report [options]

write report.md and report.json

Options:
  --code-graph <path>  Graphify graph.json for static code context in the
                       report; never evidence
  -h, --help           display help for command
```

## `rightmodeler status`

```text
Usage: rightmodeler status [options]

summarize the current store

Options:
  --run <runId>  report one detached replay run
  -h, --help     display help for command
```

## `rightmodeler docs`

```text
Usage: rightmodeler docs [options] [name]

print documentation packaged with this CLI

Arguments:
  name        packaged document name (choices: "commands", "evaluators",
              "exit-codes", "gateways", "getting-started", "github",
              "github-actions", "modeb", "model-routes", "reference-cases")

Options:
  -h, --help  display help for command
```
