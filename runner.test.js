import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { score, experiment, journal, hash, command } from "./engine.js";
import { work, client } from "./hosted.js";
import { optimize } from "./search.js";
const snapshot = {
  head: () => "a".repeat(40),
  revision: "a".repeat(40),
  benchmark: "b".repeat(64),
  original: "2",
  files: new Map(),
  c: {
    solution: "candidate",
    direction: "min",
    inputs: [],
    timeoutMs: 2000,
    evaluate: [
      "bun",
      "-e",
      'if(process.env.APTLLM_TOKEN)process.exit(1);const x=Number(await Bun.file("candidate").text()); console.log(JSON.stringify({score:x}))',
    ],
    propose: [
      "bun",
      "-e",
      'const {attempt}=await Bun.stdin.json();console.log(JSON.stringify({candidate:["","1","1.0","oops","4","0"][attempt],hypothesis:"attempt "+attempt}))',
    ],
  },
};
const opts = { scope: "private", task: "tune", evaluations: 5, seconds: 10 };
test("restart preserves ties, failures, regressions and any-parent replay", () => {
  const dir = mkdtempSync(join(tmpdir(), "runner-test-")),
    file = join(dir, "h.sqlite");
  try {
    let store = journal(file);
    const r = experiment(snapshot, store, opts);
    expect(r.best).toBe(1);
    store.close();
    store = journal(file);
    const rows = store.history(opts.scope);
    expect(rows.map((t) => t.score)).toEqual([2, 1, 1, null, 4]);
    expect(rows.map((t) => t.accepted)).toEqual([
      true,
      true,
      false,
      false,
      false,
    ]);
    expect(rows[4].parent).toBe(rows[1].id);
    expect(() => store.get("other", rows[0].id)).toThrow();
    expect(store.prior(opts.scope, opts.task)).toBe(4);
    expect(
      experiment(snapshot, store, { ...opts, evaluations: 1, from: rows[4] })
        .baseline,
    ).toBe(4);
    expect(
      experiment(snapshot, store, { ...opts, offset: 4, evaluations: 2 }).best,
    ).toBe(0);
    expect(store.history(opts.scope).at(-1).parent).toBe(rows[1].id);
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
test("deadline, credential boundary, criteria and mandatory receipts", () => {
  const prior = process.env.APTLLM_TOKEN;
  try {
    process.env.APTLLM_TOKEN = "test-only";
    expect(command(snapshot, "2", performance.now() + 2000).score).toBe(2);
  } finally {
    if (prior === undefined) delete process.env.APTLLM_TOKEN;
    else process.env.APTLLM_TOKEN = prior;
  }
  expect(() => command(snapshot, "2", 0)).toThrow();
  expect(() => client("http://example.org", "x")).toThrow();
  const c = {
    direction: "max",
    receiptSchema: "v1",
    criteria: [{ name: "ms", weight: 1, direction: "min", max: 4 }],
  };
  const receipt = '{"schema":"v1"}';
  expect(score(c, { metrics: { ms: 2 }, receipt })).toBe(-2);
  expect(() => score(c, { metrics: { ms: 5 }, receipt })).toThrow();
  expect(() => score(c, { metrics: { ms: 2 } })).toThrow();
});
test("hosted report retry does not spend a second budget or send candidates", async () => {
  const store = journal(":memory:"),
    reports = [],
    calls = [];
  const idea = hash("tune");
  const api = async (method, payload) => {
    calls.push(method);
    switch (method) {
      case "runner_claim":
        return {
          assignment: {
            id: crypto.randomUUID(),
            lease: crypto.randomUUID(),
            checkpoint: null,
            numeric: false,
            seconds: 5,
            evaluations: 2,
            expires: Date.now() + 15000,
          },
        };
      case "context":
        return {
          benchmark: snapshot.benchmark,
          github: { revision: snapshot.revision },
          ideas: [{ id: idea, task: "tune" }],
        };
      case "brief":
        return {
          solution: "candidate",
          revision: snapshot.revision,
          recommendation: { claim: { idea } },
        };
      case "runner_report":
        reports.push(payload);
        if (reports.length === 1) throw { retry: true };
        return payload.result;
    }
  };
  const result = await work(
    api,
    snapshot,
    store,
    "private",
    { workspace: "a", project: "p", challenge: "default" },
    { evaluations: 3, seconds: 10 },
  );
  expect(result.best).toBe(1);
  expect(reports[0]).toEqual(reports[1]);
  expect(JSON.stringify(reports)).not.toContain("candidate");
  expect(calls.filter((m) => m === "release")).toHaveLength(1);
  expect(store.history("private")).toHaveLength(2);
  store.close();
});
test("fixed-budget search is deterministic with a monotone incumbent", () => {
  const run = () =>
    optimize([[1, 30]], [1], [4, 50, 10], 10, 2, ([x]) => Math.abs(x - 14));
  const r = run();
  expect(r).toEqual(run());
  expect(r.trace).toHaveLength(10);
  expect(r.trace).toEqual([...r.trace].sort((a, b) => b - a));
});

test("read the committed challenge from the root and measure a real round trip", async () => {
  const { load } = await import("./engine.js");
  const base = load(import.meta.dir, "search");
  const result = command(base, base.original, performance.now() + 15000);
  expect(result.score).toBeGreaterThan(0);
  expect(base.benchmark).toMatch(/^[0-9a-f]{64}$/);
});

import { adapter, pack, verify } from "./adapters.js";
test("portable verification checks identity, bytes, shape and measured score", () => {
  const s = { ...snapshot, original: "2" };
  const packet = pack(
    {
      score: 2,
      candidate: "2",
      digest: hash("2"),
      receipt: "private",
      task: "private",
    },
    s,
    "default",
  );
  expect(JSON.stringify(packet)).not.toContain("private");
  expect(verify(packet, s, "default", 5).matched).toBe(true);
  expect(verify({ ...packet, score: 4 }, s, "default", 5).matched).toBe(false);
  expect(() =>
    verify({ ...packet, candidate: "3" }, s, "default", 5),
  ).toThrow();
  expect(() =>
    verify(
      { ...packet, candidate: "[2]", digest: hash("[2]") },
      s,
      "default",
      5,
    ),
  ).toThrow();
  expect(() => verify({ ...packet, revision: "a" }, s, "default", 5)).toThrow();
  expect(() => verify(packet, s, "other", 5)).toThrow();
  expect(() => verify(packet, s, "default", 5, -1)).toThrow();
});
test("past observations are available across trials and the strategy cannot change the evaluator", () => {
  const store = journal(":memory:");
  const prompts = [];
  const s = {
    ...snapshot,
    strategy: {
      description: { revision: "test" },
      propose(prompt) {
        prompts.push(prompt);
        return { candidate: "1", hypothesis: "use one", evaluate: ["false"] };
      },
    },
  };
  const result = experiment(s, store, { ...opts, evaluations: 2 });
  expect(result.best).toBe(1);
  expect(prompts[0].history[0].point).toEqual([2]);
  expect(store.get(opts.scope, result.winner).strategy.revision).toBe("test");
  expect(() => adapter({ model: "test" }, undefined, s)).toThrow();
  store.close();
});

test("later cycles keep the best parent but report only scores measured in the new cycle", () => {
  for (const direction of ["min", "max"]) {
    const store = journal(":memory:");
    try {
      const sign = direction === "min" ? -1 : 1;
      const parents = [];
      const proposals = [7, 6, 1, 2, 8, 9];
      const s = {
        ...snapshot,
        original: "0",
        c: { ...snapshot.c, direction },
        strategy: {
          propose({ parent, attempt }) {
            parents.push(parent);
            return {
              candidate: String(sign * proposals[attempt - 1]),
              hypothesis: "change",
            };
          },
        },
      };
      const first = experiment(s, store, { ...opts, evaluations: 3 });
      const partial = experiment(s, store, {
        ...opts,
        offset: 2,
        evaluations: 3,
      });
      expect(parents.slice(1).map((p) => p.id)).toEqual([
        first.winner,
        first.winner,
        first.winner,
      ]);
      expect(partial.baseline).toBe(0);
      expect(partial.best).toBe(sign * 2);
      expect(partial.winner).not.toBe(first.winner);
      const next = experiment(s, store, { ...opts, offset: 4, evaluations: 3 });
      expect(parents[4].id).toBe(first.winner);
      expect(parents[5].score).toBe(sign * 8);
      expect(next.best).toBe(sign * 9);
    } finally {
      store.close();
    }
  }
});

test("a restart skips previously measured proposals, while explicit replays stay possible", () => {
  const dir = mkdtempSync(join(tmpdir(), "resume-"));
  const path = join(dir, "journal.sqlite");
  let store = journal(path);
  try {
    const first = experiment(snapshot, store, { ...opts, evaluations: 2 });
    store.close();
    store = journal(path);
    const repeated = experiment(snapshot, store, { ...opts, evaluations: 2 });
    expect(repeated.validProposals).toBe(0);
    expect(repeated.best).toBe(2);
    expect(store.history(opts.scope).at(-1)).toMatchObject({
      error: "Duplicate candidate",
      score: null,
    });
    const replay = store.get(opts.scope, first.winner);
    expect(
      experiment(snapshot, store, { ...opts, evaluations: 1, from: replay })
        .best,
    ).toBe(1);
    expect(
      experiment(snapshot, store, {
        ...opts,
        scope: "different",
        evaluations: 2,
      }).best,
    ).toBe(1);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test.if(process.platform !== "win32")(
  "evaluation cleans up child workers on success, timeout and failed validation",
  async () => {
    const { existsSync } = await import("node:fs");
    const root = mkdtempSync(join(tmpdir(), "runner-family-"));
    try {
      for (const phase of ["success", "timeout", "validation"]) {
        const signal = join(root, phase);
        const leaf =
          "setTimeout(() => require('node:fs').writeFileSync(" +
          JSON.stringify(signal) +
          ", 'orphan'), 700)";
        const run = [
          process.execPath,
          "--no-env-file",
          "-e",
          'Bun.spawn([process.execPath, "--no-env-file", "-e", ' +
            JSON.stringify(leaf) +
            '], {stdin:"ignore",stdout:"ignore",stderr:"ignore"}).unref();' +
            (phase === "success"
              ? "console.log(JSON.stringify({score:7}))"
              : phase === "validation"
                ? "process.exit(2)"
                : "setTimeout(()=>{},5000)"),
        ];
        const c = {
          ...snapshot.c,
          ...(phase === "validation" ? { validate: run } : { evaluate: run }),
          timeoutMs: 350,
        };
        const runOnce = () =>
          command({ ...snapshot, c }, "2", performance.now() + 4000);
        if (phase === "success") expect(runOnce().score).toBe(7);
        else expect(runOnce).toThrow();
      }
      await Bun.sleep(1000);
      expect(
        ["success", "timeout", "validation"].filter((p) =>
          existsSync(join(root, p)),
        ),
      ).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);
