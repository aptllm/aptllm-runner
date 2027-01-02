import { test, expect } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
  readFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { load } from "./engine.js";
import { verify } from "./adapters.js";

const binary = process.env.APTLLM_NATIVE_BIN;
test.if(!!binary)(
  "native search, resume, revision isolation and cross-runtime replay",
  () => {
    const dir = mkdtempSync(join(tmpdir(), "aptllm-native-"));
    try {
      const repo = join(dir, "runner");
      execFileSync("git", ["clone", "--no-local", "-q", import.meta.dir, repo]);
      const call = (...args) =>
        JSON.parse(
          execFileSync(
            binary,
            ["--repo", repo, "--challenge", "rust-refinement", ...args],
            { stdio: "pipe", timeout: 45000 },
          ),
        );
      const run = () => call("--offline", "--evaluations", "5");
      const first = run();
      expect(first.proposals).toBe(2);
      expect(first.evaluations).toBeLessThanOrEqual(5);
      const file = join(repo, "challenges/rust-refinement/policy.json");
      writeFileSync(file, "uncommitted edit");
      const second = run();
      expect(second.start).toBe(2);
      expect(readFileSync(file, "utf8")).toBe("uncommitted edit");
      const journal = JSON.parse(readFileSync(first.journal, "utf8"));
      expect(journal.reviews).toHaveLength(2);
      expect(
        new Set(journal.trials.map((t) => JSON.stringify(t.point))).size,
      ).toBe(4);
      expect(() => call("--offline", "--policy", "[7,10]")).toThrow();
      expect(() => call("--pack", "5")).toThrow();
      const packet = call("--pack", "1");
      expect(
        verify(packet, load(repo, "rust-refinement"), "rust-refinement", 30)
          .matched,
      ).toBe(true);
      execFileSync("git", [
        "-C",
        repo,
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.invalid",
        "commit",
        "--allow-empty",
        "-qm",
        "New revision",
      ]);
      expect(() => call("--pack", "1")).toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
  100000,
);

test.if(!!binary)(
  "persistent adaptive cycles replay drafts without touching the checkout",
  () => {
    const repo = mkdtempSync(join(tmpdir(), "aptllm-session-"));
    try {
      const git = (...args) =>
        execFileSync("git", args, { cwd: repo, stdio: "pipe" });
      git("init", "-q");
      const subdir = join(repo, "challenges", "tiny");
      mkdirSync(subdir, { recursive: true });
      const manifest = {
        title: "Tiny grid",
        direction: "max",
        metric: "gain",
        inputs: ["eval.js"],
        solution: "point.json",
        evaluate: ["bun", "--no-env-file", "eval.js"],
        timeoutMs: 3000,
        bounds: [[0, 40, 1]],
        confirmation: {
          flag: "--confirm",
          guards: [{ metric: "cost", direction: "min", tolerance: 0 }],
        },
      };
      writeFileSync(join(subdir, "aptllm.json"), JSON.stringify(manifest));
      writeFileSync(join(repo, "point.json"), "[0]\n");
      const commit = (cost) => {
        writeFileSync(
          join(repo, "eval.js"),
          `const [x]=await Bun.file("point.json").json();
        console.log(JSON.stringify({score:x,metrics:{cost:${cost}}}));`,
        );
        git("add", "point.json", "eval.js", "challenges");
        git(
          "-c",
          "user.name=Test",
          "-c",
          "user.email=test@example.invalid",
          "commit",
          "-qm",
          "Fixture",
        );
      };
      commit("0");
      const run = (limit, ...extra) =>
        execFileSync(
          binary,
          [
            "--repo",
            repo,
            "--challenge",
            "tiny",
            "--offline",
            "--adaptive",
            "--cycles",
            String(limit),
            "--pause",
            "1",
            "--evaluations",
            "5",
            "--draft-seconds",
            "10",
            ...extra,
          ],
          { encoding: "utf8", stdio: "pipe", timeout: 30000 },
        )
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((s) => JSON.parse(s));
      const [first, draft] = run(1);
      expect(first.state).toBe("passed");
      expect(draft.state).toBe("draft-ready");
      const bundle = JSON.parse(readFileSync(join(draft.out, "review.json")));
      expect(bundle.validation).toBe("undeclared");
      expect(bundle.replayValidations).toBe(0);
      expect(bundle.preview.argv).not.toContain("--require-validation");
      expect(bundle.preview.argv.at(-1)).toBe("--dry-run");
      expect(readFileSync(join(draft.out, "PR.md"), "utf8")).toContain(
        "No validation command",
      );
      git("apply", "--check", join(draft.out, "candidate.patch"));
      expect(
        JSON.parse(readFileSync(join(draft.out, "review.json")))
          .replayEvaluations,
      ).toBe(4);
      expect(readFileSync(join(repo, "point.json"), "utf8")).toBe("[0]\n");
      const redraft = (trial) =>
        JSON.parse(
          execFileSync(
            binary,
            [
              "--repo",
              repo,
              "--challenge",
              "tiny",
              "--redraft",
              String(trial),
              "--draft-seconds",
              "10",
            ],
            { stdio: "pipe", timeout: 15000 },
          ),
        );
      const replay = redraft(first.winner);
      expect(replay.out).not.toBe(draft.out);
      expect(readFileSync(join(replay.out, "candidate.patch"), "utf8")).toBe(
        readFileSync(join(draft.out, "candidate.patch"), "utf8"),
      );
      expect(run(1)).toEqual([]);
      expect(run(2)[0].start).toBe(2);
      const journal = JSON.parse(readFileSync(first.journal));
      expect(journal.spent).toBe(2);
      expect(journal.trials[0].policy).toEqual([44, 85]);
      expect(journal.trials[1].policy).toEqual([25, 4]);
      expect(journal.trials[2].policy).toEqual([25, 4]);
      expect(() => run(3, "--policy", "[1,0]")).toThrow();
      commit("x");
      const rejected = run(1);
      expect(rejected).toHaveLength(1);
      expect(rejected[0].state).toBe("regression");
      expect(() => redraft(rejected[0].winner)).toThrow();
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  },
  60000,
);
