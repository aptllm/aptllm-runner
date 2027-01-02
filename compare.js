// Compare two reviewed, local strategies. This command has no model client,
// assignment, upload or draft path. Repository programs still need isolation.
import { Database } from "bun:sqlite";
import { parseArgs } from "node:util";
import { randomUUID } from "node:crypto";
import { cpus, totalmem } from "node:os";
import { mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { resolve, join } from "node:path";
import { check, load, journal, hash } from "./engine.js";
import { adapter, point } from "./adapters.js";
import { checkGrid, checkPoint } from "./contract.js";
import { campaign, prepare } from "./review.js";

const usage = [
  "bun --no-env-file compare.js --challenge NAME --strategy DIR [--against DIR] [--repo DIR]",
  "  --evaluations N --seconds N [--runs N] [--bounds JSON] [--usd-per-hour N] [--json]",
  "bun --no-env-file compare.js --review ID --lesson exploration|refinement|efficiency|other [--repo DIR] [--include-points]",
  "Compare a committed solver with the repo proposer or another solver. Each side gets the full budget per pair.",
  "Results stay in .aptllm. Review a saved result to print a limited Markdown note without executing the benchmark.",
  "Only --include-points discloses the numeric parent and selected policy. Review all identifiers before sharing.",
].join("\n");
const topics = {
  exploration: "Exploration may escape a local optimum",
  refinement: "Smaller steps may improve the current policy",
  efficiency: "A different strategy may find a gain in fewer trials",
  other: "A different search policy may improve the result",
};

function integer(value, min, max, name) {
  const n = Number(value);
  check(
    Number.isSafeInteger(n) && n >= min && n <= max,
    "Set --" + name + " between " + min + " and " + max,
  );
  return n;
}
function scopeFor(snap, project, challenge) {
  const address = { workspace: "local", project, challenge };
  return hash(
    JSON.stringify([
      "https://api.aptllm.com",
      address,
      snap.revision,
      snap.benchmark,
    ]),
  );
}

function runSide(snap, strategy, side, store, challenge, budget, rate) {
  // A unique local project allows replay through the normal history and
  // packet commands while preventing one method from inheriting another's work.
  const project = "pair-" + randomUUID();
  const scope = scopeFor(snap, project, challenge);
  check(!store.history(scope).length, "Expected an empty history");
  const start = performance.now();
  let result;
  try {
    result = campaign({ ...snap, strategy }, store, {
      scope,
      task: snap.c.ideas?.[0] ?? snap.c.title ?? challenge,
      ...budget,
    });
  } catch (e) {
    if (e.message !== "No valid proposals in cycle") throw e;
  }
  const elapsedMs = Math.ceil(performance.now() - start);
  const rows = store.history(scope);
  const ids = new Map(rows.map((t, i) => [t.id, i + 1]));
  const trace = rows.map((t, i) => ({
    step: i + 1,
    parent: t.parent ? ids.get(t.parent) : null,
    score: t.score,
    best: t.best,
    ms: t.ms,
    rejected:
      t.score === null
        ? t.error?.startsWith("Validation failed")
          ? "validation"
          : "unscored"
        : undefined,
  }));
  const review = result?.review;
  const selection = rows.find((t) => t.id === review?.winner);
  return {
    side,
    project,
    elapsedMs,
    estimatedUSD: rate === undefined ? undefined : (rate * elapsedMs) / 3600000,
    evaluations: result?.evaluations ?? rows.length,
    validProposals: result?.validProposals ?? 0,
    trace,
    baseline: rows[0].score,
    best: result?.best ?? null,
    winner: review?.winner,
    selectedDigest: selection?.digest,
    parentDigest: rows.find((t) => t.id === selection?.parent)?.digest,
    selectedAt: ids.get(review?.winner),
    state: review?.state ?? "no-valid-proposals",
    confirmed: review?.state === "passed",
    confirmation: review?.candidate
      ? {
          reference: review.baseline.score,
          score: review.candidate.score,
          regressions: review.regressions,
        }
      : null,
  };
}

export function compareRuns(runs, direction) {
  const [a, b] = runs;
  if (
    a.baseline !== b.baseline ||
    (a.confirmation &&
      b.confirmation &&
      a.confirmation.reference !== b.confirmation.reference)
  )
    return { comparable: false, reason: "Baseline changed. Repeat the pair." };
  if (runs.some((r) => !r.validProposals))
    return {
      comparable: false,
      reason: "A solver produced no valid candidate.",
    };
  const passed = runs.filter((r) => r.confirmed);
  const order = (field, sign = 1) => {
    const [left, right] = passed.map(field);
    if (left === right) return "tie";
    return (left - right) * sign < 0 ? passed[0].side : passed[1].side;
  };
  return {
    comparable: true,
    bestConfirmation: !passed.length
      ? null
      : passed.length === 1
        ? passed[0].side
        : order((r) => r.confirmation.score, direction === "min" ? 1 : -1),
    fewerEvaluationsToSelection:
      passed.length === 2 ? order((r) => r.selectedAt) : null,
    shorterRun: passed.length === 2 ? order((r) => r.elapsedMs) : null,
  };
}

function describe(s) {
  return s
    ? {
        kind: "strategy",
        revision: s.description.revision,
        digest: s.description.digest,
      }
    : { kind: "repository" };
}
function run(v, root, dir) {
  const name = v.challenge;
  check(v.strategy && name, usage);
  const budget = {
    evaluations: integer(v.evaluations, 4, 1000, "evaluations"),
    seconds: integer(v.seconds, 1, 3300, "seconds"),
  };
  const count = integer(v.runs ?? 1, 1, 20, "runs");
  const rate =
    v["usd-per-hour"] === undefined ? undefined : Number(v["usd-per-hour"]);
  check(
    rate === undefined ||
      (!!v["usd-per-hour"].trim() &&
        Number.isFinite(rate) &&
        rate >= 0 &&
        rate <= 1000000),
    "Invalid hourly estimate",
  );
  const snap = load(root, name);
  check(
    v.against || snap.c.propose,
    "Select a reference with --against or use a challenge with a proposal command",
  );
  prepare(snap);
  const make = (path) =>
    path
      ? adapter({ strategy: path, bounds: v.bounds }, undefined, snap)
      : undefined;
  const strategies = {
    reference: make(v.against),
    alternative: make(v.strategy),
  };
  const { reference, alternative } = strategies;
  check(
    reference?.description.digest !== alternative.description.digest,
    "Choose different committed strategies",
  );
  const bounds = alternative.description.bounds;
  if (snap.c.bounds)
    check(
      JSON.stringify(snap.c.bounds) === JSON.stringify(bounds),
      "Use the challenge bounds for both methods",
    );
  const id = randomUUID();
  const result = {
    version: 1,
    id,
    challenge: name,
    revision: snap.revision,
    benchmark: snap.benchmark,
    direction: snap.c.direction,
    metric: snap.c.metric,
    validation: !!snap.c.validate,
    environment: {
      runtime: Bun.version,
      platform: process.platform,
      arch: process.arch,
      cpu: cpus()[0]?.model,
      threads: cpus().length,
      memoryBytes: totalmem(),
    },
    budget,
    bounds,
    estimatedUSDPerHour: rate,
    reference: describe(reference),
    alternative: describe(alternative),
    pairs: [],
  };
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const lock = new Database(join(root, ".aptllm/worker.sqlite"), {
    create: true,
  });
  let store;
  try {
    lock.exec("BEGIN EXCLUSIVE");
    store = journal(join(root, ".aptllm/history.sqlite"));
    for (let i = 0; i < count; i++) {
      const order =
        i % 2 ? ["alternative", "reference"] : ["reference", "alternative"];
      const runs = order.map((side) =>
        runSide(snap, strategies[side], side, store, name, budget, rate),
      );
      result.pairs.push({ runs, ...compareRuns(runs, snap.c.direction) });
    }
    check(snap.revision === snap.head(), "Checkout changed");
    writeFileSync(
      join(dir, id + ".json"),
      JSON.stringify(result, null, 2) + "\n",
      { flag: "wx", mode: 0o600 },
    );
  } finally {
    store?.close();
    lock.close();
  }
  return result;
}

function summary(r) {
  const text = [
    r.challenge + " · " + r.metric + " · " + r.direction,
    "Benchmark " + r.benchmark,
    "Each solver gets " +
      r.budget.evaluations +
      " evaluations and " +
      r.budget.seconds +
      "s per pair.",
    "Same host · " +
      r.environment.platform +
      " " +
      r.environment.arch +
      " · Bun " +
      r.environment.runtime +
      " · " +
      r.environment.cpu,
  ];
  for (const [index, p] of r.pairs.entries()) {
    text.push("", "Pair " + (index + 1));
    for (const t of p.runs) {
      const c = t.confirmation;
      text.push(
        t.side +
          " · " +
          t.state +
          " · development " +
          t.baseline +
          " → " +
          (t.best ?? "unscored") +
          (c
            ? " · confirmation " + c.reference + " → " + c.score
            : " · no confirmation"),
        "  Best by evaluation  " +
          t.trace.map((x) => (x.score === null ? "×" : x.best)).join("  "),
        "  " +
          t.evaluations +
          " evaluations · " +
          t.elapsedMs +
          " ms" +
          (t.estimatedUSD === undefined
            ? ""
            : " · estimated $" + t.estimatedUSD.toFixed(6)) +
          " · project " +
          t.project,
      );
      if (c?.regressions.length)
        text.push("  Regressed guards  " + c.regressions.join(", "));
    }
    text.push(
      p.reason ??
        "Best confirmed result  " +
          (p.bestConfirmation ?? "none") +
          (p.shorterRun
            ? " · fewer evaluations to selection  " +
              p.fewerEvaluationsToSelection +
              " · shorter run  " +
              p.shorterRun
            : ""),
    );
  }
  text.push(
    "",
    "Local evidence  .aptllm/comparisons/" + r.id + ".json",
    "Repeat noisy comparisons. A faster run on one host does not establish solver quality.",
  );
  return text
    .join("\n")
    .replace(/[\p{Cc}\p{Cf}]/gu, (x) => (x === "\n" ? x : " "));
}

// Resolve numeric points only on explicit request. Use the saved journal's
// actual bytes and scope, never a solver-supplied display string.
function coordinates(dir, r, t) {
  checkGrid(r.bounds);
  const scope = scopeFor(r, t.project, r.challenge);
  const db = new Database(join(dir, "..", "history.sqlite"), {
    readonly: true,
  });
  try {
    const query = db.query("SELECT body FROM trials WHERE scope=? AND id=?");
    function read(id, digest) {
      const row = query.get(scope, id);
      check(row, "The local trial is unavailable");
      const trial = JSON.parse(row.body);
      check(
        trial.id === id &&
          trial.scope === scope &&
          trial.revision === r.revision &&
          trial.benchmark === r.benchmark &&
          trial.digest === digest &&
          typeof trial.candidate === "string" &&
          hash(trial.candidate) === digest &&
          Number.isFinite(trial.score),
        "Local trial does not match the selected policy",
      );
      const values = point(JSON.parse(trial.candidate));
      checkPoint(r.bounds, values);
      return { trial, values: JSON.stringify(values) };
    }
    const { trial, values } = read(t.winner, t.selectedDigest);
    check(
      trial.score === t.best && !!trial.parent === !!t.parentDigest,
      "Selection changed",
    );
    const parent = trial.parent
      ? read(trial.parent, t.parentDigest).values + " → "
      : "";
    return "  - Coordinates · " + parent + values;
  } finally {
    db.close();
  }
}

// Export by selection. Keep solver text, evaluator strings, local paths,
// free-form notes and model details out of the Markdown.
function lesson(dir, id, topic, includePoints) {
  check(
    /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(
      id,
    ) && Object.hasOwn(topics, topic),
    usage,
  );
  const r = JSON.parse(readFileSync(join(dir, id + ".json"), "utf8"));
  const digest = (s, n = 64) => {
    check(
      typeof s === "string" && s.length === n && /^[a-f0-9]+$/.test(s),
      "Invalid digest",
    );
    return s;
  };
  check(
    r.version === 1 &&
      r.id === id &&
      ["min", "max"].includes(r.direction) &&
      typeof r.challenge === "string" &&
      /^[a-z0-9][a-z0-9-]{0,47}$/.test(r.challenge) &&
      Array.isArray(r.pairs) &&
      r.pairs.length > 0 &&
      r.pairs.length <= 20,
    "Invalid comparison",
  );
  const lines = [
    "### Local experiment",
    "",
    topics[topic] + ".",
    "",
    "Base " + digest(r.revision, 40),
    "Benchmark " + digest(r.benchmark),
    "Goal · " + (r.direction === "min" ? "lower" : "higher") + " is better",
    ...["reference", "alternative"].map((side) => {
      const method = r[side];
      return (
        "Method · " +
        side +
        (method.kind === "repository"
          ? " · repository proposer"
          : " · " + digest(method.revision, 40) + " · " + digest(method.digest))
      );
    }),
    "Per method and pair · " +
      integer(r.budget.evaluations, 4, 1000, "evaluations") +
      " evaluations · " +
      integer(r.budget.seconds, 1, 3300, "seconds") +
      "s",
    "Local report from one machine. Review before sharing. Independent reproduction is still needed.",
    "",
  ];
  for (const [i, p] of r.pairs.entries()) {
    check(
      Array.isArray(p.runs) &&
        p.runs.length === 2 &&
        p.runs[0].side !== p.runs[1].side,
      "Invalid pair",
    );
    for (const t of p.runs) {
      check(
        ["alternative", "reference"].includes(t.side) &&
          [
            "no-valid-proposals",
            "no-gain",
            "passed",
            "tie",
            "regression",
          ].includes(t.state),
        "Invalid result",
      );
      const score = (n) => {
        check(Number.isFinite(n), "Invalid score");
        return String(n);
      };
      const c = t.confirmation;
      check(
        Number.isSafeInteger(t.evaluations) &&
          t.evaluations >= 1 &&
          t.evaluations <= r.budget.evaluations &&
          Number.isSafeInteger(t.elapsedMs) &&
          t.elapsedMs >= 0,
        "Invalid measurement cost",
      );
      check(
        t.confirmed === (t.state === "passed") &&
          !!c === ["passed", "tie", "regression"].includes(t.state),
        "Invalid confirmation state",
      );
      if (c) {
        const sign = r.direction === "min" ? 1 : -1;
        check(
          Array.isArray(c.regressions) && (t.best - t.baseline) * sign < 0,
          "Invalid selection",
        );
        const outcome =
          c.regressions.length || (c.score - c.reference) * sign > 0
            ? "regression"
            : c.score === c.reference
              ? "tie"
              : "passed";
        check(t.state === outcome, "Conflicting confirmation results");
      }
      lines.push(
        "- Pair " +
          (i + 1) +
          " · " +
          t.side +
          " · " +
          t.state +
          " · development " +
          score(t.baseline) +
          " → " +
          (t.best === null ? "unscored" : score(t.best)) +
          (c
            ? " · confirmation " +
              score(c.reference) +
              " → " +
              score(c.score) +
              (c.regressions?.length ? " · guard regression" : "")
            : " · no confirmation") +
          " · " +
          t.evaluations +
          " evaluations · " +
          t.elapsedMs +
          " ms",
      );
      if (t.selectedDigest) {
        lines.push(
          "  - Selected policy · " +
            digest(t.selectedDigest) +
            (t.parentDigest
              ? " · parent " + digest(t.parentDigest)
              : " · original"),
        );
        if (includePoints) lines.push(coordinates(dir, r, t));
      }
      if (t.state === "regression")
        lines.push(
          c.regressions.length
            ? "  - Do not reuse this change without fixing the guard regression."
            : "  - The development gain reversed on held-out inputs. Recheck the hypothesis before repeating it.",
        );
      if (t.state === "no-valid-proposals")
        lines.push(
          "  - Resolve invalid proposals or timeouts before comparing search quality.",
        );
    }
    if (!p.comparable)
      lines.push(
        "  - Incomparable pair. Recheck the baseline and candidate validity.",
      );
  }
  return lines.join("\n");
}

if (import.meta.main) {
  process.umask(0o077);
  const { values: v } = parseArgs({
    args: process.argv.slice(2),
    options: {
      ...Object.fromEntries(
        [
          "repo",
          "challenge",
          "strategy",
          "against",
          "runs",
          "bounds",
          "seconds",
          "evaluations",
          "usd-per-hour",
          "review",
          "lesson",
        ].map((k) => [k, { type: "string" }]),
      ),
      json: { type: "boolean" },
      "include-points": { type: "boolean" },
      help: { type: "boolean" },
    },
  });
  const root = resolve(v.repo ?? ".");
  const dir = join(root, ".aptllm/comparisons");
  if (v.help) console.log(usage);
  else if (
    v.review !== undefined ||
    v.lesson !== undefined ||
    v["include-points"]
  ) {
    check(
      Object.keys(v).every((k) =>
        ["repo", "review", "lesson", "include-points"].includes(k),
      ),
      usage,
    );
    console.log(lesson(dir, v.review, v.lesson, v["include-points"]));
  } else {
    const result = run(v, root, dir);
    console.log(v.json ? JSON.stringify(result) : summary(result));
  }
}
