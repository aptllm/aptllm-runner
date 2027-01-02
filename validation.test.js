import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { command, experiment, hash, journal, load, score } from "./engine.js";
import { campaign, draft } from "./review.js";
import { pack, verify } from "./adapters.js";

const binary = process.env.APTLLM_NATIVE_BIN;
const limits = { scope: "gate", task: "reduce", evaluations: 5, seconds: 15 };
function fixture(run) {
  const repo = mkdtempSync(join(tmpdir(), "aptllm-validation-"));
  const options = { cwd: repo, stdio: "pipe", timeout: 30000 };
  const git = (...args) => execFileSync("git", args, options);
  const write = (name, body) => writeFileSync(join(repo, name), body);
  const manifest = {
    title: "Workers",
    metric: "workers",
    solution: "workers.json",
    direction: "min",
    inputs: ["score.js", "check.js"],
    evaluate: ["bun", "--no-env-file", "score.js"],
    validate: ["bun", "--no-env-file", "check.js"],
    timeoutMs: 3000,
    proposalInputs: ["try.js"],
    propose: ["bun", "--no-env-file", "try.js"],
    bounds: [[1, 3, 1]],
    confirmation: { flag: "--confirm" },
  };
  function commit(changes = {}) {
    write(
      "challenges/gate/aptllm.json",
      JSON.stringify({ ...manifest, ...changes }),
    );
    git("add", "challenges", "workers.json", "score.js", "check.js", "try.js");
    git(
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.invalid",
      "commit",
      "-qm",
      "Gate",
    );
  }
  const native = (...args) =>
    JSON.parse(execFileSync(binary, ["--challenge", "gate", ...args], options));
  try {
    git("init", "-q");
    mkdirSync(join(repo, "challenges/gate"), { recursive: true });
    write("workers.json", "[3]");
    write(
      "score.js",
      'console.log(JSON.stringify({score:(await Bun.file("workers.json").json())[0]}))',
    );
    write(
      "check.js",
      'if((await Bun.file("workers.json").json())[0]<2)process.exit(1)',
    );
    write(
      "try.js",
      'const {attempt}=await Bun.stdin.json();console.log(JSON.stringify({candidate:attempt===1?"[1]":"[2]",hypothesis:"fewer workers"}))',
    );
    commit();
    run({ repo, commit, write, native, git, manifest });
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
}

// aptllm --challenge gate check, with the exact file bytes above.
const fingerprint =
  "cc8d1f1388674e84405f7bf4b6fc84e12249a8076a470a142c96c751940344ab";
function expectValidatedPreview(dir, revision) {
  const data = JSON.parse(readFileSync(join(dir, "review.json")));
  const text = readFileSync(join(dir, "PR.md"), "utf8");
  const confirmationFingerprint =
    "cb9ad39b18431eb5fadb80f8a8424a4d512bd30484f98647164f6047aeefe32d";
  const argv = [
    "aptllm",
    "--challenge",
    "gate",
    "--expect-benchmark",
    fingerprint,
    "review",
    "--base",
    revision,
    "--require-validation",
    "--expect-confirmation",
    confirmationFingerprint,
    "--dry-run",
  ];
  expect(data.validation).toBe("passed");
  expect(data.replayValidations).toBe(4);
  expect(data.replayEvaluations).toBe(4);
  expect(data.preview).toEqual({
    challenge: "gate",
    base: revision,
    benchmark: fingerprint,
    confirmationFingerprint,
    baseSha256: hash("[3]"),
    workingSha256: hash("[2]"),
    argv,
    command: argv.join(" "),
  });
  expect(text).toContain(argv.join(" "));
  expect(text).toContain("Required validation passed");
  expect(text).toContain("candidate.patch");
  expect(text).not.toContain("check.js");
  expect(text).not.toContain("--expect-plan");
}
const unvalidated =
  "0cd751b679498540bb625fc84ab1a12211a1ed647133672bf743b259eadf898d";
test("validation participates in the CLI identity and gates every scored attempt", () => {
  fixture(({ repo, commit, manifest, git }) => {
    const snap = load(repo, "gate");
    const db = journal(":memory:");
    try {
      const result = campaign(snap, db, limits);
      const [base, invalid, good] = db.history(limits.scope);
      expect([base.score, invalid.score, good.score]).toEqual([3, null, 2]);
      expect(invalid.accepted).toBe(false);
      expect(invalid.error).toMatch(/validation/i);
      expect(result.validProposals).toBe(1);
      expect(result.review.state).toBe("passed");
      expect(result.review.benchmark).toBe(fingerprint);
      expect(result.review.candidate.score).toBe(2);
      expect(() => pack(invalid, snap, "gate")).toThrow();
      expect(() =>
        experiment(snap, db, { ...limits, from: invalid, evaluations: 1 }),
      ).toThrow(/validation/i);
      const packet = pack(good, snap, "gate");
      expect(verify(packet, snap, "gate", 5).matched).toBe(true);
      expect(() =>
        verify(
          { ...packet, candidate: "[1]", digest: hash("[1]"), score: 1 },
          snap,
          "gate",
          5,
        ),
      ).toThrow(/validation/i);
      const out = join(repo, "review");
      draft(snap, db, limits.scope, good.id, out, 10);
      expectValidatedPreview(out, snap.revision);
      git("apply", "--check", join(out, "candidate.patch"));
      // Pre-validation reviews and even a mislabelled passing decision must fail closed.
      for (const benchmark of [unvalidated, fingerprint]) {
        const id = crypto.randomUUID();
        db.save({ ...invalid, id, score: 1 });
        db.review({
          ...result.review,
          benchmark,
          winner: id,
          digest: invalid.digest,
          candidate: { score: 1, metrics: {} },
          development: { baseline: 3, best: 1 },
        });
        const dest = join(repo, id);
        expect(() => draft(snap, db, limits.scope, id, dest, 10)).toThrow();
        expect(existsSync(dest)).toBe(false);
      }
      commit({ validate: [...manifest.validate, "--strict"] });
      expect(load(repo, "gate").benchmark).not.toBe(fingerprint);
      commit({ validate: undefined });
      expect(load(repo, "gate").benchmark).toBe(unvalidated);
    } finally {
      db.close();
    }
  });
}, 30000);

test.if(!!binary)(
  "native invalid attempts consume budget but cannot lead, pack or redraft",
  () => {
    fixture(({ repo, native, commit, manifest, git }) => {
      const search = () => native("--offline", "--evaluations", "5");
      const review = search();
      expect(review.best).toBe(2);
      expect(review.state).toBe("passed");
      expect(review.evaluations).toBe(5);
      expect(review.confirmation.score).toBe(2);
      const history = JSON.parse(readFileSync(review.journal));
      expect(history.trials.map((t) => t.score)).toEqual([2, null]);
      expect(history.trials[1].error).toMatch(/validation/i);
      const valid = native("--pack", "1");
      expect(valid.benchmark).toBe(fingerprint);
      expect(verify(valid, load(repo, "gate"), "gate", 5).matched).toBe(true);
      const redraft = (n) =>
        native("--redraft", String(n), "--draft-seconds", "10");
      const ready = redraft(1);
      expectValidatedPreview(
        ready.out,
        git("rev-parse", "HEAD").toString().trim(),
      );
      git("apply", "--check", join(ready.out, "candidate.patch"));
      expect(() => redraft(2)).toThrow();
      expect(() => native("--pack", "2")).toThrow();
      // A saved, passing candidate must still pass the command on replay.
      history.trials[1].score = 1;
      history.reviews[0] = {
        ...review,
        best: 1,
        candidate: [1],
        winner: 2,
        confirmation: { ...review.confirmation, score: 1 },
      };
      writeFileSync(review.journal, JSON.stringify(history));
      expect(() => redraft(2)).toThrow(/validation/i);
      delete history.settings.benchmark;
      writeFileSync(review.journal, JSON.stringify(history));
      expect(() => native("--pack", "1")).toThrow();
      expect(() => redraft(1)).toThrow();
      expect(() => search()).toThrow();
      commit({ validate: [...manifest.validate, "--strict"] });
      search();
      const changed = native("--pack", "1");
      expect(changed.benchmark).not.toBe(fingerprint);
      expect(changed.benchmark).toBe(load(repo, "gate").benchmark);
    });
  },
  30000,
);

test("malformed and unsupported contracts stop before search", () => {
  fixture(({ repo, commit, native, manifest }) => {
    for (const unsupported of [
      { validate: null },
      { validate: [] },
      { validate: [" "] },
      { validate: "test" },
      { validate: ["bun", 1] },
      { tests: ["test"] },
      { seeds: [1, 2] },
      { evaluate: { command: manifest.evaluate, editable: ["second.js"] } },
      { inputs: { shared: "list.json" } },
      { status: "guard" },
      { volunteer: { kind: "linear-ranking-v1", cases: "data" } },
      { title: undefined },
      { title: " " },
      { objective: 0 },
      { ideas: [" "] },
      { ideas: Array(33).fill("try fewer") },
      { propose: [] },
      { proposalInputs: [null] },
      { volunteer: { kind: "unknown" }, validate: undefined },
    ]) {
      commit(unsupported);
      expect(() => load(repo, "gate")).toThrow();
      if (binary)
        expect(() => native("--offline", "--evaluations", "5")).toThrow();
    }
    expect(existsSync(join(repo, ".aptllm"))).toBe(false);
  });
}, 30000);

test("a fixed input that exceeds the CLI limit cannot enter a campaign", () => {
  fixture(({ repo, commit, write, native }) => {
    write("score.js", " ".repeat(1048577));
    commit();
    expect(() => load(repo, "gate")).toThrow(/input/i);
    if (binary)
      expect(() => native("--offline", "--evaluations", "5")).toThrow(/input/i);
    expect(existsSync(join(repo, ".aptllm"))).toBe(false);
  });
});

test("a proposer or a saved artifact cannot expand the challenge grid", () => {
  fixture(({ repo, write, commit, native }) => {
    write(
      "try.js",
      'console.log(JSON.stringify({candidate:"[2.5]",hypothesis:"fractional workers"}))',
    );
    commit();
    const snap = load(repo, "gate");
    const db = journal(":memory:");
    try {
      expect(() => campaign(snap, db, limits)).toThrow(/No valid/);
      expect(db.history(limits.scope)[1].score).toBeNull();
      for (const candidate of ["[2.5]", "[4]", "2", "[3,1]", "[3]\0"]) {
        expect(() =>
          command(snap, candidate, performance.now() + 4000),
        ).toThrow();
      }
      const bad = { candidate: "[2.5]", digest: hash("[2.5]"), score: 2.5 };
      expect(() => pack(bad, snap, "gate")).toThrow(/grid/);
      if (binary) {
        expect(() =>
          native("--offline", "--bounds", "[[1,4,0.5]]", "--evaluations", "5"),
        ).toThrow(/grid/);
        expect(
          native(
            "--offline",
            "--series",
            "subset",
            "--bounds",
            "[[2,3,1]]",
            "--evaluations",
            "5",
          ).best,
        ).toBe(2);
      }
    } finally {
      db.close();
    }
  });
}, 30000);

test("review previews bind executable inputs, ordered fixtures and canonical guard tolerances", () => {
  fixture(({ repo, native, commit, write }) => {
    const first = "challenges/gate/second.json";
    const last = "challenges/gate/first.json";
    write(first, "[2]");
    write(last, "[1]");
    const tolerances = [0, 1, 0.000001, 1e-7, 1e21, 1.0000000000000002];
    const guards = tolerances.map((tolerance, i) => ({
      metric: "cost" + i,
      direction: "min",
      tolerance,
    }));
    const metrics = Object.fromEntries(guards.map((g) => [g.metric, 1]));
    write(
      "score.js",
      'console.log(JSON.stringify({score:(await Bun.file("workers.json").json())[0],metrics:' +
        JSON.stringify(metrics) +
        "}))",
    );
    for (const path of [first, "score.js"]) chmodSync(join(repo, path), 0o755);
    commit({
      confirmation: {
        inputs: [first, last],
        flag: "--confirmation",
        guards: guards.map(({ metric, direction, tolerance }, i) =>
          i === 0 ? { direction, metric } : { tolerance, direction, metric },
        ),
      },
    });
    const snap = load(repo, "gate");
    const expected = hash(
      JSON.stringify([
        "aptllm-local-confirmation-v1",
        snap.benchmark,
        "open",
        3000,
        "--confirmation",
        guards,
        ["score.js"],
      ]) +
        JSON.stringify([first, 3, true]) +
        "[2]" +
        JSON.stringify([last, 3, false]) +
        "[1]",
    );
    const db = journal(":memory:");
    try {
      const best = campaign(snap, db, limits);
      const out = join(repo, "bundle");
      draft(snap, db, limits.scope, best.winner, out, 10);
      const preview = (dir) =>
        JSON.parse(readFileSync(join(dir, "review.json"))).preview;
      expect(preview(out).confirmationFingerprint).toBe(expected);
      expect(preview(out).command).toContain(
        "--expect-confirmation " + expected,
      );
      expect(readFileSync(join(out, "PR.md"), "utf8")).not.toContain(first);
      if (binary) {
        const run = native("--offline", "--evaluations", "5");
        const retry = native(
          "--redraft",
          String(run.winner),
          "--draft-seconds",
          "10",
        );
        expect(preview(retry.out)).toEqual(preview(out));
      }
    } finally {
      db.close();
    }
  });
}, 30000);

test("only complete declared metrics and bounded receipts receive a score", () => {
  const c = {
    direction: "min",
    receiptSchema: "bench-v1",
    criteria: [
      { name: "time", direction: "min", weight: 1 },
      { name: "accuracy", direction: "max", weight: 0, min: 0.9 },
    ],
  };
  const receipt = JSON.stringify({ schema: "bench-v1" });
  const metrics = { time: 2, accuracy: 1 };
  expect(score(c, { metrics, receipt })).toBe(2);
  const extra = { metrics: { ...metrics, roundTrips: 3 }, receipt };
  expect(() => score(c, extra)).toThrow(/mismatch/);
  expect(score(c, extra, [{ metric: "roundTrips" }])).toBe(2);
  expect(() =>
    score(c, { metrics: { ...metrics, other: 3 }, receipt }),
  ).toThrow();
  expect(() => score(c, { metrics: { time: 2 }, receipt })).toThrow();
  expect(() =>
    score(c, { metrics: { ...metrics, accuracy: 0.8 }, receipt }),
  ).toThrow();
  expect(() =>
    score(c, {
      metrics,
      receipt: JSON.stringify({
        schema: "bench-v1",
        other: "x".repeat(262144),
      }),
    }),
  ).toThrow();
});

test("validation uses original bytes, fresh staging and the challenge name on every split", () => {
  fixture(({ repo, commit, write, native }) => {
    write(
      "check.js",
      [
        'if (process.env.APTLLM_CHALLENGE !== "gate" || process.env.APTLLM_TOKEN) process.exit(1);',
        'if (await Bun.file("try.js").exists() || await Bun.file("challenges/gate/secret").exists()) process.exit(1);',
        'const raw = await Bun.file("workers.json").text();',
        'if (raw === "[3]" || raw === "[1]") process.exit(1);',
        'await Bun.write("workers.json", "[0]");',
        'console.log("validation stdout need not be JSON");',
      ].join("\n"),
    );
    write("workers.json", "[ 3 ]\n");
    write("challenges/gate/secret", "private");
    commit({
      confirmation: { flag: "--confirm", inputs: ["challenges/gate/secret"] },
    });
    const snap = load(repo, "gate");
    const db = journal(":memory:");
    try {
      expect(campaign(snap, db, limits).review.candidate.score).toBe(2);
      if (binary)
        expect(
          native("--offline", "--evaluations", "5").confirmation.score,
        ).toBe(2);
      write("workers.json", "[1]");
      commit();
      expect(() =>
        command(load(repo, "gate"), "[1]", performance.now() + 3000),
      ).toThrow(/validation/i);
      if (binary)
        expect(() => native("--offline", "--evaluations", "5")).toThrow(
          /validation/i,
        );
    } finally {
      db.close();
    }
  });
}, 30000);

test("a hanging or missing validator cannot turn into a baseline or score", () => {
  fixture(({ repo, commit, native }) => {
    for (const validate of [
      ["missing-validator"],
      ["bun", "--no-env-file", "-e", "await Bun.sleep(5000)"],
    ]) {
      commit({ validate, timeoutMs: 200 });
      const s = load(repo, "gate");
      expect(() => command(s, "[3]", performance.now() + 2000)).toThrow(
        /validation/i,
      );
      if (binary)
        expect(() => native("--offline", "--evaluations", "5")).toThrow(
          /validation/i,
        );
    }
  });
}, 15000);

test("the repository-only policy receipt refuses contracts it cannot measure", () => {
  fixture(({ repo, write, manifest }) => {
    write(
      "challenges/gate/aptllm.json",
      JSON.stringify({ ...manifest, solution: "challenges/gate/policy.json" }),
    );
    write("challenges/gate/policy.json", "[1]");
    expect(() =>
      execFileSync(
        process.execPath,
        [
          "--no-env-file",
          join(import.meta.dir, "scripts/policy-review.js"),
          ".",
        ],
        { cwd: repo, stdio: "pipe", timeout: 5000 },
      ),
    ).toThrow(/Unsupported.*validate/);
  });
});

const flags = ["--confirm", "--confirmation"];
for (const worker of ["bun", "native"]) {
  test.if(worker === "bun" || !!binary)(
    worker +
      " rejects reserved confirmation arguments before creating or resuming work",
    () => {
      fixture(({ repo, native, manifest, commit }) => {
        for (const flag of flags) {
          for (const arg of [...flags, "--confirm=true", "--confirmation=1"]) {
            commit({
              evaluate: [...manifest.evaluate, arg],
              confirmation: { flag },
            });
            const error = /confirmation.*evaluate/i;
            if (worker === "bun") {
              expect(() => load(repo, "gate")).toThrow(error);
            } else {
              expect(() => native("--offline", "--evaluations", "5")).toThrow(
                error,
              );
            }
            if (arg === flag) {
              if (worker === "bun") {
                const start = (...args) =>
                  execFileSync(
                    process.execPath,
                    [
                      "--no-env-file",
                      join(import.meta.dir, "cli.js"),
                      ...args,
                      "--challenge",
                      "gate",
                    ],
                    { cwd: repo, stdio: "pipe", timeout: 10000 },
                  );
                for (const args of [
                  ["run", "--from", "1"],
                  ["replay", "1"],
                  ["verify", "packet"],
                  ["draft", "1", "--out", "draft"],
                ]) {
                  expect(() => start(...args)).toThrow(error);
                }
              } else {
                expect(() =>
                  native("--redraft", "1", "--draft-seconds", "10"),
                ).toThrow(error);
                expect(() => native("--pack", "1")).toThrow(error);
              }
            }
            expect(existsSync(join(repo, ".aptllm"))).toBe(false);
          }
        }
      });
    },
    30000,
  );
}

test("both flag spellings reach only the confirmation evaluator and appear exactly once", () => {
  fixture(({ repo, write, manifest, native, commit, git }) => {
    write("holdout.txt", "10");
    git("add", "holdout.txt");
    const isolated = `
      if (await Bun.file("holdout.txt").exists() ||
          process.argv.some(a => ["--confirm", "--confirmation"].includes(a))) process.exit(9);`;
    write(
      "check.js",
      isolated +
        '\nif ((await Bun.file("workers.json").json())[0] < 2) process.exit(1)',
    );
    write(
      "try.js",
      isolated +
        `
      const {attempt}=await Bun.stdin.json();
      console.log(JSON.stringify({candidate:attempt===1?"[1]":"[2]",hypothesis:"fewer workers"}));`,
    );
    for (const flag of flags) {
      write(
        "score.js",
        `
        const hidden = Bun.file("holdout.txt");
        const confirm = await hidden.exists();
        const args = process.argv.slice(2);
        if (args[0] !== "--confirm-size" || args.length !== (confirm ? 2 : 1) ||
            (confirm && args[1] !== ${JSON.stringify(flag)})) process.exit(2);
        const [workers] = await Bun.file("workers.json").json();
        if (workers < 2) process.exit(3);
        console.log(JSON.stringify({score:workers*(confirm ? Number(await hidden.text()) : 1)}));`,
      );
      commit({
        evaluate: [...manifest.evaluate, "--confirm-size"],
        confirmation: { flag, inputs: ["holdout.txt"] },
      });
      const store = journal(":memory:");
      try {
        const result = campaign(load(repo, "gate"), store, limits);
        expect(result.review.state).toBe("passed");
        expect([result.baseline, result.best]).toEqual([3, 2]);
        expect([
          result.review.baseline.score,
          result.review.candidate.score,
        ]).toEqual([30, 20]);
        if (binary) {
          const other = native("--offline", "--evaluations", "5");
          expect(other.state).toBe("passed");
          expect([
            other.baseline,
            other.best,
            other.confirmation.score,
          ]).toEqual([3, 2, 20]);
          expect(other.confirmation.reference).toBe(30);
          expect(native("--pack", String(other.winner)).benchmark).toBe(
            result.review.benchmark,
          );
        }
      } finally {
        store.close();
      }
    }
  });
}, 30000);

test("policy review rejects mixed phases and extra confirmation files before measuring", () => {
  fixture(({ repo, write, manifest }) => {
    write("challenges/gate/policy.json", "[1]");
    write(
      "score.js",
      'await Bun.write("started","x");console.log(JSON.stringify({score:1}))',
    );
    for (const changes of [
      { validation: manifest.validate },
      { evaluate: [...manifest.evaluate, "--confirmation"] },
      { confirmation: { flag: "--confirm", inputs: ["holdout.txt"] } },
      { confirmation: { flag: "--confirm", guard: [] } },
    ]) {
      write(
        "challenges/gate/aptllm.json",
        JSON.stringify({
          ...manifest,
          validate: undefined,
          solution: "challenges/gate/policy.json",
          ...changes,
        }),
      );
      expect(() =>
        execFileSync(
          process.execPath,
          [
            "--no-env-file",
            join(import.meta.dir, "scripts/policy-review.js"),
            ".",
          ],
          { cwd: repo, stdio: "pipe", timeout: 5000 },
        ),
      ).toThrow(/confirmation/i);
      expect(existsSync(join(repo, "started"))).toBe(false);
    }
  });
});

for (const worker of ["bun", "native"]) {
  test.if(worker === "bun" || !!binary)(
    worker +
      " rejects misspelled guards and overlapping files before starting a trial",
    () => {
      fixture(({ repo, commit, write, native }) => {
        const g = { metric: "memory", direction: "min" };
        write("cost.txt", "1");
        for (const change of [
          { guard: [g] },
          { input: ["cost.txt"] },
          { guards: null },
          { inputs: null },
          { guards: [g, g] },
          { guards: [{ ...g, metric: "1bytes" }] },
          { guards: [{ ...g, tolerance: null }] },
          { guards: [{ ...g, tollerance: 1 }] },
          { inputs: ["cost.txt", "COST.txt"] },
          { inputs: ["cost.txt", "cost.txt/test"] },
          { inputs: ["workers.json"] },
          { inputs: ["CHECK.js"] },
          { inputs: ["try.js"] },
          { inputs: ["challenges/gate/aptllm.json"] },
        ]) {
          commit({ confirmation: { flag: "--confirm", ...change } });
          const check =
            worker === "bun"
              ? () => load(repo, "gate")
              : () => native("--offline", "--evaluations", "5");
          expect(check).toThrow(/confirmation/i);
          expect(existsSync(join(repo, ".aptllm"))).toBe(false);
        }
      });
    },
    30000,
  );
}

test("unknown challenge fields cannot silently remove a required gate", () => {
  fixture(({ repo, commit, native, manifest }) => {
    for (const key of [
      "validation",
      "valdiate",
      "guard",
      "confirmaton",
      "Criteria",
    ]) {
      commit({ validate: undefined, [key]: manifest.validate });
      expect(() => load(repo, "gate")).toThrow(/unknown.*field.*validate/i);
      if (binary)
        expect(() => native("--offline", "--evaluations", "5")).toThrow(
          /unknown.*field.*validate/i,
        );
      expect(existsSync(join(repo, ".aptllm"))).toBe(false);
    }
    commit({
      "x-team": "local",
      metadata: { version: 1 },
      $schema: "./aptllm.schema.json",
    });
    expect(load(repo, "gate").benchmark).toBe(fingerprint);
    if (binary) {
      expect(native("--offline", "--evaluations", "5").best).toBe(2);
      expect(native("--pack", "1").benchmark).toBe(fingerprint);
    }
  });
}, 30000);

test.if(!!binary)(
  "native validation failures advance the adaptive policy across restarts",
  () => {
    fixture(({ write, native, commit }) => {
      write(
        "check.js",
        'if ((await Bun.file("workers.json").json())[0] !== 3) process.exit(1)',
      );
      commit({ bounds: [[1, 100, 1]] });
      const search = (count) =>
        native("--offline", "--adaptive", "--evaluations", String(count + 3));
      const first = search(2);
      const second = search(3);
      expect(first.state).toBe("no-valid-proposals");
      expect(second.validProposals).toBe(0);
      const { trials } = JSON.parse(readFileSync(second.journal));
      expect(trials.map((t) => t.policy)).toEqual([
        [44, 85],
        [25, 4],
        [25, 4],
        [44, 85],
        [25, 4],
      ]);
      expect(trials.every((t) => t.parent === 0 && t.score === null)).toBe(
        true,
      );
    });
  },
);

test("workers reject rounded controls but allow exact decimals and unrelated numeric annotations", () => {
  fixture(({ repo, git, write, manifest, native }) => {
    write(
      "check.js",
      'if ((await Bun.file("workers.json").json())[0] !== 3) process.exit(1)',
    );
    git("add", "check.js");
    for (const [number, valid] of [
      ["1.00E-1", true],
      ["1.00000000000000001", false],
      ["9e-900", false],
      ["0.0", true],
    ]) {
      const raw = JSON.stringify({
        ...manifest,
        "x-label": "tolerance 1e-900",
        confirmation: {
          flag: "--confirm",
          guards: [{ metric: "work", direction: "min", tolerance: "number" }],
        },
      })
        .replace('"number"', number)
        .replace('"x-label":', '"x-counter":9007199254740993,"x-label":');
      write("challenges/gate/aptllm.json", raw);
      git("add", "challenges");
      git(
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.invalid",
        "commit",
        "-qm",
        "Update controls",
      );
      if (!valid) {
        expect(() => load(repo, "gate")).toThrow(/round/i);
        if (binary)
          expect(() => native("--offline", "--evaluations", "4")).toThrow(
            /round/i,
          );
      } else {
        expect(load(repo, "gate").c.confirmation.guards[0].tolerance).toEqual(
          Number(number),
        );
        if (binary)
          expect(native("--offline", "--evaluations", "4").validProposals).toBe(
            0,
          );
      }
    }
  });
});

test("both workers preserve a scalar root solution, composite score, subjects, schema and guards", () => {
  fixture(({ repo, manifest, git, write }) => {
    const options = { cwd: repo, stdio: "pipe", timeout: 30000 };
    const native = (...args) =>
      JSON.parse(
        execFileSync(binary, ["--challenge", "default", ...args], options),
      );
    write("workers.json", "3\n");
    write(
      "try.js",
      'console.log(JSON.stringify({candidate:"2",hypothesis:"one less"}))',
    );
    write(
      "check.js",
      'if ((await Bun.file("workers.json").json()) < 2) process.exit(1)',
    );
    const meta = {
      ...manifest,
      subjects: [{ revision: "v2", id: "local/data", kind: "dataset" }],
      receiptSchema: "measurement-v2",
      criteria: [
        { weight: 1, scale: 1.2e-7, name: "latency", direction: "min" },
        { name: "quality", direction: "max", weight: 0, min: 0.6 },
      ],
      confirmation: {
        flag: "--confirm",
        guards: [{ direction: "max", metric: "quality", tolerance: 0.1 }],
      },
    };
    write("aptllm.json", JSON.stringify(meta));
    const save = (schema, split) => {
      write(
        "score.js",
        `
        const n=await Bun.file("workers.json").json();
        if (typeof n !== "number") process.exit(1);
        const hiding = process.argv.includes("--confirm");
        const loss = ` +
          split +
          `;
        console.log(JSON.stringify({
          metrics:{latency: n*1.2e-7,quality:n===2 && loss ? 0.7 : 0.8},
          receipt: JSON.stringify({schema:` +
          JSON.stringify(schema) +
          `})
        }));`,
      );
      git(
        "add",
        "workers.json",
        "check.js",
        "score.js",
        "try.js",
        "aptllm.json",
      );
      git(
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.invalid",
        "commit",
        "-qm",
        "Worker parity",
      );
    };
    const search = () => {
      const snap = load(repo, "default");
      const db = journal(":memory:");
      try {
        return campaign(snap, db, { ...limits, evaluations: 4 });
      } finally {
        db.close();
      }
    };
    save("measurement-v2", "hiding");
    const js = search();
    expect(js.review.state).toBe("passed");
    if (binary) {
      const rust = native("--offline", "--evaluations", "5");
      expect(rust.state).toBe("passed");
      expect(rust.best).toBe(js.best);
      const pkt = native("--pack", String(rust.winner));
      expect(pkt.benchmark).toBe(js.review.benchmark);
      expect(pkt.candidate).toBe("2");
      expect(verify(pkt, load(repo, "default"), "default", 5).matched).toBe(
        true,
      );
      const redraft = native(
        "--redraft",
        String(rust.winner),
        "--draft-seconds",
        "10",
      );
      expect(
        JSON.parse(readFileSync(join(redraft.out, "review.json"))).preview
          .workingSha256,
      ).toBe(hash("2"));
    }
    save("measurement-v2", "!hiding");
    expect(() => search()).toThrow(/No valid/);
    if (binary)
      expect(native("--offline", "--evaluations", "5").validProposals).toBe(0);
    save("old-schema", "hiding");
    expect(() => search()).toThrow(/receipt/i);
    if (binary)
      expect(() => native("--offline", "--evaluations", "5")).toThrow(
        /receipt/i,
      );
  });
}, 30000);

test.if(!!binary)(
  "a native proposal timeout preserves time to confirm the earlier gain",
  () => {
    fixture(({ commit, write, native }) => {
      write(
        "check.js",
        'if ((await Bun.file("workers.json").json())[0] < 2) await Bun.sleep(8000)',
      );
      commit({ timeoutMs: 10000 });
      const result = native(
        "--offline",
        "--evaluations",
        "5",
        "--seconds",
        "5",
      );
      expect(result.state).toBe("passed");
      expect(result.evaluations).toBe(5);
      const { trials } = JSON.parse(readFileSync(result.journal));
      expect(trials.map((t) => t.score)).toEqual([2, null]);
      expect(trials[1].error).toMatch(/time/i);
    });
  },
  15000,
);
