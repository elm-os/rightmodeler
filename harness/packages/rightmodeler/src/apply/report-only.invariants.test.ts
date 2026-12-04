import "../test-utils/hermetic-home.js";

import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import {
  costsMoreThanRecorded,
  type ModelPricing,
  type StepRecord,
} from "@rightmodeler/core";
import { GATE_IDS, type FamilyVerdict } from "@rightmodeler/kernel";
import { afterAll, describe, expect, it } from "vitest";

import { createGithubClient } from "../github/index.js";
import { reportOnlyFor, runApply } from "../pipeline.js";
import {
  execFileAsync,
  fixtureCopy,
  jsonOutput,
  narrowDemoFixtureForApply,
  readStageArtifact,
  removeTemporaryDirectories,
  rewriteStageArtifact,
  runCli,
  secret,
  startGithubStub,
  startStub,
} from "../test-utils/e2e.js";
import {
  applicableVerdicts,
  applyListPrices,
  type ApplyCascadeStatus,
  type ApplyVerdict,
} from "./orchestrator.js";

afterAll(removeTemporaryDirectories);

const candidateId = "acme/large-2";
const decisions = ["recommend", "reject", "abstain", "inconclusive"] as const;
const cascadeStatuses: readonly ApplyCascadeStatus[] = [
  "confirmed",
  "not-required",
  "blocked",
  "isolated",
  "inconclusive",
];
const selectionStatuses = [
  "selected",
  "holdout_failed",
  "no_shortlist_passer",
  "confirmation_required",
] as const;
// USD per million tokens; null is a price the catalog does not give.
const prices = [0.5, 1, 2, null] as const;

type Price = (typeof prices)[number];

interface FamilyCase {
  readonly recorded: readonly Price[];
  readonly candidate: Price;
  readonly decision: (typeof decisions)[number];
  readonly gatesPass: boolean;
  readonly cascadeStatus: ApplyCascadeStatus;
  readonly selection: (typeof selectionStatuses)[number];
}

function pricing(price: Price): ModelPricing | null {
  return price === null ? null : { input: price / 1e6, output: price / 1e6 };
}

function familyPricing(familyCase: FamilyCase) {
  return {
    candidateId,
    candidate: pricing(familyCase.candidate),
    callSites: familyCase.recorded.map((price, index) => ({
      stepId: `step-${index}`,
      recordedPricing: pricing(price),
    })),
  };
}

function stepRecord(familyId: string, stepId: string): StepRecord {
  return {
    stepId,
    callSite: { path: `src/${stepId}.ts`, line: 1, matcherSlug: "literal" },
    family: familyId,
    replayMode: "single_shot",
    prefixProvenance: "external",
    riskTier: "low",
    capabilityRequirements: [],
    evaluatorLadder: ["deterministic"],
    currentModel: "acme/max-1",
    observedCostUsd: 0.01,
    downstreamStepIds: [],
    candidates: [],
    analysisHistory: [],
    status: "replayed",
    contentHash: "content-hash-1",
  };
}

function familyVerdict(
  familyId: string,
  decision: FamilyCase["decision"],
): FamilyVerdict {
  const common = {
    evidenceQuestionId: "evidence-question-1",
    corpusSplit: "holdout",
    familyId,
    candidateId,
    candidateFamily: "acme-large",
    caseIds: [],
    candidateCostUsd: 0,
    gatePolicyVersion: "gate-policy-7",
    referenceCeilingMultiplier: 1,
    evaluatorKinds: [],
    weakestEvaluatorKind: "judge",
    nExecutions: 20,
    nReviewTrials: 20,
    nTrajectories: 20,
    nDistinctSteps: 1,
    excludedExecutions: 0,
    excludedFraction: 0,
    assessmentAbsent: 0,
    assessmentAbsentReasons: [],
    worstCaseBound: 0.91,
    availability: {
      availableExecutions: 20,
      executions: 20,
      rate: 1,
      lowerBound: 0.9,
    },
    unsafeSubstitutions: 0,
    coveredEvidenceCases: 20,
    requiredAbstentions: 0,
    satisfiedRequiredAbstentions: 0,
  } as const;
  return decision === "abstain"
    ? {
        ...common,
        decision,
        abstainReason: {
          reason: "excluded_fraction_exceeded",
          observed: 1,
          required: 0,
        },
      }
    : { ...common, decision };
}

// Built the way prepareApply builds it: the swap goes to the selected
// candidate only, and the list prices come from the same helper.
function applyVerdict(familyId: string, familyCase: FamilyCase): ApplyVerdict {
  const prices = familyPricing(familyCase);
  return {
    verdict: familyVerdict(familyId, familyCase.decision),
    releaseGates: GATE_IDS.map((id) => ({
      id,
      pass: familyCase.gatesPass,
      reason: id,
    })),
    cascadeStatus: familyCase.cascadeStatus,
    evidence: { revision: "a".repeat(40), corpusVersionId: "corpus-1" },
    swaps:
      familyCase.selection === "selected"
        ? prices.callSites.map(({ stepId }) => ({
            stepRecord: stepRecord(familyId, stepId),
            fromModel: "acme/max-1",
            toModel: candidateId,
          }))
        : [],
    blastRadius: { familyId, files: [], downstreamFiles: [], owners: [] },
    caps: [],
    receipts: {
      winnerCostPerCaseUsd: null,
      incumbentCostPerCaseUsd: null,
      costDeltaPct: null,
      winnerLatencyP50Ms: null,
    },
    listPrices: applyListPrices(
      prices.candidateId,
      prices.candidate,
      prices.callSites,
    ),
  };
}

function* recordedPrices(): Generator<readonly Price[]> {
  for (const first of prices) {
    yield [first];
    for (const second of prices) yield [first, second];
  }
}

function* familyCases(): Generator<FamilyCase> {
  for (const recorded of recordedPrices())
    for (const candidate of prices)
      for (const decision of decisions)
        for (const gatesPass of [true, false])
          for (const cascadeStatus of cascadeStatuses)
            for (const selection of selectionStatuses)
              yield {
                recorded,
                candidate,
                decision,
                gatesPass,
                cascadeStatus,
                selection,
              };
}

// A smaller status set for the second family, so the two-family product
// stays bounded while every price pairing is still covered.
function* pairedFamilyCases(): Generator<FamilyCase> {
  for (const recorded of recordedPrices())
    for (const candidate of prices)
      for (const [decision, cascadeStatus, selection] of [
        ["recommend", "confirmed", "selected"],
        ["recommend", "not-required", "holdout_failed"],
        ["recommend", "blocked", "selected"],
        ["reject", "confirmed", "selected"],
      ] as const)
        yield {
          recorded,
          candidate,
          decision,
          gatesPass: true,
          cascadeStatus,
          selection,
        };
}

// Cases where a call site has no recorded price and the family still reaches
// `selected`, so the domain provably exercises the unknown-price rule.
let selectedWithUnpricedCallSite = 0;

function checkInvariant(cases: readonly FamilyCase[]): void {
  const verdicts = cases.map((familyCase, index) =>
    applyVerdict(`family-${index}`, familyCase),
  );
  const split = applicableVerdicts(verdicts);
  const selectedIds = new Set(
    split.selected.map(({ verdict }) => verdict.familyId),
  );
  const reportOnlyIds = new Set(
    split.reportOnly.map(({ verdict }) => verdict.familyId),
  );
  const unknownIds = new Set(
    split.unknownPrice.map(({ verdict }) => verdict.familyId),
  );
  cases.forEach((familyCase, index) => {
    const familyId = `family-${index}`;
    // The rule, stated on the case itself: compare only against call sites
    // whose recorded price is known.
    const { candidate, recorded } = familyCase;
    const known = recorded.filter((price) => price !== null);
    const pricier =
      candidate !== null && known.some((price) => candidate > price);
    const unknown = candidate === null || known.length === 0;
    const applicable =
      familyCase.decision === "recommend" &&
      (familyCase.cascadeStatus === "confirmed" ||
        familyCase.cascadeStatus === "not-required");
    const context = JSON.stringify({ familyId, cases });

    // I2: a candidate above a known recorded price, or one that cannot be
    // compared with any recorded price, never reaches a pull request.
    if (pricier || unknown)
      expect(selectedIds.has(familyId), context).toBe(false);
    // The shared price helper agrees with the rule at every known call site.
    expect(
      familyPricing(familyCase).callSites.some(
        ({ recordedPricing }) =>
          costsMoreThanRecorded(pricing(candidate), recordedPricing) === true,
      ),
      context,
    ).toBe(pricier);
    if (selectedIds.has(familyId) && recorded.includes(null))
      selectedWithUnpricedCallSite += 1;
    // The outcome label and apply agree on what costs more.
    expect(
      reportOnlyFor(familyPricing(familyCase)) !== undefined,
      context,
    ).toBe(pricier);
    expect(selectedIds.has(familyId), context).toBe(
      applicable && !pricier && !unknown,
    );
    expect(reportOnlyIds.has(familyId), context).toBe(applicable && pricier);
    expect(unknownIds.has(familyId), context).toBe(
      applicable && !pricier && unknown,
    );
  });
}

describe("report-only apply guard (I2)", () => {
  it("exhaustive: only a candidate not above any known recorded price is selected for one family", () => {
    selectedWithUnpricedCallSite = 0;
    let checked = 0;
    for (const familyCase of familyCases()) {
      checkInvariant([familyCase]);
      checked += 1;
    }
    expect(checked).toBe(20 * 4 * 4 * 2 * 5 * 4);
    expect(selectedWithUnpricedCallSite).toBeGreaterThan(0);
  });

  it("exhaustive: only a candidate not above any known recorded price is selected for two families", () => {
    selectedWithUnpricedCallSite = 0;
    const paired = [...pairedFamilyCases()];
    let checked = 0;
    for (const first of paired) {
      for (const second of paired) {
        checkInvariant([first, second]);
        checked += 1;
      }
    }
    expect(checked).toBe((20 * 4 * 4) ** 2);
    expect(selectedWithUnpricedCallSite).toBeGreaterThan(0);
  });

  it("refuses through runApply with a real store and opens no branch or pull request", async () => {
    const { root, repo } = await fixtureCopy("report-only-apply");
    const traces = await narrowDemoFixtureForApply(root, repo);
    const provider = await startStub();
    const githubToken = "github-report-only-token";
    const tokenEnv = "RIGHTMODELER_REPORT_ONLY_GITHUB_TOKEN";
    const apiKeyEnv = "RIGHTMODELER_REPORT_ONLY_API_KEY";
    const github = await startGithubStub(githubToken);
    const githubBaseUrl = `http://127.0.0.1:${github.port}`;
    const storeRoot = join(repo, ".rightmodeler");
    process.env[tokenEnv] = githubToken;
    try {
      const head = (
        await execFileAsync("git", ["-C", repo, "rev-parse", "HEAD"], {
          encoding: "utf8",
        })
      ).stdout.trim();
      const seeded = await fetch(`${githubBaseUrl}/__test/seed`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${githubToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          owner: "acme",
          repo: "demo-app",
          defaultBranch: "main",
          sha: head,
          tree: {
            src: {
              "extract.ts": await readFile(
                join(repo, "src/extract.ts"),
                "utf8",
              ),
              "summarize.ts": await readFile(
                join(repo, "src/summarize.ts"),
                "utf8",
              ),
            },
          },
        }),
      });
      expect(seeded.status).toBe(201);
      const initialized = await runCli(
        [
          "init",
          "--traces",
          traces,
          "--base-url",
          `http://127.0.0.1:${provider.port}/v1`,
          "--api-key-env",
          apiKeyEnv,
          "--output",
          "json",
          "--repo",
          repo,
        ],
        { env: { [apiKeyEnv]: secret } },
      );
      expect(initialized.code, initialized.stderr).toBe(1);
      expect(jsonOutput(initialized)).toMatchObject({
        recommendationExists: true,
        reportOnlyExists: false,
      });
      const apply = (dryRun: boolean) =>
        runApply({
          repo,
          githubClient: createGithubClient({
            baseUrl: githubBaseUrl,
            tokenEnv,
          }),
          owner: "acme",
          githubRepo: "demo-app",
          dryRun,
        });
      const githubWrites = () =>
        github
          .getHits()
          .filter(
            ({ method, path }) =>
              !path.startsWith("/__test/") &&
              ["POST", "PUT", "PATCH", "DELETE"].includes(method),
          );

      // The untouched evidence would open a pull request.
      await expect(apply(true)).resolves.toMatchObject({
        status: "dry_run",
        reportOnlyFamilies: [],
      });

      // Lower one call site's recorded price below the candidate's. The stored
      // family outcome still says effectiveRecommendation and carries no
      // reportOnly, so the refusal comes from the list prices alone.
      await rewriteStageArtifact(storeRoot, "replay", (artifact) => ({
        ...artifact,
        candidates: (artifact.candidates as Array<Record<string, unknown>>).map(
          (assignment, index) =>
            index === 0
              ? {
                  ...assignment,
                  currentPricing: { input: 1e-12, output: 1e-12 },
                }
              : assignment,
        ),
      }));
      for (const dryRun of [true, false]) {
        await expect(apply(dryRun)).resolves.toMatchObject({
          status: "refused",
          reasons: [
            {
              code: "candidate_costs_more",
              detail: {
                families: [
                  { familyId: "summarize", recordedUsdPerMillion: 0.000_001 },
                ],
              },
            },
          ],
        });
      }
      const cliDryRun = await runCli([
        "apply",
        "--owner",
        "acme",
        "--github-repo",
        "demo-app",
        "--github-base-url",
        githubBaseUrl,
        "--github-token-env",
        tokenEnv,
        "--dry-run",
        "--output",
        "json",
        "--repo",
        repo,
      ]);
      expect(cliDryRun.code).toBe(1);
      expect(jsonOutput(cliDryRun)).toMatchObject({
        status: "refused",
        reasons: [{ code: "candidate_costs_more" }],
      });

      // One call site without a recorded price (left out, or null) and the
      // other still known and above the candidate: the swap proceeds, as in
      // 0.6.5.
      for (const unpriced of [{ currentPricing: null }, {}]) {
        await rewriteStageArtifact(storeRoot, "replay", (artifact) => ({
          ...artifact,
          candidates: (
            artifact.candidates as Array<Record<string, unknown>>
          ).map(({ currentPricing, ...assignment }, index) =>
            index === 0
              ? { ...assignment, ...unpriced }
              : { ...assignment, currentPricing },
          ),
        }));
        await expect(apply(true)).resolves.toMatchObject({
          status: "dry_run",
          reportOnlyFamilies: [],
        });
      }

      // No call site has a known recorded price: refuse.
      await rewriteStageArtifact(storeRoot, "replay", (artifact) => ({
        ...artifact,
        candidates: (artifact.candidates as Array<Record<string, unknown>>).map(
          (assignment) => ({ ...assignment, currentPricing: null }),
        ),
      }));
      await expect(apply(false)).resolves.toMatchObject({
        status: "refused",
        reasons: [{ code: "candidate_price_unknown" }],
      });

      expect(githubWrites()).toEqual([]);
      expect(
        github
          .getHits()
          .filter(
            ({ method, path }) =>
              method === "POST" &&
              (path.endsWith("/git/refs") || path.endsWith("/pulls")),
          ),
      ).toEqual([]);
    } finally {
      delete process.env[tokenEnv];
      await Promise.all([provider.close(), github.close()]);
    }
  });

  it("compares only known recorded prices across three call sites of a real store", async () => {
    const { root, repo } = await fixtureCopy("report-only-three-sites");
    const traces = await narrowDemoFixtureForApply(root, repo);
    // A third call site of the same family on a third recorded model.
    await writeFile(
      join(repo, "src", "classify.ts"),
      [
        'import { generateText } from "ai";',
        "",
        "export async function classify(ticket: string) {",
        "  return generateText({",
        '    model: "yotta/judge-2",',
        "    prompt: `Classify the ticket: ${ticket}`,",
        "  });",
        "}",
        "",
      ].join("\n"),
    );
    const spans = JSON.parse(await readFile(traces, "utf8")) as Array<{
      attributes: Record<string, unknown>;
    }>;
    await writeFile(
      traces,
      JSON.stringify(
        spans.map((span, index) =>
          index % 3 === 2
            ? {
                ...span,
                attributes: {
                  ...span.attributes,
                  "gen_ai.request.model": "yotta/judge-2",
                  "gen_ai.response.model": "yotta/judge-2",
                },
              }
            : span,
        ),
      ),
    );
    await execFileAsync("git", ["-C", repo, "add", "--all"]);
    await execFileAsync("git", [
      "-C",
      repo,
      "commit",
      "--message",
      "Add a third call site",
    ]);
    const provider = await startStub();
    const apiKeyEnv = "RIGHTMODELER_THREE_SITES_API_KEY";
    const githubToken = "github-three-sites-token";
    const tokenEnv = "RIGHTMODELER_THREE_SITES_GITHUB_TOKEN";
    const github = await startGithubStub(githubToken);
    const githubBaseUrl = `http://127.0.0.1:${github.port}`;
    const storeRoot = join(repo, ".rightmodeler");
    process.env[tokenEnv] = githubToken;
    try {
      const head = (
        await execFileAsync("git", ["-C", repo, "rev-parse", "HEAD"], {
          encoding: "utf8",
        })
      ).stdout.trim();
      const sources = ["classify.ts", "extract.ts", "summarize.ts"];
      const seeded = await fetch(`${githubBaseUrl}/__test/seed`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${githubToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          owner: "acme",
          repo: "demo-app",
          defaultBranch: "main",
          sha: head,
          tree: {
            src: Object.fromEntries(
              await Promise.all(
                sources.map(async (name) => [
                  name,
                  await readFile(join(repo, "src", name), "utf8"),
                ]),
              ),
            ),
          },
        }),
      });
      expect(seeded.status).toBe(201);
      const initialized = await runCli(
        [
          "init",
          "--traces",
          traces,
          "--base-url",
          `http://127.0.0.1:${provider.port}/v1`,
          "--api-key-env",
          apiKeyEnv,
          "--output",
          "json",
          "--repo",
          repo,
        ],
        { env: { [apiKeyEnv]: secret } },
      );
      expect(initialized.code, initialized.stderr).toBe(1);
      expect(jsonOutput(initialized)).toMatchObject({
        recommendationExists: true,
        reportOnlyExists: false,
      });
      const original = (await readStageArtifact(storeRoot, "replay"))
        .candidates as Array<Record<string, unknown>>;
      expect(original).toHaveLength(3);

      // The first call site keeps a recorded price (as written, or lowered
      // below the candidate's), the second has none written and the third
      // has null, as a 0.6.5 store writes for a model the catalog does not
      // price.
      const writeRecorded = (first: "known" | "lowered" | "null") =>
        rewriteStageArtifact(storeRoot, "replay", (artifact) => ({
          ...artifact,
          candidates: original.map(
            ({ currentPricing, ...assignment }, index) =>
              index === 0
                ? {
                    ...assignment,
                    currentPricing:
                      first === "known"
                        ? currentPricing
                        : first === "lowered"
                          ? { input: 1e-12, output: 1e-12 }
                          : null,
                  }
                : index === 2
                  ? { ...assignment, currentPricing: null }
                  : assignment,
          ),
        }));
      const apply = (dryRun: boolean) =>
        runApply({
          repo,
          githubClient: createGithubClient({
            baseUrl: githubBaseUrl,
            tokenEnv,
          }),
          owner: "acme",
          githubRepo: "demo-app",
          dryRun,
        });

      await writeRecorded("lowered");
      for (const dryRun of [true, false]) {
        await expect(apply(dryRun)).resolves.toMatchObject({
          status: "refused",
          reasons: [
            {
              code: "candidate_costs_more",
              detail: {
                families: [
                  {
                    familyId: "summarize",
                    candidateId: "acme/lite-1",
                    recordedUsdPerMillion: 0.000_001,
                  },
                ],
              },
            },
          ],
        });
      }

      await writeRecorded("null");
      for (const dryRun of [true, false]) {
        await expect(apply(dryRun)).resolves.toMatchObject({
          status: "refused",
          reasons: [{ code: "candidate_price_unknown" }],
        });
      }
      expect(
        github
          .getHits()
          .filter(
            ({ method, path }) =>
              !path.startsWith("/__test/") &&
              ["POST", "PUT", "PATCH", "DELETE"].includes(method),
          ),
      ).toEqual([]);

      // The candidate is cheaper than the one known recorded price: the swap
      // proceeds on all three call sites, as in 0.6.5.
      await writeRecorded("known");
      await expect(apply(true)).resolves.toMatchObject({
        status: "dry_run",
        files: sources.map((name) => `src/${name}`),
        reportOnlyFamilies: [],
      });
      await expect(apply(false)).resolves.toMatchObject({
        status: "applied",
        reportOnlyFamilies: [],
      });
    } finally {
      delete process.env[tokenEnv];
      await Promise.all([provider.close(), github.close()]);
    }
  });
});
