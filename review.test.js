import { test, expect } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { campaign, compare, draft, prepare } from "./review.js";
import { journal } from "./engine.js";

const options = { scope: "test", task: "improve", evaluations: 6, seconds: 10 };
function fixture() {
  const revision = "a".repeat(40);
  const snapshot = {
    challenge: "default",
    executable: new Set(),
    revision,
    head: () => revision,
    benchmark: "b".repeat(64),
    original: "10\n",
    files: new Map(),
    read: () => Buffer.from("1"),
    c: {
      direction: "min",
      solution: "policy.json",
      inputs: [],
      timeoutMs: 2000,
      confirmation: {
        flag: "--confirm",
        inputs: ["secret.json"],
        guards: [{ metric: "cost", direction: "min" }],
      },
      evaluate: [
        "bun",
        "-e",
        `
    const x=Number(await Bun.file("policy.json").text());
    const hidden=await Bun.file("secret.json").exists();
    if(hidden!==process.argv.includes("--confirm"))process.exit(2);
    console.log(JSON.stringify({score:x*(hidden?Number(await Bun.file("secret.json").text()):1),metrics:{cost:1}}));`,
        "--",
      ],
      propose: [
        "bun",
        "-e",
        `
    if(await Bun.file("secret.json").exists())process.exit(1);
    const {attempt}=await Bun.stdin.json();
    console.log(JSON.stringify({candidate:(10-attempt)+"\\n",hypothesis:"decrease"}));`,
      ],
    },
  };
  return snapshot;
}
test("two cycles reserve one pair, isolate checks, persist and recheck a single-file patch", () => {
  const dir = mkdtempSync(join(tmpdir(), "review-"));
  const file = join(dir, "journal.sqlite");
  let store = journal(file);
  try {
    const snapshot = fixture();
    expect(() =>
      campaign(snapshot, store, { ...options, evaluations: 5 }, 2),
    ).toThrow("Reserve");
    expect(store.history("test")).toHaveLength(0);
    const result = campaign(snapshot, store, options, 2);
    expect(result.evaluations).toBe(6);
    expect(result.review.state).toBe("passed");
    expect(store.history("test").map((t) => t.attempt)).toEqual([0, 1, 0, 2]);
    store.close();
    store = journal(file);
    expect(store.decision("other", result.winner)).toBeFalsy();
    const out = join(dir, "packet");
    expect(() =>
      draft(
        { ...snapshot, read: () => Buffer.from("2") },
        store,
        "test",
        result.winner,
        out,
        5,
      ),
    ).toThrow("replay changed");
    draft(snapshot, store, "test", result.winner, out, 5);
    const bundle = JSON.parse(readFileSync(join(out, "review.json")));
    expect(bundle.validation).toBe("undeclared");
    expect(bundle.replayValidations).toBe(0);
    expect(bundle.preview.argv).not.toContain("--require-validation");
    expect(bundle.preview.challenge).toBe("default");
    expect(bundle.preview.argv.at(-1)).toBe("--dry-run");
    const note = readFileSync(join(out, "PR.md"), "utf8");
    expect(note).toContain("No validation command");
    expect(note).toContain(bundle.preview.command);
    expect(note).not.toContain("secret.json");
    writeFileSync(join(dir, "policy.json"), snapshot.original);
    execFileSync("git", ["apply", join(out, "candidate.patch")], { cwd: dir });
    expect(readFileSync(join(dir, "policy.json"), "utf8")).toBe(
      result.candidate,
    );
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
test("ties and regressions cannot produce draft bundles", () => {
  for (const [factor, state] of [
    [0, "tie"],
    [-1, "regression"],
  ]) {
    const snapshot = fixture(),
      store = journal(":memory:");
    snapshot.read = () => Buffer.from(String(factor));
    const r = campaign(snapshot, store, { ...options, evaluations: 4 });
    expect(r.review.state).toBe(state);
    expect(() => draft(snapshot, store, "test", r.winner, null, 5)).toThrow(
      "No passing",
    );
    store.close();
  }
});
test("a secondary regression blocks a primary gain and invalid policies fail closed", () => {
  const guard = { metric: "cost", direction: "min" };
  const a = { score: 1, metrics: { cost: 2 } },
    b = { score: 3, metrics: { cost: 3 } };
  expect(compare("max", a, b, [guard]).state).toBe("regression");
  expect(compare("max", a, b, [{ ...guard, tolerance: 1 }]).state).toBe(
    "passed",
  );
  const snapshot = fixture();
  snapshot.c.confirmation.guards = [{ ...guard, tolerance: -1 }];
  expect(() => prepare(snapshot)).toThrow("Invalid regression");
  delete snapshot.c.confirmation;
  expect(() => prepare(snapshot)).toThrow("Missing confirmation");
});

import { work } from "./hosted.js";
import { hash } from "./engine.js";
test("paired scheduled jobs account for both checks, retain private evidence and require matching receipts", async () => {
  const snapshot = fixture(),
    store = journal(":memory:");
  snapshot.paired = true;
  const reports = [];
  const api = async (method, payload) => {
    const idea = hash("improve");
    switch (method) {
      case "runner_claim":
        return {
          assignment: {
            id: crypto.randomUUID(),
            lease: "lease",
            numeric: false,
            evaluations: 4,
            seconds: 5,
            expires: Date.now() + 10000,
          },
        };
      case "context":
        return {
          ideas: [{ id: idea, task: "improve" }],
          github: { revision: snapshot.revision },
          benchmark: snapshot.benchmark,
        };
      case "brief":
        return {
          solution: snapshot.c.solution,
          revision: snapshot.revision,
          recommendation: { claim: { idea } },
        };
      case "runner_report":
        reports.push(payload.result);
        return payload.result;
    }
  };
  try {
    for (let i = 1; i <= 2; i++) {
      const r = await work(
        api,
        snapshot,
        store,
        "test",
        { challenge: "test" },
        { evaluations: 4, seconds: 5 },
      );
      expect(r.review.state).toBe("passed");
      expect(r.evaluations).toBe(4);
      expect(r.best).toBe(10 - i);
      expect(r.review.assignment).toBe(r.id);
      expect(store.history("test")).toHaveLength(i * 2);
      store.receipt(r.id, { ...reports.at(-1), state: "failed" });
      expect(() => draft(snapshot, store, "test", r.winner, null, 3)).toThrow(
        "hosted receipt",
      );
      store.receipt(r.id, reports.at(-1));
      expect(() =>
        draft(
          {
            ...snapshot,
            c: { ...snapshot.c, direction: "max", volunteer: {} },
          },
          store,
          "test",
          r.winner,
          null,
          3,
        ),
      ).toThrow("disagrees");
    }
    expect(reports).toHaveLength(2);
    for (const report of reports)
      expect(
        Object.keys(report)
          .filter((k) => report[k] !== undefined)
          .sort(),
      ).toEqual(["baseline", "best", "elapsedMs", "evaluations", "state"]);
  } finally {
    store.close();
  }
});

test("a retained snapshot cannot add the confirmation switch twice or use both spellings", () => {
  const snapshot = fixture();
  const holdout = prepare(snapshot);
  expect(() => prepare(holdout)).toThrow(/confirmation.*evaluate/i);
  snapshot.c.evaluate.push("--confirmation");
  expect(() => prepare(snapshot)).toThrow(/confirmation.*evaluate/i);
});

test("paired jobs disclose aggregate confirmation only to an accepting server and verify the receipt", async () => {
  const { work } = await import("./hosted.js");
  const { hash } = await import("./engine.js");
  const snap = { ...fixture(), paired: true };
  const task = "reduce";
  const idea = hash(task);
  const reports = [];
  async function run(support, wrong = false) {
    const store = journal(":memory:");
    const api = async (method, payload) => {
      switch (method) {
        case "runner_claim":
          return {
            acceptsConfirmation: support,
            assignment: {
              id: crypto.randomUUID(),
              lease: crypto.randomUUID(),
              numeric: false,
              checkpoint: null,
              seconds: 10,
              evaluations: 4,
              expires: Date.now() + 30000,
            },
          };
        case "context":
          return {
            benchmark: snap.benchmark,
            github: { revision: snap.revision },
            ideas: [{ id: idea, task }],
          };
        case "brief":
          return {
            solution: snap.c.solution,
            revision: snap.revision,
            recommendation: { claim: { idea } },
          };
        case "runner_report":
          reports.push(payload.result);
          return wrong
            ? {
                ...payload.result,
                reportedConfirmation: {
                  reference: 10,
                  score: 8,
                  failedGuards: 0,
                },
              }
            : payload.result;
      }
    };
    try {
      return await work(
        api,
        snap,
        store,
        "local",
        { workspace: "one", project: "read", challenge: "default" },
        options,
      );
    } finally {
      store.close();
    }
  }
  expect((await run(true)).state).toBe("completed");
  expect(reports[0].reportedConfirmation).toEqual({
    reference: 10,
    score: 9,
    failedGuards: 0,
  });
  expect(JSON.stringify(reports[0])).not.toMatch(
    /cost|candidate|secret|metrics/,
  );
  expect((await run(undefined)).state).toBe("completed");
  expect("reportedConfirmation" in reports[1]).toBe(false);
  await expect(run(true, true)).rejects.toThrow(/confirmation receipt/i);
});

test("a text solution becomes a replayed, single-file patch with its exact original bytes", () => {
  const dir = mkdtempSync(join(tmpdir(), "text-review-"));
  const store = journal(":memory:");
  const snap = fixture();
  snap.original = "export const cost = 3;\r\n";
  snap.c.solution = "src/implementation.mjs";
  snap.c.evaluate = [
    "bun",
    "-e",
    'const { cost } = await import("./src/implementation.mjs"); console.log(JSON.stringify({score:cost,metrics:{cost}}))',
    "--",
  ];
  snap.c.validate = [
    "bun",
    "-e",
    'if (!(await Bun.file("src/implementation.mjs").text()).includes("const cost")) process.exit(1)',
  ];
  const candidate = "export const cost = 1;\r\n";
  snap.strategy = {
    propose: () => ({ candidate, hypothesis: "fewer iterations" }),
  };
  try {
    const run = campaign(snap, store, { ...options, evaluations: 4 });
    const out = join(dir, "review");
    expect(draft(snap, store, "test", run.winner, out, 10).state).toBe(
      "draft-ready",
    );
    const review = JSON.parse(readFileSync(join(out, "review.json"), "utf8"));
    expect(review.preview.baseSha256).toBe(hash(snap.original));
    expect(review.preview.workingSha256).toBe(hash(candidate));
    expect(review.replayValidations).toBe(4);
    execFileSync("git", ["init", "-q"], { cwd: dir });
    const source = join(dir, snap.c.solution);
    mkdirSync(join(dir, "src"));
    writeFileSync(source, snap.original);
    execFileSync("git", ["apply", join(out, "candidate.patch")], {
      cwd: dir,
      stdio: "pipe",
    });
    expect(readFileSync(source, "utf8")).toBe(candidate);
    writeFileSync(join(out, "PR.md"), "Reviewer notes");
    expect(() => draft(snap, store, "test", run.winner, out, 10)).toThrow();
    expect(readFileSync(join(out, "PR.md"), "utf8")).toBe("Reviewer notes");
    for (const path of [
      ".github/workflows/run.yml",
      "src/../path",
      "script\n.md",
      "path/.git/x",
    ]) {
      const unsafe = { ...snap, c: { ...snap.c, solution: path } };
      expect(() =>
        draft(unsafe, store, "test", run.winner, join(dir, "unsafe"), 5),
      ).toThrow(/solution path/);
    }
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("guard equality uses the printed decimal loss on either side of zero", () => {
  for (const [a, b, tolerance, passes] of [
    [0.8, 0.7, 0.1, true],
    [0.8, 0.6999999999999998, 0.1, false],
    [0.3, 0.19999999999999998, 0.1, false],
    [0.1, -0.2, 0.3, true],
    [1, -5e-324, 1, false],
    [1e-7, 9e-8, 1e-8, true],
  ]) {
    for (const direction of ["min", "max"]) {
      const [m, n] = direction === "max" ? [a, b] : [b, a];
      const decision = compare(
        "max",
        { score: 1, metrics: { value: m } },
        { score: 2, metrics: { value: n } },
        [{ metric: "value", direction, tolerance }],
      );
      expect(decision.state).toBe(passes ? "passed" : "regression");
    }
  }
});

test("paired search gives proposal tools a shorter deadline than confirmation", () => {
  const snapshot = fixture(),
    store = journal(":memory:");
  const start = Date.now();
  try {
    let due;
    snapshot.strategy = {
      propose({ campaign }) {
        due = campaign.deadline;
        return { candidate: "6", hypothesis: "reduce" };
      },
    };
    const result = campaign(snapshot, store, {
      ...options,
      evaluations: 4,
      seconds: 6,
    });
    expect(result.review.state).toBe("passed");
    expect(due).toBeLessThanOrEqual(start + 3200);
  } finally {
    store.close();
  }
});
