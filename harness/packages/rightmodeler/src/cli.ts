#!/usr/bin/env node

import { spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { Writable, type Readable } from "node:stream";
import { fileURLToPath } from "node:url";

import {
  detectPlanLogins,
  hopByHopHeaders,
  isPlanRouteKind,
  planRouteVendors,
} from "@rightmodeler/replay";
import { Argument, Command, CommanderError, Option } from "commander";
import { z } from "zod";

import {
  PIPELINE_STAGES,
  beginDetachedReplayWorker,
  claimDetachedReplay,
  estimateReplay,
  listApprovedSwapSets,
  listWatchablePullRequests,
  planPipeline,
  readActiveDetachedReplay,
  readIngestResumption,
  readReport,
  readRunStatus,
  readSavedModelRoute,
  readStatus,
  runAuditTabulate,
  runCorpusImport,
  runPipeline,
  runResultExport,
  runWatch,
  saveModelRoute,
  type ModelRoute,
  type PipelineOptions,
  type PipelineStage,
} from "./pipeline.js";
import {
  applySwaps,
  type ApplySwapsOptions,
  type ApplySwapsResult,
} from "./apply/index.js";
import { createGithubClient } from "./github/index.js";
import {
  processIo,
  ProtocolError,
  Reporter,
  type CliIo,
  type OutputMode,
} from "./protocol.js";
import { discoverTraces, type DiscoveredTrace } from "./data/discover.js";
import { TraceAdaptError } from "./data/index.js";
import {
  apiKeyVariables,
  promptForModelRoute,
  promptForTracePath,
} from "./guidance.js";
import {
  approveDriftProposal,
  publishDriftProposal,
  runDrift,
  type ApproveDriftProposalOptions,
  type PublishDriftProposalOptions,
  type RunDriftOptions,
} from "./drift.js";
import {
  rollbackSwaps,
  type RollbackResult,
  type RollbackSwapsOptions,
} from "./rollback.js";
import { DEFAULT_PLAN_PRICE_LIST, type RouteKind } from "./routes.js";
import { version } from "./version.js";
import { docNames, readDoc } from "./cli-docs.js";
import { warnStaleSkills } from "./skill-check.js";

interface GlobalOptions {
  repo: string;
  store?: string;
  output: OutputMode;
}

interface PipelineCommandOptions {
  traces?: string;
  matchers?: string;
  baseUrl?: string;
  apiKeyEnv?: string;
  route?: RouteKind;
  judgeRoute?: RouteKind;
  evaluator?: "braintrust" | "langfuse" | "langsmith" | "promptfoo";
  evaluatorBaseUrl?: string;
  evaluatorApiKeyEnv?: string;
  evaluatorPublicKeyEnv?: string;
  evaluatorProjectId?: string;
  evaluatorCommand?: string;
  evaluatorConfig?: string;
  evaluatorScorer?: string[];
  evaluatorGateMetric?: string;
  evaluatorGateThreshold?: string;
  maxCostUsd?: string;
  maxConcurrency?: string;
  pricingFile?: string;
  header?: string[];
  catalogReference?: string;
  policy?: string;
  includeFree?: boolean;
  includeNewer?: boolean;
  releasedSince?: string;
  releasedUntil?: string;
  candidate?: string[];
  modebConfig?: string;
  through?: PipelineStage;
  plan?: boolean;
  yes?: boolean;
  detach?: boolean;
  internalRunId?: string;
  approvedRun?: string;
  codeGraph?: string;
}

interface AuditTabulateOptions {
  worksheet?: string;
}

interface CorpusImportOptions {
  from: string;
  baseUrl?: string;
  apiKeyEnv?: string;
  publicKeyEnv?: string;
}

interface ExportCommandOptions {
  to: "braintrust" | "langfuse";
  baseUrl?: string;
  apiKeyEnv?: string;
  publicKeyEnv?: string;
  projectId?: string;
  datasetId?: string;
}

interface ApplyCommandOptions {
  owner: string;
  githubRepo?: string;
  githubBaseUrl: string;
  githubTokenEnv: string;
  dryRun?: boolean;
  codeGraph?: string;
}

interface RollbackCommandOptions {
  owner: string;
  githubRepo?: string;
  pr: string;
  githubBaseUrl: string;
  githubTokenEnv: string;
}

interface DriftCommandOptions {
  traces?: string;
}

interface DriftApproveCommandOptions {
  proposal: string;
  actor: string;
  reason?: string;
}

interface DriftPublishCommandOptions {
  proposal: string;
}

interface WatchCommandOptions {
  owner: string;
  githubRepo?: string;
  pr: string;
  githubBaseUrl: string;
  githubTokenEnv: string;
}

interface StatusCommandOptions {
  run?: string;
}

export interface ProgramHandle {
  program: Command;
  exitCode(): number;
  usageOutput(): string;
}

interface CliRuntime {
  readonly stdin: Readable & { readonly isTTY?: boolean };
  readonly stdout: Writable & { readonly isTTY?: boolean };
  readonly env: NodeJS.ProcessEnv;
  readonly homeDir: string;
  readonly platform?: NodeJS.Platform;
  now(): Date;
}

const processRuntime: CliRuntime = {
  stdin: process.stdin,
  stdout: process.stdout,
  env: process.env,
  homeDir: homedir(),
  now: () => new Date(),
};

export function createProgram(
  io: CliIo = processIo,
  runtime: CliRuntime = processRuntime,
): ProgramHandle {
  let code = 0;
  let usageOutput = "";
  const platform = runtime.platform ?? process.platform;
  // On Windows, a quoted path that ends in a backslash escapes its closing quote, so the shell
  // passes the arguments after it as part of the path. A Windows path cannot hold a double
  // quote, so such a value is refused. The message names only the flags it took in, because
  // the rest can hold a header or a key. PowerShell and cmd also pass ~ unexpanded.
  const pathArg = (value: string): string => {
    if (platform !== "win32") return value;
    if (value.includes('"')) {
      const flags = [...value.matchAll(/(?:^|\s)(--?[A-Za-z][\w-]*)/gu)].map(
        ([, flag]) => flag,
      );
      const taken = flags.length > 0 ? ` (${flags.join(" ")})` : "";
      const message = `error: a quoted path ends in a backslash, so the shell passed the arguments after it as part of the path${taken}. Remove the trailing backslash, or end the path with /.`;
      usageOutput += `${message}\n`;
      throw new CommanderError(10, "rightmodeler.quotedPath", message);
    }
    return value === "~" || value.startsWith("~/") || value.startsWith("~\\")
      ? join(runtime.homeDir, value.slice(2))
      : value;
  };
  const program = new Command()
    .name("rightmodeler")
    .description(
      "Validate swaps to cheaper or newer models on your own traces.",
    )
    .addHelpText(
      "after",
      "\nExit codes are command-specific: apply uses 0 success, 1 refused, 2 needs a completed run, >=10 runtime error; rollback uses 0 success, 1 refused, >=10 runtime error; drift uses 0 success, 2 needs input, >=10 runtime error; watch uses 0 quiet, 1 actions taken, 2 lock held elsewhere (result on stdout) or needs a completed run (error on stderr), >=10 runtime error; pipeline commands use 0 no recommendation, 1 recommendation exists, 2 needs input, 3 budget, >=10 runtime error.\n",
    )
    .version(version)
    .addOption(
      new Option("--repo <dir>", "repository to analyze")
        .argParser(pathArg)
        .default(process.cwd(), "current directory"),
    )
    .option("--store <dir>", "store directory", pathArg)
    .addOption(
      new Option("--output <mode>", "output mode")
        .choices(["human", "json", "jsonl"])
        .default("human"),
    )
    .exitOverride()
    .configureOutput({
      writeOut: (text) => io.stdout(text),
      writeErr: (text) => {
        usageOutput += text;
      },
    });

  const run = (
    command: Command,
    action: (reporter: Reporter, global: GlobalOptions) => Promise<number>,
  ): void => {
    command.action(async () => {
      const global = command.optsWithGlobals<GlobalOptions>();
      const reporter = new Reporter(global.output, io);
      await warnStaleSkills(reporter, {
        repo: resolve(global.repo),
        homeDir: runtime.homeDir,
        env: runtime.env,
        cliVersion: version,
      });
      try {
        code = await action(reporter, global);
      } catch (error) {
        code = reporter.error(error);
      }
    });
  };

  const init = addPipelineOptions(
    program.command("init").description("run the resumable Phase A pipeline"),
    true,
    pathArg,
  );
  run(init, async (reporter, global) => {
    const local = init.opts<PipelineCommandOptions>();
    const prepared = await guidedPipelineOptions(
      global,
      local,
      reporter,
      runtime,
    );
    const result = await withInputGuidance(prepared, async (options) =>
      local.plan
        ? {
            ...(await planPipeline(options)),
            executedStages: [],
            verdicts: [],
            recommendationExists: false,
            reportOnlyExists: false,
          }
        : runPipeline(options),
    );
    reporter.result(result);
    return local.plan ||
      (local.through !== undefined && local.through !== "report")
      ? 0
      : result.recommendationExists
        ? 1
        : 0;
  });

  const estimate = addPipelineOptions(
    program
      .command("estimate")
      .description("project replay spend before paid model calls"),
    true,
    pathArg,
  ).option(
    "--approved-run <digest>",
    "scope projection to one merged approved swap",
  );
  run(estimate, async (reporter, global) => {
    const local = estimate.opts<PipelineCommandOptions>();
    const prepared = await guidedPipelineOptions(
      global,
      local,
      reporter,
      runtime,
    );
    const result = await withInputGuidance(prepared, async (options) => {
      await runPipeline({ ...options, through: "shortlist" });
      return estimateReplay(options);
    });
    reporter.result(result);
    return 0;
  });

  for (const stage of PIPELINE_STAGES.slice(0, -1)) {
    if (stage === "audit-sample" || stage === "corpus") continue;
    const command = addPipelineOptions(
      program.command(stage).description(`run through the ${stage} stage`),
      stage === "replay" || stage === "confirm",
      pathArg,
    );
    if (stage === "replay") {
      command
        .option("--detach", "enqueue replay and return its run identifier")
        .option(
          "--approved-run <digest>",
          "regression-test one merged approved swap",
        )
        .addOption(new Option("--internal-run-id <runId>").hideHelp());
    }
    run(command, async (reporter, global) => {
      const local = command.opts<PipelineCommandOptions>();
      const options = pipelineOptions(global, local, reporter);
      const replayTarget =
        stage === "replay" && local.approvedRun !== undefined
          ? "aggregate"
          : stage;
      if (stage === "replay" && local.detach) {
        if (local.internalRunId !== undefined) {
          throw new Error("--detach cannot be combined with --internal-run-id");
        }
        const claim = await claimDetachedReplay({
          ...options,
          through: replayTarget,
        });
        if (!claim.terminal) {
          await startDetachedReplay(global, local, claim.runId);
        }
        reporter.result(claim);
        return 0;
      }
      if (
        stage === "replay" &&
        local.internalRunId !== undefined &&
        !(await beginDetachedReplayWorker(options, local.internalRunId))
      ) {
        reporter.result(
          await readRunStatus({ ...global, runId: local.internalRunId }),
        );
        return 0;
      }
      const result = await runPipeline({
        ...options,
        through: replayTarget,
        ...(stage === "replay" && local.internalRunId !== undefined
          ? { existingRunId: local.internalRunId }
          : {}),
      });
      reporter.result(result);
      return 0;
    });
  }

  const corpus = addPipelineOptions(
    program.command("corpus").description("build or import the replay corpus"),
    false,
    pathArg,
  );
  run(corpus, async (reporter, global) => {
    const result = await runPipeline({
      ...pipelineOptions(
        global,
        corpus.opts<PipelineCommandOptions>(),
        reporter,
      ),
      through: "corpus",
    });
    reporter.result(result);
    return 0;
  });

  const corpusImport = corpus
    .command("import")
    .description("import a curated provider dataset")
    .requiredOption("--from <provider:dataset>", "provider and dataset")
    .option("--base-url <url>", "dataset provider API base URL")
    .option(
      "--api-key-env <name>",
      "environment variable containing the dataset provider API key",
    )
    .option(
      "--public-key-env <name>",
      "environment variable containing the Langfuse public key",
    );
  run(corpusImport, async (reporter, global) => {
    const local = corpusImport.opts<CorpusImportOptions>();
    const source = parseCorpusSource(local.from);
    const result = await runCorpusImport({
      repo: global.repo,
      store: global.store,
      config: corpusImportConfig(source, local),
    });
    reporter.result({
      corpusVersionId: result.corpusVersionId,
      caseCount: result.cases.length,
      curatedVerifiedCases: result.cases.filter(
        ({ content }) => content.referenceVerified,
      ).length,
    });
    return 0;
  });

  const exportCommand = program
    .command("export")
    .description("export trials and verdicts to an evaluation provider")
    .addOption(
      new Option("--to <provider>", "result sink provider")
        .choices(["braintrust", "langfuse"])
        .makeOptionMandatory(),
    )
    .option("--base-url <url>", "result sink API base URL")
    .option(
      "--api-key-env <name>",
      "environment variable containing the result sink API key",
    )
    .option(
      "--public-key-env <name>",
      "environment variable containing the Langfuse public key",
    )
    .option("--project-id <id>", "Braintrust project identifier")
    .option("--dataset-id <id>", "Langfuse dataset identifier");
  run(exportCommand, async (reporter, global) => {
    const local = exportCommand.opts<ExportCommandOptions>();
    const result = await runResultExport({
      repo: global.repo,
      store: global.store,
      config: resultSinkConfig(local),
    });
    reporter.result(result);
    return 0;
  });

  const audit = program
    .command("audit")
    .description("manage the reference audit");
  const auditSample = addPipelineOptions(
    audit
      .command("sample")
      .description("write the audit worksheet without blocking"),
    false,
    pathArg,
  );
  run(auditSample, async (reporter, global) => {
    const result = await runPipeline({
      ...pipelineOptions(
        global,
        auditSample.opts<PipelineCommandOptions>(),
        reporter,
      ),
      through: "audit-sample",
    });
    reporter.result(result);
    return 0;
  });

  const auditTabulate = audit
    .command("tabulate")
    .description("tabulate a completed audit worksheet")
    .option("--worksheet <path>", "completed worksheet JSON file", pathArg);
  run(auditTabulate, async (reporter, global) => {
    const result = await runAuditTabulate({
      repo: global.repo,
      store: global.store,
      worksheet: auditTabulate.opts<AuditTabulateOptions>().worksheet,
    });
    reporter.result(result);
    return 0;
  });

  const apply = program
    .command("apply")
    .description("open a draft pull request for validated model swaps")
    .requiredOption("--owner <owner>", "GitHub repository owner")
    .option(
      "--github-repo <repo>",
      "GitHub repository name (default: the repository directory name)",
    )
    .option(
      "--github-base-url <url>",
      "GitHub API base URL",
      "https://api.github.com",
    )
    .requiredOption(
      "--github-token-env <name>",
      "environment variable containing the GitHub token",
    )
    .option("--dry-run", "run all machine gates without writing GitHub state")
    .option(
      "--code-graph <path>",
      "Graphify graph.json for static code context in the pull request body; never evidence",
      pathArg,
    );
  run(apply, async (reporter, global) => {
    const local = apply.opts<ApplyCommandOptions>();
    const result = await applySwaps({
      repo: global.repo,
      store: global.store,
      owner: local.owner,
      ...(local.githubRepo === undefined
        ? {}
        : { githubRepo: local.githubRepo }),
      githubBaseUrl: local.githubBaseUrl,
      githubTokenEnv: local.githubTokenEnv,
      dryRun: local.dryRun ?? false,
      ...(local.codeGraph === undefined
        ? {}
        : { codeGraphPath: local.codeGraph }),
      warning: (code, message) => reporter.warning(code, message),
    });
    reporter.result(result);
    return result.status === "refused" ? 1 : 0;
  });

  const rollback = program
    .command("rollback")
    .description("open a draft pull request restoring a prior model swap")
    .requiredOption("--owner <owner>", "GitHub repository owner")
    .option(
      "--github-repo <repo>",
      "GitHub repository name (default: the repository directory name)",
    )
    .requiredOption("--pr <number>", "merged pull request number")
    .option(
      "--github-base-url <url>",
      "GitHub API base URL",
      "https://api.github.com",
    )
    .requiredOption(
      "--github-token-env <name>",
      "environment variable containing the GitHub token",
    );
  run(rollback, async (reporter, global) => {
    const local = rollback.opts<RollbackCommandOptions>();
    const prNumber = Number(local.pr);
    if (!Number.isSafeInteger(prNumber) || prNumber < 1) {
      throw new Error("--pr must be a positive integer");
    }
    const result = await rollbackSwaps({
      repo: global.repo,
      store: global.store,
      owner: local.owner,
      ...(local.githubRepo === undefined
        ? {}
        : { githubRepo: local.githubRepo }),
      githubBaseUrl: local.githubBaseUrl,
      githubTokenEnv: local.githubTokenEnv,
      prNumber,
    });
    reporter.result(result);
    return result.status === "refused" ? 1 : 0;
  });

  const drift = program
    .command("drift")
    .description("detect drift against the active replay corpus")
    .option("--traces <path>", "new trace batch", pathArg);
  run(drift, async (reporter, global) => {
    const traces = drift.opts<DriftCommandOptions>().traces;
    if (traces === undefined) {
      throw new ProtocolError({
        exitCode: 2,
        code: "missing_traces_path",
        message: "--traces is required",
        remedy: "Pass --traces <path> with the new trace batch.",
      });
    }
    const result = await runDrift({
      repo: global.repo,
      store: global.store,
      traces,
      warning: (code, message) => reporter.warning(code, message),
    });
    reporter.result(result);
    return 0;
  });

  const driftApprove = drift
    .command("approve")
    .description("approve a stored corpus drift proposal")
    .requiredOption("--proposal <id>", "drift proposal SHA-256 identifier")
    .requiredOption("--actor <name>", "approving actor")
    .option("--reason <text>", "approval reason");
  run(driftApprove, async (reporter, global) => {
    const local = driftApprove.opts<DriftApproveCommandOptions>();
    const result = await approveDriftProposal({
      repo: global.repo,
      store: global.store,
      proposalId: local.proposal,
      actor: local.actor,
      ...(local.reason === undefined ? {} : { reason: local.reason }),
    });
    reporter.result(result);
    return 0;
  });

  const driftPublish = drift
    .command("publish")
    .description("publish an approved corpus drift proposal")
    .requiredOption("--proposal <id>", "drift proposal SHA-256 identifier");
  run(driftPublish, async (reporter, global) => {
    const local = driftPublish.opts<DriftPublishCommandOptions>();
    const result = await publishDriftProposal({
      repo: global.repo,
      store: global.store,
      proposalId: local.proposal,
    });
    reporter.result(result);
    return 0;
  });

  const watch = program
    .command("watch")
    .description("reconcile one open model-swap pull request")
    .requiredOption("--owner <owner>", "GitHub repository owner")
    .option(
      "--github-repo <repo>",
      "GitHub repository name (default: the repository directory name)",
    )
    .requiredOption("--pr <number>", "pull request number")
    .option(
      "--github-base-url <url>",
      "GitHub API base URL",
      "https://api.github.com",
    )
    .requiredOption(
      "--github-token-env <name>",
      "environment variable containing the GitHub token",
    );
  run(watch, async (reporter, global) => {
    const local = watch.opts<WatchCommandOptions>();
    const prNumber = Number(local.pr);
    if (!Number.isSafeInteger(prNumber) || prNumber < 1) {
      throw new Error("--pr must be a positive integer");
    }
    const result = await runWatch({
      repo: global.repo,
      store: global.store,
      githubClient: createGithubClient({
        baseUrl: local.githubBaseUrl,
        tokenEnv: local.githubTokenEnv,
      }),
      owner: local.owner,
      githubRepo: local.githubRepo ?? basename(resolve(global.repo)),
      prNumber,
      warning: (code, message) => reporter.warning(code, message),
    });
    reporter.result(result);
    return result.status === "lock_held"
      ? 2
      : result.status === "actions_taken"
        ? 1
        : 0;
  });

  const report = program
    .command("report")
    .description("write report.md and report.json")
    .option(
      "--code-graph <path>",
      "Graphify graph.json for static code context in the report; never evidence",
      pathArg,
    );
  run(report, async (reporter, global) => {
    const result = await readReport({
      ...global,
      codeGraphPath: report.opts<{ codeGraph?: string }>().codeGraph,
      reporter,
    });
    reporter.result({ ...result.report, reportPath: result.reportPath });
    return result.recommends ? 1 : 0;
  });

  const status = program
    .command("status")
    .description("summarize the current store")
    .option("--run <runId>", "report one detached replay run");
  run(status, async (reporter, global) => {
    const runId = status.opts<StatusCommandOptions>().run;
    reporter.result(
      runId === undefined
        ? await readStatus(global)
        : await readRunStatus({ ...global, runId }),
    );
    return 0;
  });

  const docs = program
    .command("docs")
    .description("print documentation packaged with this CLI")
    .addArgument(
      new Argument("[name]", "packaged document name").choices(docNames()),
    );
  run(docs, async (reporter) => {
    const name = docs.processedArgs[0] as string | undefined;
    reporter.result(name === undefined ? { docs: docNames() } : readDoc(name));
    return 0;
  });

  return {
    program,
    exitCode: () => code,
    usageOutput: () => usageOutput,
  };
}

function addPipelineOptions(
  command: Command,
  provider: boolean,
  pathArg: (value: string) => string,
): Command {
  command
    .option("--traces <path>", "trace input file or directory", pathArg)
    .option(
      "--matchers <path>",
      "declarative matcher definitions JSON file",
      pathArg,
    )
    .option(
      "--include-free",
      "include zero-priced models in candidate shortlists",
    )
    .option(
      "--include-newer",
      "also shortlist models released after the recorded model, at any price; one that costs more is report only and never opened as a pull request",
    )
    .option(
      "--released-since <date-or-days>",
      "shortlist only models released on or after this UTC date (YYYY-MM-DD) or this many days before the shortlist is planned (180d); 90d when omitted",
    )
    .option(
      "--released-until <date>",
      "shortlist only models released on or before this UTC date (YYYY-MM-DD); alone, it ends a 90-day window",
    )
    .option(
      "--candidate <id>",
      "replay this catalog model instead of the automatic shortlist, at any price or release date, in each family where it fits every call site; one that costs more than the recorded model is report only (repeatable)",
      collectOption,
    )
    .option(
      "--modeb-config <path>",
      "versioned Mode B runtime configuration JSON file",
      pathArg,
    );
  if (provider) {
    command
      .option("--base-url <url>", "OpenAI-compatible provider base URL")
      .option(
        "--api-key-env <name>",
        "environment variable containing the provider API key",
      )
      .addOption(
        new Option(
          "--route <kind>",
          "where candidate replays run: api (the --base-url endpoint), claude-login or codex-login (the claude or codex CLI signed in on this machine); a plan route needs --judge-route",
        ).choices(["api", ...Object.keys(planRouteVendors)]),
      )
      .addOption(
        new Option(
          "--judge-route <kind>",
          "where the built-in judge runs: api, claude-login or codex-login; use a vendor other than the candidates'",
        ).choices(["api", ...Object.keys(planRouteVendors)]),
      )
      .option(
        "--max-cost-usd <amount>",
        "optional hard spend cap in USD; omit to run uncapped so every case and judge cell completes",
      )
      .option("--max-concurrency <n>", "maximum concurrent provider requests")
      .option(
        "--pricing-file <path>",
        "JSON map from model id to per-token input and output USD, for catalogs without pricing",
        pathArg,
      )
      .option(
        "--header <header>",
        "extra HTTP header for every provider request, as 'name: value' (repeatable)",
        collectOption,
      )
      .option(
        "--catalog-reference <url-or-path>",
        "upstream /models URL or file that fills pricing, context and capabilities the provider catalog lacks, and supplies release dates",
        pathArg,
      )
      .option(
        "--policy <path>",
        "release policy JSON file: quality floor, shortlist size, model allow and deny lists",
        pathArg,
      )
      .addOption(
        new Option(
          "--evaluator <provider>",
          "external evaluator provider",
        ).choices(["braintrust", "langfuse", "langsmith", "promptfoo"]),
      )
      .option("--evaluator-base-url <url>", "external evaluator API base URL")
      .option(
        "--evaluator-api-key-env <name>",
        "environment variable containing the evaluator API key",
      )
      .option(
        "--evaluator-public-key-env <name>",
        "environment variable containing the Langfuse public key",
      )
      .option(
        "--evaluator-project-id <id>",
        "Braintrust project or LangSmith dataset identifier",
      )
      .option(
        "--evaluator-command <path>",
        "promptfoo executable path or command",
        pathArg,
      )
      .option(
        "--evaluator-config <path>",
        "promptfoo assertions configuration file",
        pathArg,
      )
      .option(
        "--evaluator-scorer <name>",
        "external evaluator scorer name (repeatable)",
        collectOption,
      )
      .option(
        "--evaluator-gate-metric <name>",
        "scorer metric used for release gates",
      )
      .option(
        "--evaluator-gate-threshold <value>",
        "fallback pass threshold when the evaluator omits a pass decision",
      );
  }
  if (command.name() === "init") {
    command
      .option("--plan", "print stage states without executing")
      .addOption(
        new Option("--through <stage>", "stop after this stage").choices([
          ...PIPELINE_STAGES,
        ]),
      )
      .option(
        "--code-graph <path>",
        "Graphify graph.json for static code context in the report; never evidence",
        pathArg,
      );
  }
  if (command.name() === "init" || command.name() === "estimate") {
    command.option(
      "--yes",
      "accept the newest discovered trace and the saved model route without prompting",
    );
  }
  return command;
}

function invalidOption(message: string): ProtocolError {
  return new ProtocolError({
    exitCode: 2,
    code: "invalid_option",
    message,
    remedy:
      "Correct the option and rerun; run rightmodeler <command> --help for accepted values.",
  });
}

function pipelineOptions(
  global: GlobalOptions,
  local: PipelineCommandOptions,
  reporter: Reporter,
): PipelineOptions {
  if (
    local.approvedRun !== undefined &&
    !/^[0-9a-f]{64}$/u.test(local.approvedRun)
  ) {
    throw invalidOption("--approved-run must be a SHA-256 run-spec digest");
  }
  const isoDate = z.iso.date();
  if (
    local.releasedSince !== undefined &&
    !/^[1-9]\d{0,4}d$/u.test(local.releasedSince) &&
    !isoDate.safeParse(local.releasedSince).success
  ) {
    throw invalidOption(
      "--released-since must be a date as YYYY-MM-DD or a number of days such as 90d",
    );
  }
  if (
    local.releasedUntil !== undefined &&
    !isoDate.safeParse(local.releasedUntil).success
  ) {
    throw invalidOption("--released-until must be a date as YYYY-MM-DD");
  }
  if (
    local.releasedSince !== undefined &&
    local.releasedUntil !== undefined &&
    isoDate.safeParse(local.releasedSince).success &&
    local.releasedSince > local.releasedUntil
  ) {
    throw invalidOption(
      `--released-since ${local.releasedSince} is later than --released-until ${local.releasedUntil}`,
    );
  }
  if (local.candidate?.some((id) => id.trim() === "")) {
    throw invalidOption("--candidate needs a model id");
  }
  const releaseWindowFlags =
    local.releasedSince !== undefined || local.releasedUntil !== undefined;
  if (
    local.approvedRun !== undefined &&
    (releaseWindowFlags ||
      local.candidate !== undefined ||
      local.includeNewer === true)
  ) {
    throw invalidOption(
      "--approved-run replays the approved model only; remove --candidate, --include-newer, --released-since and --released-until",
    );
  }
  if (local.candidate !== undefined && releaseWindowFlags) {
    throw invalidOption(
      "--candidate tries the models it names whatever their release date; remove --released-since and --released-until, or remove --candidate",
    );
  }
  if (local.candidate !== undefined && local.includeNewer === true) {
    throw invalidOption(
      "--candidate tries the models it names at any price and release date; remove --include-newer, or remove --candidate",
    );
  }
  const maxCostUsd =
    local.maxCostUsd === undefined ? undefined : Number(local.maxCostUsd);
  if (
    maxCostUsd !== undefined &&
    (!Number.isFinite(maxCostUsd) || maxCostUsd < 0)
  ) {
    throw invalidOption("--max-cost-usd must be a non-negative number");
  }
  const maxConcurrency =
    local.maxConcurrency === undefined
      ? undefined
      : Number(local.maxConcurrency);
  if (
    maxConcurrency !== undefined &&
    (!Number.isSafeInteger(maxConcurrency) || maxConcurrency < 1)
  ) {
    throw invalidOption("--max-concurrency must be a positive integer");
  }
  const evaluatorGateThreshold =
    local.evaluatorGateThreshold === undefined
      ? undefined
      : Number(local.evaluatorGateThreshold);
  if (
    evaluatorGateThreshold !== undefined &&
    !Number.isFinite(evaluatorGateThreshold)
  ) {
    throw invalidOption("--evaluator-gate-threshold must be a finite number");
  }
  const hasEvaluatorCompanion =
    local.evaluatorBaseUrl !== undefined ||
    local.evaluatorApiKeyEnv !== undefined ||
    local.evaluatorPublicKeyEnv !== undefined ||
    local.evaluatorProjectId !== undefined ||
    local.evaluatorCommand !== undefined ||
    local.evaluatorConfig !== undefined ||
    local.evaluatorScorer !== undefined ||
    local.evaluatorGateMetric !== undefined ||
    evaluatorGateThreshold !== undefined;
  if (local.evaluator === undefined && hasEvaluatorCompanion) {
    throw invalidOption("Evaluator options require --evaluator <provider>");
  }
  if (local.evaluator !== undefined && local.evaluatorScorer === undefined) {
    throw invalidOption(
      `At least one --evaluator-scorer is required with --evaluator ${local.evaluator}`,
    );
  }
  const requestHeaders = new Map<string, string>();
  for (const raw of local.header ?? []) {
    const colon = raw.indexOf(":");
    const name = colon === -1 ? "" : raw.slice(0, colon).trim().toLowerCase();
    if (name.length === 0) {
      throw invalidOption(`--header must be 'name: value'; got ${raw}`);
    }
    if (!/^[!#$%&'*+.^_`|~0-9a-z-]+$/u.test(name)) {
      throw invalidOption(
        `--header name ${name} is not a valid HTTP header name`,
      );
    }
    if (name === "authorization") {
      throw invalidOption(
        "--header cannot set authorization; pass the key's environment variable with --api-key-env",
      );
    }
    if (
      name === "content-type" ||
      name === "content-length" ||
      name === "host"
    ) {
      throw invalidOption(
        `--header cannot set ${name}; rightmodeler sets it on every request`,
      );
    }
    if (hopByHopHeaders.has(name)) {
      throw invalidOption(
        `--header cannot set ${name}; hop-by-hop headers do not reach the provider`,
      );
    }
    if (requestHeaders.has(name)) {
      throw invalidOption(`--header ${name} is given more than once`);
    }
    const value = raw.slice(colon + 1).trim();
    if (!/^[\t\x20-\x7e\x80-\xff]*$/u.test(value)) {
      throw invalidOption(
        `--header ${name} has a value HTTP cannot carry; remove line breaks, control characters and characters outside Latin-1`,
      );
    }
    requestHeaders.set(name, value);
  }
  const planCandidates =
    local.route !== undefined && isPlanRouteKind(local.route);
  const planJudge =
    local.judgeRoute !== undefined && isPlanRouteKind(local.judgeRoute);
  if (planCandidates && local.judgeRoute === undefined) {
    throw invalidOption(
      `--route ${local.route} needs --judge-route: a plan route serves one vendor's models, and the judge must come from another vendor`,
    );
  }
  if (
    local.judgeRoute !== undefined &&
    local.route === undefined &&
    local.baseUrl === undefined
  ) {
    throw invalidOption(
      "--judge-route needs --route or --base-url to say where candidates replay",
    );
  }
  if (
    planCandidates &&
    planJudge &&
    (local.baseUrl !== undefined ||
      local.apiKeyEnv !== undefined ||
      local.header !== undefined)
  ) {
    throw invalidOption(
      "--base-url, --api-key-env and --header configure the api route, which neither --route nor --judge-route uses",
    );
  }
  if (local.detach && (planCandidates || planJudge)) {
    throw invalidOption(
      "--detach runs only on the api route; plan routes run in the foreground",
    );
  }
  if (local.modebConfig !== undefined && (planCandidates || planJudge)) {
    throw invalidOption(
      "--modeb-config runs Mode B confirmation, which calls models only through the api route; remove it, or use --base-url without a plan route",
    );
  }
  return {
    repo: global.repo,
    store: global.store,
    traces: local.traces,
    matchersPath: local.matchers,
    baseUrl: local.baseUrl,
    apiKeyEnv: local.apiKeyEnv,
    route: local.route,
    judgeRoute: local.judgeRoute,
    maxCostUsd,
    maxConcurrency,
    pricingFilePath: local.pricingFile,
    ...(requestHeaders.size === 0
      ? {}
      : { requestHeaders: Object.fromEntries(requestHeaders) }),
    catalogReference: local.catalogReference,
    policyFilePath: local.policy,
    includeFreeModels: local.includeFree,
    includeNewer: local.includeNewer,
    releasedSince: local.releasedSince,
    releasedUntil: local.releasedUntil,
    namedCandidates: local.candidate,
    ...(local.evaluator === undefined
      ? {}
      : {
          evaluator: evaluatorConfig(local, evaluatorGateThreshold),
        }),
    modeBConfigPath: local.modebConfig,
    approvedRunSpecDigest: local.approvedRun,
    codeGraphPath: local.codeGraph,
    through: local.through,
    plan: local.plan,
    reporter,
  };
}

async function guidedPipelineOptions(
  global: GlobalOptions,
  local: PipelineCommandOptions,
  reporter: Reporter,
  runtime: CliRuntime,
): Promise<{
  readonly options: PipelineOptions;
  readonly candidates: readonly DiscoveredTrace[];
  readonly selectedDiscoveredTrace?: string;
}> {
  let options = pipelineOptions(global, local, reporter);
  const interactive =
    global.output === "human" &&
    runtime.stdin.isTTY === true &&
    runtime.stdout.isTTY === true;
  if (
    interactive &&
    !local.plan &&
    (local.through === undefined ||
      PIPELINE_STAGES.indexOf(local.through) >=
        PIPELINE_STAGES.indexOf("replay")) &&
    local.route === undefined &&
    local.judgeRoute === undefined &&
    local.baseUrl === undefined &&
    local.apiKeyEnv === undefined &&
    local.header === undefined
  ) {
    const stored = await readSavedModelRoute(options);
    const saved =
      local.modebConfig !== undefined &&
      (stored?.route !== "api" || stored.judgeRoute !== "api")
        ? undefined
        : stored;
    if (local.yes && saved !== undefined) {
      reporter.io.stdout(
        `Using the saved model route: ${routeFlags(routeOptions(saved, local))}\n`,
      );
    }
    const route = local.yes
      ? saved
      : await promptForModelRoute({
          input: runtime.stdin,
          output: promptOutput(reporter.io, runtime.stdout.isTTY),
          plans:
            local.modebConfig === undefined
              ? () =>
                  detectPlanLogins(runtime.env, [
                    ...apiKeyVariables,
                    ...(saved?.api === undefined ? [] : [saved.api.apiKeyEnv]),
                  ])
              : undefined,
          saved: saved && {
            route: saved,
            flags: routeFlags(routeOptions(saved, local)),
          },
          hasEnv: (name) => (runtime.env[name] ?? "") !== "",
          priceList: DEFAULT_PLAN_PRICE_LIST,
        });
    if (route !== undefined) {
      const chosen = routeOptions(route, local);
      if (route !== saved) {
        await saveModelRoute(options, route);
        reporter.io.stdout(
          `Saved for this repository. Next time, skip these questions with:\n  ${routeFlags(chosen)}\n`,
        );
      }
      options = pipelineOptions(global, chosen, reporter);
    }
  }
  if (local.traces !== undefined || local.plan || local.through === "scan") {
    return { options, candidates: [] };
  }
  const resumption = await readIngestResumption(options);
  if (resumption.resumable) {
    if (global.output === "human" && resumption.tracePath !== undefined) {
      reporter.io.stdout(
        `Resuming the ingested trace: ${resumption.tracePath}\n`,
      );
    }
    return { options, candidates: [] };
  }
  const candidates = await discoverTraces({
    repo: global.repo,
    homeDir: runtime.homeDir,
  });
  const traces = local.yes
    ? candidates[0]?.path
    : interactive
      ? await promptForTracePath({
          candidates,
          repo: resolve(global.repo),
          homeDir: runtime.homeDir,
          now: runtime.now(),
          input: runtime.stdin,
          output: promptOutput(reporter.io, runtime.stdout.isTTY),
        })
      : undefined;
  if (local.yes && traces !== undefined && global.output === "human") {
    reporter.io.stdout(`Using trace file: ${traces}\n`);
  }
  return {
    options: traces === undefined ? options : { ...options, traces },
    candidates,
    ...(traces === undefined ? {} : { selectedDiscoveredTrace: traces }),
  };
}

function routeOptions(
  route: ModelRoute,
  local: PipelineCommandOptions,
): PipelineCommandOptions {
  return {
    ...(route.api === undefined
      ? {}
      : {
          baseUrl: route.api.baseUrl,
          apiKeyEnv: route.api.apiKeyEnv,
          catalogReference: route.api.catalogReference,
        }),
    ...(route.route === "api" && route.judgeRoute === "api"
      ? {}
      : { route: route.route, judgeRoute: route.judgeRoute }),
    ...local,
  };
}

function routeFlags(local: PipelineCommandOptions): string {
  return pipelineArgv({
    route: local.route,
    judgeRoute: local.judgeRoute,
    baseUrl: local.baseUrl,
    apiKeyEnv: local.apiKeyEnv,
    catalogReference: local.catalogReference,
  }).join(" ");
}

async function withInputGuidance<T>(
  prepared: {
    readonly options: PipelineOptions;
    readonly candidates: readonly DiscoveredTrace[];
    readonly selectedDiscoveredTrace?: string;
  },
  operation: (options: PipelineOptions) => Promise<T>,
): Promise<T> {
  try {
    return await operation(prepared.options);
  } catch (error) {
    if (
      error instanceof ProtocolError &&
      error.code === "missing_traces_path" &&
      prepared.candidates.length > 0
    ) {
      throw new ProtocolError({
        exitCode: error.exitCode,
        code: error.code,
        message: error.message,
        remedy: `${error.remedy} ${candidateRemedy(prepared.candidates)}`,
      });
    }
    if (
      prepared.selectedDiscoveredTrace !== undefined &&
      error instanceof TraceAdaptError
    ) {
      throw new ProtocolError({
        exitCode: 2,
        code: "unusable_trace_input",
        message: error.message,
        remedy: "Rerun the command and choose a different trace file.",
      });
    }
    throw error;
  }
}

function promptOutput(
  io: CliIo,
  isTTY: boolean | undefined,
): Writable & { readonly isTTY?: boolean } {
  return Object.assign(
    new Writable({
      write(chunk, _encoding, callback) {
        io.stdout(String(chunk));
        callback();
      },
    }),
    { isTTY },
  );
}

function candidateRemedy(candidates: readonly DiscoveredTrace[]): string {
  const shown = candidates.slice(0, 3).map(({ path }) => path);
  const more = candidates.length - shown.length;
  const paths =
    more === 0 ? shown.join(", ") : `${shown.join(", ")}, and ${more} more`;
  return `Found ${candidates.length} candidate ${candidates.length === 1 ? "trace file" : "trace files"}: ${paths}. Pass --traces <path>.`;
}

function evaluatorConfig(
  local: PipelineCommandOptions,
  gateThreshold: number | undefined,
): NonNullable<PipelineOptions["evaluator"]> {
  const provider = local.evaluator!;
  const scoring = {
    scorers: local.evaluatorScorer!,
    ...(local.evaluatorGateMetric === undefined
      ? {}
      : { gateMetric: local.evaluatorGateMetric }),
    ...(gateThreshold === undefined ? {} : { gateThreshold }),
  };
  if (provider !== "langfuse" && local.evaluatorPublicKeyEnv !== undefined) {
    throw invalidOption(
      "--evaluator-public-key-env requires --evaluator langfuse",
    );
  }
  if (
    provider !== "promptfoo" &&
    (local.evaluatorCommand !== undefined ||
      local.evaluatorConfig !== undefined)
  ) {
    throw invalidOption(
      "--evaluator-command and --evaluator-config require --evaluator promptfoo",
    );
  }
  if (provider === "braintrust") {
    if (local.evaluatorProjectId === undefined) {
      throw invalidOption(
        "--evaluator-project-id is required with --evaluator braintrust",
      );
    }
    return {
      provider,
      apiKeyEnv: local.evaluatorApiKeyEnv ?? "BRAINTRUST_API_KEY",
      baseUrl: local.evaluatorBaseUrl ?? "https://api.braintrust.dev",
      projectId: local.evaluatorProjectId,
      ...scoring,
    };
  }
  if (provider === "langsmith") {
    if (local.evaluatorProjectId === undefined) {
      throw invalidOption(
        "--evaluator-project-id must name the dataset used with --evaluator langsmith",
      );
    }
    return {
      provider,
      apiKeyEnv: local.evaluatorApiKeyEnv ?? "LANGSMITH_API_KEY",
      baseUrl: local.evaluatorBaseUrl ?? "https://api.smith.langchain.com",
      datasetId: local.evaluatorProjectId,
      ...scoring,
    };
  }
  if (provider === "langfuse") {
    if (local.evaluatorProjectId !== undefined) {
      throw invalidOption(
        "--evaluator-project-id is not used with --evaluator langfuse",
      );
    }
    return {
      provider,
      apiKeyEnv: local.evaluatorApiKeyEnv ?? "LANGFUSE_SECRET_KEY",
      publicKeyEnv: local.evaluatorPublicKeyEnv ?? "LANGFUSE_PUBLIC_KEY",
      baseUrl: local.evaluatorBaseUrl ?? "https://cloud.langfuse.com",
      ...scoring,
    };
  }
  if (
    local.evaluatorBaseUrl !== undefined ||
    local.evaluatorApiKeyEnv !== undefined ||
    local.evaluatorProjectId !== undefined ||
    local.evaluatorPublicKeyEnv !== undefined
  ) {
    throw invalidOption(
      "API and project options are not used with --evaluator promptfoo",
    );
  }
  if (local.evaluatorConfig === undefined) {
    throw invalidOption(
      "--evaluator-config is required with --evaluator promptfoo",
    );
  }
  return {
    provider,
    command: local.evaluatorCommand ?? "promptfoo",
    assertionsPath: local.evaluatorConfig,
    ...scoring,
  };
}

function parseCorpusSource(value: string): {
  readonly provider: "braintrust" | "langsmith" | "langfuse";
  readonly dataset: string;
} {
  const separator = value.indexOf(":");
  const provider = value.slice(0, separator);
  const dataset = value.slice(separator + 1);
  if (
    separator < 1 ||
    dataset.length === 0 ||
    !["braintrust", "langsmith", "langfuse"].includes(provider)
  ) {
    throw invalidOption(
      "--from must be braintrust:<dataset>, langsmith:<dataset>, or langfuse:<dataset>",
    );
  }
  return {
    provider: provider as "braintrust" | "langsmith" | "langfuse",
    dataset,
  };
}

function corpusImportConfig(
  source: ReturnType<typeof parseCorpusSource>,
  local: CorpusImportOptions,
) {
  if (source.provider !== "langfuse" && local.publicKeyEnv !== undefined) {
    throw invalidOption(
      "--public-key-env is only used with --from langfuse:<dataset>",
    );
  }
  if (source.provider === "braintrust") {
    return {
      ...source,
      baseUrl: local.baseUrl ?? "https://api.braintrust.dev",
      apiKeyEnv: local.apiKeyEnv ?? "BRAINTRUST_API_KEY",
    } as const;
  }
  if (source.provider === "langsmith") {
    return {
      ...source,
      baseUrl: local.baseUrl ?? "https://api.smith.langchain.com",
      apiKeyEnv: local.apiKeyEnv ?? "LANGSMITH_API_KEY",
    } as const;
  }
  return {
    ...source,
    baseUrl: local.baseUrl ?? "https://cloud.langfuse.com",
    apiKeyEnv: local.apiKeyEnv ?? "LANGFUSE_SECRET_KEY",
    publicKeyEnv: local.publicKeyEnv ?? "LANGFUSE_PUBLIC_KEY",
  } as const;
}

function resultSinkConfig(local: ExportCommandOptions) {
  if (local.to === "braintrust") {
    if (local.projectId === undefined) {
      throw invalidOption("--project-id is required with --to braintrust");
    }
    if (local.datasetId !== undefined || local.publicKeyEnv !== undefined) {
      throw invalidOption(
        "--dataset-id and --public-key-env are only used with --to langfuse",
      );
    }
    return {
      provider: local.to,
      baseUrl: local.baseUrl ?? "https://api.braintrust.dev",
      apiKeyEnv: local.apiKeyEnv ?? "BRAINTRUST_API_KEY",
      projectId: local.projectId,
    } as const;
  }
  if (local.datasetId === undefined) {
    throw invalidOption("--dataset-id is required with --to langfuse");
  }
  if (local.projectId !== undefined) {
    throw invalidOption("--project-id is only used with --to braintrust");
  }
  return {
    provider: local.to,
    baseUrl: local.baseUrl ?? "https://cloud.langfuse.com",
    apiKeyEnv: local.apiKeyEnv ?? "LANGFUSE_SECRET_KEY",
    publicKeyEnv: local.publicKeyEnv ?? "LANGFUSE_PUBLIC_KEY",
    datasetId: local.datasetId,
  } as const;
}

function collectOption(value: string, previous?: string[]): string[] {
  return [...(previous ?? []), value];
}

const PIPELINE_ARG_OPTIONS = [
  { flag: "--traces", key: "traces", kind: "path" },
  { flag: "--matchers", key: "matchers", kind: "path" },
  { flag: "--modeb-config", key: "modebConfig", kind: "path" },
  { flag: "--base-url", key: "baseUrl", kind: "value" },
  { flag: "--api-key-env", key: "apiKeyEnv", kind: "value" },
  { flag: "--route", key: "route", kind: "value" },
  { flag: "--judge-route", key: "judgeRoute", kind: "value" },
  { flag: "--max-cost-usd", key: "maxCostUsd", kind: "value" },
  { flag: "--max-concurrency", key: "maxConcurrency", kind: "value" },
  { flag: "--pricing-file", key: "pricingFile", kind: "path" },
  { flag: "--header", key: "header", kind: "repeated" },
  { flag: "--catalog-reference", key: "catalogReference", kind: "reference" },
  { flag: "--policy", key: "policy", kind: "path" },
  { flag: "--include-free", key: "includeFree", kind: "flag" },
  { flag: "--include-newer", key: "includeNewer", kind: "flag" },
  { flag: "--released-since", key: "releasedSince", kind: "value" },
  { flag: "--released-until", key: "releasedUntil", kind: "value" },
  { flag: "--candidate", key: "candidate", kind: "repeated" },
  { flag: "--approved-run", key: "approvedRun", kind: "value" },
  { flag: "--evaluator", key: "evaluator", kind: "value" },
  {
    flag: "--evaluator-base-url",
    key: "evaluatorBaseUrl",
    kind: "value",
  },
  {
    flag: "--evaluator-api-key-env",
    key: "evaluatorApiKeyEnv",
    kind: "value",
  },
  {
    flag: "--evaluator-public-key-env",
    key: "evaluatorPublicKeyEnv",
    kind: "value",
  },
  {
    flag: "--evaluator-project-id",
    key: "evaluatorProjectId",
    kind: "value",
  },
  {
    flag: "--evaluator-command",
    key: "evaluatorCommand",
    kind: "command",
  },
  {
    flag: "--evaluator-config",
    key: "evaluatorConfig",
    kind: "path",
  },
  {
    flag: "--evaluator-scorer",
    key: "evaluatorScorer",
    kind: "repeated",
  },
  {
    flag: "--evaluator-gate-metric",
    key: "evaluatorGateMetric",
    kind: "value",
  },
  {
    flag: "--evaluator-gate-threshold",
    key: "evaluatorGateThreshold",
    kind: "value",
  },
] as const satisfies readonly {
  flag: string;
  key: keyof PipelineCommandOptions;
  kind: "value" | "path" | "reference" | "command" | "flag" | "repeated";
}[];

export function pipelineArgv(options: PipelineCommandOptions): string[] {
  const args: string[] = [];
  for (const { flag, key, kind } of PIPELINE_ARG_OPTIONS) {
    const value = options[key];
    if (kind === "flag") {
      if (value === true) args.push(flag);
      continue;
    }
    if (kind === "repeated") {
      for (const item of (value as string[] | undefined) ?? []) {
        appendCliOption(args, flag, item);
      }
      continue;
    }
    if (typeof value !== "string") continue;
    appendCliOption(
      args,
      flag,
      kind === "path" || (kind === "reference" && !/^https?:\/\//iu.test(value))
        ? resolve(value)
        : kind === "command"
          ? detachedCommand(value)
          : value,
    );
  }
  return args;
}

async function startDetachedReplay(
  global: GlobalOptions,
  local: PipelineCommandOptions,
  runId: string,
): Promise<void> {
  const args = [
    fileURLToPath(import.meta.url),
    "--repo",
    resolve(global.repo),
    "--output",
    "json",
  ];
  if (global.store !== undefined) {
    args.push("--store", resolve(global.store));
  }
  args.push("replay", ...pipelineArgv(local));
  appendCliOption(args, "--internal-run-id", runId);

  await new Promise<void>((resolveSpawn, rejectSpawn) => {
    const child = spawn(process.execPath, args, {
      cwd: resolve(global.repo),
      detached: true,
      env: process.env,
      stdio: "ignore",
    });
    child.once("error", rejectSpawn);
    child.once("spawn", () => {
      child.unref();
      resolveSpawn();
    });
  });
}

function detachedCommand(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  return value.startsWith("./") ||
    value.startsWith("../") ||
    value.includes("/") ||
    value.includes("\\")
    ? resolve(value)
    : value;
}

function appendCliOption(
  args: string[],
  flag: string,
  value: string | undefined,
): void {
  if (value !== undefined) args.push(flag, value);
}

export async function executeCli(
  argv: readonly string[],
  io: CliIo = processIo,
  runtime: CliRuntime = processRuntime,
): Promise<number> {
  const handle = createProgram(io, runtime);
  try {
    await handle.program.parseAsync([...argv], { from: "user" });
    return handle.exitCode();
  } catch (error) {
    const outputIndex = argv.indexOf("--output");
    const mode = argv[outputIndex + 1];
    const reporter = new Reporter(
      mode === "json" || mode === "jsonl" ? mode : "human",
      io,
    );
    if (error instanceof CommanderError) {
      if (error.exitCode === 0) return 0;
      const usage = handle.usageOutput();
      if (reporter.mode === "human") {
        io.stderr(usage);
      } else {
        io.stderr(
          `${JSON.stringify({ code: "usage_error", message: usage.trim(), remedy: "Run rightmodeler --help (or <command> --help) for valid commands and options." })}\n`,
        );
      }
      return error.exitCode >= 10 ? error.exitCode : 10;
    }
    return reporter.error(error);
  }
}

// Windows looks up a bare command name such as git in the current folder before PATH, so a
// git.exe inside the analyzed repository would run instead of Git. This variable turns that
// lookup off for the CLI and every process it starts.
export function disableCurrentFolderLookup(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): void {
  if (platform === "win32") env.NoDefaultCurrentDirectoryInExePath ??= "1";
}

const isEntryPoint =
  process.argv[1] !== undefined &&
  fileURLToPath(import.meta.url) === realpathSync(process.argv[1]);

if (isEntryPoint) {
  disableCurrentFolderLookup(process.env, process.platform);
  process.exitCode = await executeCli(process.argv.slice(2));
}

export {
  approveDriftProposal,
  applySwaps,
  listApprovedSwapSets,
  listWatchablePullRequests,
  publishDriftProposal,
  readActiveDetachedReplay,
  rollbackSwaps,
  runDrift,
};
export type {
  ApproveDriftProposalOptions,
  ApplySwapsOptions,
  ApplySwapsResult,
  PipelineCommandOptions,
  PublishDriftProposalOptions,
  RollbackResult,
  RollbackSwapsOptions,
  RunDriftOptions,
};
