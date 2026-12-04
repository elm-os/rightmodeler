import "./test-utils/hermetic-home.js";

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { FsStore, readLedger, reportKey } from "@rightmodeler/core";
import { afterAll, describe, expect, it } from "vitest";

import {
  divergentAnswers,
  divergentCounts,
  execFileAsync,
  fixtureCopy,
  lastStderrEvent,
  lookupTableFixtureCopy,
  markDivergentAnswers,
  narrowDemoFixtureForApply,
  removeTemporaryDirectories,
  type RecordingStubProvider,
  runCli,
  secret,
  startGithubStub,
  startStub,
  storeText,
  warningMessages,
} from "./test-utils/e2e.js";

afterAll(removeTemporaryDirectories);

const apiKeyEnv = "RIGHTMODELER_REPORT_ONLY_E2E_API_KEY";
const tokenEnv = "RIGHTMODELER_REPORT_ONLY_E2E_GITHUB_TOKEN";
const githubToken = "github-report-only-e2e-token";
const env = { env: { [apiKeyEnv]: secret, [tokenEnv]: githubToken } };
const preferencePrompt =
  "You are a strict evaluation judge comparing two responses to the same request.";
const reportOnlyWarning =
  "Family summarize: acme/max-1 costs more than the recorded model acme/small-1 (3 vs 0.35 USD per million tokens); it is replayed, judged and reported, and rightmodeler will not open a pull request for it.";

interface FamilyOutcome {
  familyId: string;
  decisionDisplay: string;
  effectiveRecommendation: boolean;
  reportOnly?: Record<string, unknown>;
  screening?: Array<Record<string, unknown> & { preference?: unknown }>;
  preference?: Record<string, unknown>;
}

interface InitOutput {
  executedStages: string[];
  familyOutcomes: FamilyOutcome[];
  recommendationExists: boolean;
  reportOnlyExists: boolean;
}

// The summarize family on two call sites, acme/large-1 and acme/small-1, so
// acme/max-1 costs more than the recorded model at both.
async function reportOnlyFixture(label: string) {
  const { root, repo } = await fixtureCopy(label);
  const traces = await narrowDemoFixtureForApply(root, repo, "acme/small-1");
  return { root, repo, traces };
}

function initArgs(
  traces: string,
  repo: string,
  port: number,
  extra: readonly string[],
) {
  return [
    "init",
    "--traces",
    traces,
    "--base-url",
    `http://127.0.0.1:${port}/v1`,
    "--api-key-env",
    apiKeyEnv,
    ...extra,
    "--output",
    "json",
    "--repo",
    repo,
  ];
}

function preferenceRequests(stub: RecordingStubProvider) {
  return stub.getRequests().filter(({ messages }) => {
    const [first] = messages as Array<{ role: string; content: string }>;
    return (
      first?.role === "system" && first.content.startsWith(preferencePrompt)
    );
  });
}

async function report(repo: string) {
  return storeText(
    new FsStore(join(repo, ".rightmodeler")),
    reportKey("project", "report.md"),
  );
}

// apply and apply --dry-run both refuse a report-only family before any
// GitHub call that writes.
async function expectApplyRefused(repo: string) {
  const github = await startGithubStub(githubToken);
  try {
    for (const dryRun of [["--dry-run"], []]) {
      const applied = await runCli(
        [
          "apply",
          ...dryRun,
          "--owner",
          "acme",
          "--github-repo",
          "demo-app",
          "--github-base-url",
          `http://127.0.0.1:${github.port}`,
          "--github-token-env",
          tokenEnv,
          "--output",
          "json",
          "--repo",
          repo,
        ],
        env,
      );
      expect(applied.code, applied.stderr).toBe(1);
      expect(JSON.parse(applied.stdout)).toMatchObject({
        status: "refused",
        reasons: [
          {
            code: "candidate_costs_more",
            detail: {
              families: [{ familyId: "summarize", candidateId: "acme/max-1" }],
            },
          },
        ],
      });
    }
    expect(
      github
        .getHits()
        .filter(({ method }) =>
          ["POST", "PUT", "PATCH", "DELETE"].includes(method),
        ),
    ).toEqual([]);
  } finally {
    await github.close();
  }
}

describe("report-only candidates end to end", () => {
  it("run A: reports a named candidate that costs more as report only, and apply refuses it", async () => {
    const { repo, traces } = await reportOnlyFixture("report-only-run-a");
    const stub = await startStub();
    try {
      const result = await runCli(
        initArgs(traces, repo, stub.port, ["--candidate", "acme/max-1"]),
        env,
      );
      expect(result.code, result.stderr).toBe(0);
      expect(warningMessages(result.stderr, "report_only_candidate")).toEqual([
        reportOnlyWarning,
      ]);
      const output = JSON.parse(result.stdout) as InitOutput;
      expect(output).toMatchObject({
        recommendationExists: false,
        reportOnlyExists: true,
      });
      expect(output.familyOutcomes).toEqual([
        expect.objectContaining({
          familyId: "summarize",
          decisionDisplay: "recommend (report only)",
          effectiveRecommendation: false,
          reportOnly: {
            reason: "candidate_costs_more",
            candidateId: "acme/max-1",
            candidateUsdPerMillion: 3,
            recordedUsdPerMillion: 0.35,
          },
        }),
      ]);
      // The stub judge finds every answer equivalent, so nothing is asked.
      expect(preferenceRequests(stub)).toEqual([]);

      const reported = await runCli(
        ["report", "--output", "json", "--repo", repo],
        env,
      );
      expect(reported.code, reported.stderr).toBe(0);
      const [receipt] = (
        JSON.parse(reported.stdout) as {
          receipts: Array<{ familyId: string; costDeltaPct: number | null }>;
        }
      ).receipts;
      expect(receipt?.familyId).toBe("summarize");
      expect(receipt?.costDeltaPct).toBeGreaterThan(0);

      const text = await report(repo);
      expect(text).toContain(
        "\n| summarize | recommend (report only) | judge: 35/35 (100.0%) |",
      );
      expect(text).toContain("\n## Candidate screening (shortlist half)\n");
      expect(text).toContain(
        "\n| summarize | acme/max-1 | 3 | 35/35 (100.0%) | pass | winner on held-out cases: recommend (report only) | no differing cases |\n",
      );
      expect(text).toContain(
        "\n## Candidates that cost more than the recorded model\n",
      );
      expect(text).toMatch(
        /^\| summarize \| acme\/max-1 \| acme\/large-1 \(1\.5\), acme\/small-1 \(0\.35\) \| recommend \(report only\) \| 3 \| \$[\d.]+ vs \$[\d.]+ \| none \| no differing cases \|$/mu,
      );

      await expectApplyRefused(repo);
    } finally {
      await stub.close();
    }
  });

  it("run B: counts the judge's preference on exactly the cases the gate judge did not find equivalent, and a rerun asks nothing again", async () => {
    const {
      root,
      repo,
      traces: narrowed,
    } = await reportOnlyFixture("report-only-run-b");
    const traces = await markDivergentAnswers(root, narrowed);
    const stub = await startStub();
    const args = initArgs(traces, repo, stub.port, [
      "--candidate",
      "acme/max-1",
    ]);
    try {
      const result = await runCli(args, env);
      expect(result.code, result.stderr).toBe(0);
      expect(warningMessages(result.stderr, "report_only_candidate")).toEqual([
        reportOnlyWarning,
      ]);
      const storeRoot = join(repo, ".rightmodeler");

      const { shortlist: shortlistHalf, holdout: holdoutHalf } =
        await divergentCounts(storeRoot);

      const output = JSON.parse(result.stdout) as InitOutput;
      expect(output.reportOnlyExists).toBe(false);
      expect(output.recommendationExists).toBe(false);
      const [family] = output.familyOutcomes;
      expect(["reject", "inconclusive"]).toContain(family?.decisionDisplay);
      const readout = (
        half: typeof holdoutHalf,
        split: string,
      ): Record<string, unknown> => ({
        status: "measured",
        split,
        judgeModels: ["zeta/judge-1"],
        asked: half.asked,
        candidate: half.candidate,
        accepted: 0,
        noPreference: half.noPreference,
        inconsistent: 0,
        unanswered: 0,
        // The stub's replies are shorter than every accepted answer.
        candidateLongerWhenPreferred: 0,
      });
      expect(family?.preference).toMatchObject(readout(holdoutHalf, "holdout"));
      expect(family?.screening).toEqual([
        expect.objectContaining({
          candidateId: "acme/max-1",
          costsMore: true,
          outcome: "winner",
          preference: expect.objectContaining(
            readout(shortlistHalf, "shortlist"),
          ),
        }),
      ]);

      const ledger = await readLedger(new FsStore(storeRoot), "project");
      expect(ledger.assessments.filter(({ passed }) => !passed)).toHaveLength(
        divergentAnswers,
      );
      expect(ledger.preferences).toHaveLength(divergentAnswers);
      expect(preferenceRequests(stub)).toHaveLength(2 * divergentAnswers);

      const cell = (half: typeof holdoutHalf) =>
        `prefers candidate ${half.candidate} of ${half.asked} (accepted 0, no preference ${half.noPreference}, changed with order 0); too few decisive cases to indicate a preference; candidate answer longer in 0 of the ${half.candidate}`;
      const text = await report(repo);
      expect(text).toContain(
        `| summarize | acme/max-1 | 3 | ${35 - shortlistHalf.asked}/35 (`,
      );
      expect(text).toContain(` | ${cell(shortlistHalf)} |\n`);
      expect(text).toContain(` | zeta/judge-1 | ${cell(holdoutHalf)} |\n`);
      expect(text).toMatch(
        /^- summarize, acme\/max-1 \(held-out half\): prefers candidate [0-9a-f]{64}(?:, [0-9a-f]{64})*$/mu,
      );

      // The replay stage is finished, so the same command skips it and makes
      // no model call at all, preference calls included.
      const hits = stub.getHitCount();
      const rerun = await runCli(args, env);
      expect(rerun.code, rerun.stderr).toBe(0);
      expect((JSON.parse(rerun.stdout) as InitOutput).executedStages).toEqual(
        [],
      );
      expect(stub.getHitCount()).toBe(hits);
      expect(preferenceRequests(stub)).toHaveLength(2 * divergentAnswers);
      expect(
        (await readLedger(new FsStore(storeRoot), "project")).preferences,
      ).toHaveLength(divergentAnswers);
    } finally {
      await stub.close();
    }
  });

  it("shows the measured cost of a candidate that costs more and was not sent to the held-out half", async () => {
    const { repo, traces } = await reportOnlyFixture("report-only-screened");
    const stub = await startStub();
    try {
      const result = await runCli(
        initArgs(traces, repo, stub.port, [
          "--candidate",
          "acme/lite-1",
          "--candidate",
          "acme/max-1",
        ]),
        env,
      );
      // The cheaper candidate wins and is recommended.
      expect(result.code, result.stderr).toBe(1);
      const text = await report(repo);
      expect(text).toContain(
        "\n| summarize | acme/max-1 | 3 | 35/35 (100.0%) | pass | passed; not sent to the held-out half: a cheaper candidate passed |",
      );
      const row = text.match(
        /^\| summarize \| acme\/max-1 \| acme\/large-1 \(1\.5\), acme\/small-1 \(0\.35\) \| passed; not sent to the held-out half: a cheaper candidate passed \| 3 \| \$(0\.\d+) vs \$(0\.\d+) \|.*$/mu,
      );
      expect(row, text).not.toBeNull();
      expect(Number(row![1])).toBeGreaterThan(Number(row![2]));
    } finally {
      await stub.close();
    }
  });

  it("shortlists a newer model that costs more only with --include-newer, as report only", async () => {
    const { repo, traces } = await reportOnlyFixture("report-only-newer");
    // acme/max-1 is released after both recorded models, and acme/lite-1 is
    // outside the release window, so the cheaper lists leave nothing in common.
    const stub = await startStub({
      releasedDaysAgo: { "acme/lite-1": 200, "acme/max-1": 1 },
    });
    try {
      const estimate = (extra: readonly string[]) =>
        runCli(
          initArgs(traces, repo, stub.port, extra).map((arg) =>
            arg === "init" ? "estimate" : arg,
          ),
          env,
        );
      const withoutOption = await estimate([]);
      expect(withoutOption.code, withoutOption.stderr).toBe(2);
      expect(lastStderrEvent(withoutOption).code).toBe("no_recent_candidates");
      expect(withoutOption.stderr).not.toContain("acme/max-1");

      const estimated = await estimate(["--include-newer"]);
      expect(estimated.code, estimated.stderr).toBe(0);
      expect(
        warningMessages(estimated.stderr, "report_only_candidate"),
      ).toEqual([reportOnlyWarning]);
      const { shortlist } = JSON.parse(estimated.stdout) as {
        shortlist: Array<{ candidateIds: string[] }>;
      };
      expect(shortlist.map(({ candidateIds }) => candidateIds)).toEqual([
        expect.arrayContaining(["acme/max-1"]),
        expect.arrayContaining(["acme/max-1"]),
      ]);
      expect(stub.getHitCount()).toBe(0);

      const result = await runCli(
        initArgs(traces, repo, stub.port, ["--include-newer"]),
        env,
      );
      expect(result.code, result.stderr).toBe(0);
      expect(warningMessages(result.stderr, "report_only_candidate")).toEqual([
        reportOnlyWarning,
      ]);
      const output = JSON.parse(result.stdout) as InitOutput;
      expect(output).toMatchObject({
        recommendationExists: false,
        reportOnlyExists: true,
      });
      expect(output.familyOutcomes).toEqual([
        expect.objectContaining({
          decisionDisplay: "recommend (report only)",
          screening: [expect.objectContaining({ candidateId: "acme/max-1" })],
        }),
      ]);
      expect(stub.getRequests().map(({ model }) => model)).toContain(
        "acme/max-1",
      );
      const text = await report(repo);
      expect(text).toContain("\n- newer models at any price: included\n");
      expect(text).toContain("\n## Candidate screening (shortlist half)\n");
      expect(text).toContain(
        "\n## Candidates that cost more than the recorded model\n",
      );

      await expectApplyRefused(repo);
    } finally {
      await stub.close();
    }
  });
});

// Where report only meets main's lookup-table binding: every scanned model
// is null and filled from the reference cases by functionId, so apply cannot
// edit the call. The price check runs first, so a candidate that costs more
// is refused as report only, and a cheaper one reaches the edit and is
// refused because its model is set outside the call.
describe("report only on a lookup-table app", () => {
  const lookupCases = fileURLToPath(
    new URL(
      "../../../fixtures/reference-cases/lookup-table-app.jsonl",
      import.meta.url,
    ),
  );
  const textFamilies = ["enrich-keywords", "enrich-summary", "router"];

  async function applyLookupTable(repo: string) {
    const github = await startGithubStub(githubToken);
    const githubBaseUrl = `http://127.0.0.1:${github.port}`;
    try {
      const head = (
        await execFileAsync("git", ["-C", repo, "rev-parse", "HEAD"], {
          encoding: "utf8",
        })
      ).stdout.trim();
      const lib = join(repo, "src", "lib");
      const seeded = await fetch(`${githubBaseUrl}/__test/seed`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${githubToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          owner: "acme",
          repo: "lookup-table-app",
          defaultBranch: "main",
          sha: head,
          tree: {
            src: {
              lib: {
                "enrich.ts": await readFile(join(lib, "enrich.ts"), "utf8"),
                "models.ts": await readFile(join(lib, "models.ts"), "utf8"),
                "router.ts": await readFile(join(lib, "router.ts"), "utf8"),
              },
            },
          },
        }),
      });
      expect(seeded.status).toBe(201);
      const applied = await runCli(
        [
          "apply",
          "--dry-run",
          "--owner",
          "acme",
          "--github-repo",
          "lookup-table-app",
          "--github-base-url",
          githubBaseUrl,
          "--github-token-env",
          tokenEnv,
          "--output",
          "json",
          "--repo",
          repo,
        ],
        env,
      );
      expect(
        github
          .getHits()
          .filter(
            ({ method, path }) =>
              !path.startsWith("/__test/") &&
              ["POST", "PUT", "PATCH", "DELETE"].includes(method),
          ),
      ).toEqual([]);
      return applied;
    } finally {
      await github.close();
    }
  }

  for (const { candidate, label } of [
    { candidate: "acme/max-1", label: "costs more" },
    { candidate: "acme/small-1", label: "is cheaper" },
  ]) {
    it(`refuses a named candidate that ${label} with the matching reason`, async () => {
      const { repo } = await lookupTableFixtureCopy(
        `report-only-lookup-${candidate.slice("acme/".length)}`,
      );
      const stub = await startStub();
      let result;
      try {
        result = await runCli(
          initArgs(lookupCases, repo, stub.port, ["--candidate", candidate]),
          env,
        );
      } finally {
        await stub.close();
      }
      const pricier = candidate === "acme/max-1";
      expect(result.code, result.stderr).toBe(pricier ? 0 : 1);
      const output = JSON.parse(result.stdout) as InitOutput;
      expect(output).toMatchObject({
        recommendationExists: !pricier,
        reportOnlyExists: pricier,
      });
      const outcomes = output.familyOutcomes.filter(({ familyId }) =>
        textFamilies.includes(familyId),
      );
      expect(outcomes.map(({ familyId }) => familyId).sort()).toEqual(
        textFamilies,
      );
      for (const outcome of outcomes) {
        expect(outcome).toMatchObject(
          pricier
            ? {
                decisionDisplay: "recommend (report only)",
                effectiveRecommendation: false,
                reportOnly: {
                  reason: "candidate_costs_more",
                  candidateId: candidate,
                  candidateUsdPerMillion: 3,
                  recordedUsdPerMillion: 1.5,
                },
              }
            : { decisionDisplay: "recommend", effectiveRecommendation: true },
        );
      }

      const applied = await applyLookupTable(repo);
      expect(applied.code, applied.stderr).toBe(1);
      const refused = JSON.parse(applied.stdout) as {
        status: string;
        reasons: Array<{
          code: string;
          detail: {
            path?: string;
            families?: Array<{ familyId: string; candidateId: string }>;
          };
        }>;
      };
      expect(refused.status).toBe("refused");
      if (pricier) {
        expect(refused.reasons).toEqual([
          expect.objectContaining({
            code: "candidate_costs_more",
            detail: {
              families: textFamilies.map((familyId) => ({
                familyId,
                candidateId: candidate,
                candidateUsdPerMillion: 3,
                recordedUsdPerMillion: 1.5,
              })),
            },
          }),
        ]);
      } else {
        expect(refused.reasons.length).toBeGreaterThan(0);
        expect(refused.reasons.map(({ code }) => code)).toEqual(
          refused.reasons.map(() => "model_outside_call"),
        );
        expect(
          [...new Set(refused.reasons.map(({ detail }) => detail.path))].sort(),
        ).toEqual(["src/lib/enrich.ts", "src/lib/router.ts"]);
      }
    });
  }
});
