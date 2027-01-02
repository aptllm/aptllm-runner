import { test, expect } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { adapter } from "./adapters.js";
import { load } from "./engine.js";
import { compareRuns } from "./compare.js";

const solver = join(import.meta.dir, "solvers/sweep");

test("a committed strategy can be reused on a compatible challenge without modifying its rules", () => {
  const snapshot = load(import.meta.dir, "search");
  const strategy = adapter({ strategy: solver }, undefined, snapshot);
  expect(() =>
    adapter(
      { strategy: solver, bounds: "[[1,11,1],[5,100,1],[0,80,1]]" },
      undefined,
      snapshot,
    ),
  ).toThrow(/grid/);
  const narrowed = adapter(
    { strategy: solver, bounds: "[[1,5,1],[5,65,5],[0,40,1]]" },
    undefined,
    snapshot,
  );
  expect(narrowed.description.bounds[1][2]).toBe(5);
  expect(strategy.description.revision).toBe(snapshot.revision);
  expect(strategy.description.digest).toMatch(/^[0-9a-f]{64}$/);
  const proposal = strategy.propose(
    {
      attempt: 1,
      history: [{ point: [4, 25, 20], score: 1 }],
      parent: { candidate: snapshot.original },
    },
    performance.now() + 4000,
  );
  expect(JSON.parse(proposal.candidate)).toEqual([1, 25, 20]);
  expect(load(import.meta.dir, "search").benchmark).toBe(snapshot.benchmark);
});

test("paired runs use independent histories and keep local research separate from an opt-in lesson", () => {
  const root = mkdtempSync(join(tmpdir(), "solver-pair-"));
  try {
    const repo = join(root, "bench");
    execFileSync("git", ["clone", "--no-local", "-q", import.meta.dir, repo]);
    const cli = (...args) =>
      execFileSync(
        process.execPath,
        [
          "--no-env-file",
          join(import.meta.dir, "compare.js"),
          "--repo",
          repo,
          "--challenge",
          "search",
          "--evaluations",
          "7",
          "--seconds",
          "20",
          "--strategy",
          solver,
          ...args,
        ],
        { encoding: "utf8", stdio: "pipe", timeout: 60000 },
      );
    expect(() => cli("--evaluations", "0")).toThrow();
    expect(() => cli("--against", solver)).toThrow();
    expect(existsSync(join(repo, ".aptllm"))).toBe(false);
    const result = JSON.parse(
      cli("--runs", "2", "--usd-per-hour", "0.5", "--json"),
    );
    expect(result.benchmark).toBe(load(repo, "search").benchmark);
    expect(result.pairs).toHaveLength(2);
    const trials = result.pairs.flatMap((p) => p.runs);
    expect(new Set(trials.map((t) => t.project)).size).toBe(4);
    expect(result.pairs.map((p) => p.runs.map((t) => t.side))).toEqual([
      ["reference", "alternative"],
      ["alternative", "reference"],
    ]);
    const dbPath = join(repo, ".aptllm", "history.sqlite");
    expect(existsSync(dbPath)).toBe(true);
    for (const run of trials) {
      expect(run.elapsedMs).toBeGreaterThan(0);
      expect(run.estimatedUSD).toBeCloseTo(run.elapsedMs / 7200000, 9);
      expect(run.evaluations).toBeLessThanOrEqual(7);
      expect(run.trace[0].score).toBe(trials[0].trace[0].score);
      expect(run.trace[0].parent).toBeNull();
      expect(run.trace[1].parent).toBe(1);
      expect(run.trace.length).toBe(5);
      expect(run.trace.at(-1).best).toBe(run.best);
      if (run.state !== "passed") expect(run.confirmed).toBe(false);
    }
    expect(result.environment.arch).toBe(process.arch);
    expect(JSON.stringify(result)).not.toContain(root);
    const lesson = (topic, ...options) =>
      execFileSync(
        process.execPath,
        [
          "--no-env-file",
          join(import.meta.dir, "compare.js"),
          "--repo",
          repo,
          "--review",
          result.id,
          "--lesson",
          topic,
          ...options,
        ],
        { stdio: "pipe", encoding: "utf8" },
      );
    const note = lesson("exploration");
    expect(note).toContain(result.benchmark);
    expect(note).toContain("Exploration");
    expect(note).toContain("Selected policy");
    expect(note).toContain("Local report");
    expect(note).toContain(result.alternative.digest);
    expect(note).not.toContain("Coordinates");
    const detailed = lesson("exploration", "--include-points");
    expect(detailed).toContain("Coordinates");
    expect(detailed).toContain("4,25,20");
    expect(detailed).toContain("1,25,20");
    expect(detailed).not.toContain("elapsedMs");
    expect(detailed).not.toContain(root);
    expect(note).not.toMatch(
      /hypothesis:|\.sqlite|[A-Za-z]:\\|\/Users|\/private|tokens|apiKey|candidate":|@|\.git\b/,
    );
    expect(() => lesson("paste-private-log")).toThrow();
    const path = join(repo, ".aptllm", "comparisons", result.id + ".json");
    const original = readFileSync(path, "utf8");
    const changed = JSON.parse(original);
    const method = changed.pairs[0].runs[0];
    method.selectedDigest = "f".repeat(64);
    writeFileSync(path, JSON.stringify(changed));
    expect(() => lesson("exploration", "--include-points")).toThrow();
    method.side = "reference\n@sensitive";
    writeFileSync(path, JSON.stringify(changed));
    expect(() => lesson("exploration")).toThrow();
    writeFileSync(path, original);
    expect(lesson("exploration")).toBe(note);
    expect(
      execFileSync("git", ["-C", repo, "status", "--porcelain"], {
        encoding: "utf8",
      }),
    ).toBe("");
    expect(existsSync(dbPath)).toBe(true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 100000);

test("confirmation quality, trials and time rank separately only on a comparable pair", () => {
  const a = {
    baseline: 4,
    confirmed: true,
    validProposals: 2,
    side: "reference",
    selectedAt: 2,
    elapsedMs: 100,
    confirmation: { reference: 5, score: 3 },
  };
  const b = {
    ...a,
    side: "alternative",
    selectedAt: 3,
    elapsedMs: 60,
    confirmation: { reference: 5, score: 2 },
  };
  expect(compareRuns([a, b], "min")).toEqual({
    comparable: true,
    bestConfirmation: "alternative",
    fewerEvaluationsToSelection: "reference",
    shorterRun: "alternative",
  });
  expect(compareRuns([{ ...a, baseline: 3 }, b], "min").comparable).toBe(false);
  expect(compareRuns([{ ...a, validProposals: 0 }, b], "min").comparable).toBe(
    false,
  );
  expect(
    compareRuns([{ ...a, confirmation: { reference: 7, score: 3 } }, b], "min")
      .comparable,
  ).toBe(false);
  expect(
    compareRuns([a, { ...b, confirmed: false }], "min").bestConfirmation,
  ).toBe("reference");
  expect(
    compareRuns(
      [
        { ...a, confirmed: false },
        { ...b, confirmed: false },
      ],
      "min",
    ).bestConfirmation,
  ).toBeNull();
});
