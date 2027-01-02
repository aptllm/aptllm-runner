import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { check, command, experiment, hash, score } from "./engine.js";
import { checkConfirmation } from "./contract.js";

function better(direction, a, b) {
  return direction === "max" ? a > b : a < b;
}

// Extra files are loaded from the same commit only for the confirmation process.
export function prepare(snapshot) {
  const { flag, inputs, guards } = checkConfirmation(
    snapshot.c,
    snapshot.challenge,
  );
  const files = new Map(snapshot.files);
  let size = 0;
  for (const file of inputs) {
    check(!files.has(file), "Confirmation input overlaps search");
    const bytes = snapshot.read(file);
    size += bytes.length;
    check(size <= 8388608, "Confirmation inputs exceed 8 MiB");
    files.set(file, bytes);
  }
  const c = {
    ...snapshot.c,
    inputs: [...snapshot.c.inputs, ...inputs],
    evaluate: [...snapshot.c.evaluate, flag],
  };
  return { ...snapshot, files, c, guards, validationInputs: snapshot.c.inputs };
}

function measure(snapshot, candidate, deadline) {
  const data = command(snapshot, candidate, deadline);
  const metrics = {};
  for (const { metric } of snapshot.guards ?? []) {
    check(
      Number.isFinite(data.metrics?.[metric]),
      "Missing guard metric " + metric,
    );
    metrics[metric] = data.metrics[metric];
  }
  return { score: score(snapshot.c, data, snapshot.guards), metrics };
}

export function compare(direction, baseline, candidate, guards) {
  const regressions = [];
  for (const { metric, direction: dir, tolerance = 0 } of guards) {
    const a = baseline.metrics[metric],
      b = candidate.metrics[metric];
    if ((dir === "max" ? a - b : b - a) > tolerance) regressions.push(metric);
  }
  const state =
    better(direction, baseline.score, candidate.score) || regressions.length
      ? "regression"
      : baseline.score === candidate.score
        ? "tie"
        : "passed";
  return { state, baseline, candidate, regressions };
}

function confirm(holdout, original, candidate, deadline) {
  const a = measure(holdout, original, deadline);
  const b = measure(holdout, candidate, deadline);
  check(performance.now() <= deadline, "Confirmation deadline exceeded");
  return compare(holdout.c.direction, a, b, holdout.guards);
}

// Keep holdout outcomes out of proposal history. One paired test per campaign.
export function campaign(snapshot, store, options, cycles = 1) {
  const { scope, task, seconds, evaluations } = options;
  check(
    !options.from && !options.checkpoint,
    "Confirmation requires the repository baseline",
  );
  check(
    Number.isSafeInteger(cycles) &&
      cycles >= 1 &&
      cycles <= 100 &&
      evaluations >= cycles * 2 + 2,
    "Reserve two evaluations per cycle plus two for confirmation",
  );
  const start = performance.now(),
    deadline = start + seconds * 1000;
  const holdout = prepare(snapshot);
  let best,
    spent = 0,
    valid = 0;
  const jobs = [];
  for (let i = 0; i < cycles; i++) {
    check(snapshot.head() === snapshot.revision, "Checkout revision changed");
    const budget = Math.floor((evaluations - 2 - spent) / (cycles - i));
    const remaining = (deadline - performance.now()) / 1000;
    check(remaining > 0, "Time budget exhausted");
    const r = experiment(snapshot, store, {
      ...options,
      offset: store.prior(scope, task),
      seconds: remaining,
      evaluations: budget,
    });
    check(r.validProposals > 0, "No valid proposals in cycle");
    check(
      !best || best.baseline === r.baseline,
      "Development baseline changed between cycles",
    );
    spent += r.evaluations;
    valid += r.validProposals;
    jobs.push(r.job);
    if (!best || better(snapshot.c.direction, r.best, best.best)) best = r;
  }
  let review = { state: "no-gain" };
  if (better(snapshot.c.direction, best.best, best.baseline)) {
    review = confirm(holdout, snapshot.original, best.candidate, deadline);
    spent += 2;
  }
  check(snapshot.head() === snapshot.revision, "Checkout revision changed");
  const evidence = {
    ...review,
    scope,
    jobs,
    assignment: options.job,
    winner: best.winner,
    revision: snapshot.revision,
    benchmark: snapshot.benchmark,
    digest: hash(best.candidate),
    development: { baseline: best.baseline, best: best.best },
    evaluations: spent,
  };
  store.review(evidence);
  return {
    ...best,
    validProposals: valid,
    evaluations: spent,
    elapsedMs: Math.ceil(performance.now() - start),
    review: evidence,
  };
}

// Match the CLI's local confirmation fingerprint. Read only the files already
// used for this replay. Development fingerprints alone omit the holdout.
function reviewPreview(snapshot, holdout, candidate) {
  const { c, challenge, revision: base, benchmark, executable } = snapshot;
  check(
    typeof challenge === "string" &&
      /^[a-z0-9][a-z0-9-]{0,47}$/.test(challenge) &&
      /^[a-f0-9]{40}$/.test(base) &&
      /^[a-f0-9]{64}$/.test(benchmark),
    "Expected a named challenge and a pinned revision and benchmark",
  );
  const { flag, inputs = [] } = c.confirmation;
  const guards = holdout.guards.map(({ metric, direction, tolerance = 0 }) => ({
    metric,
    direction,
    tolerance,
  }));
  const h = createHash("sha256").update(
    JSON.stringify([
      "aptllm-local-confirmation-v1",
      benchmark,
      c.status ?? "open",
      c.timeoutMs,
      flag,
      guards,
      c.inputs.filter((file) => executable.has(file)),
    ]),
  );
  for (const file of inputs) {
    const bytes = holdout.files.get(file);
    h.update(JSON.stringify([file, bytes.length, executable.has(file)])).update(
      bytes,
    );
  }
  const confirmationFingerprint = h.digest("hex");
  const argv = [
    "aptllm",
    "--challenge",
    challenge,
    "--expect-benchmark",
    benchmark,
    "review",
    "--base",
    base,
    ...(c.validate ? ["--require-validation"] : []),
    "--expect-confirmation",
    confirmationFingerprint,
    "--dry-run",
  ];
  return {
    challenge,
    base,
    benchmark,
    confirmationFingerprint,
    baseSha256: hash(snapshot.original),
    workingSha256: hash(candidate),
    argv,
    command: argv.join(" "),
  };
}

// A review bundle is local only. Recheck the exact winner before producing a patch.
export function draft(snapshot, store, scope, id, out, seconds) {
  const t = store.get(scope, id),
    e = store.decision(scope, id);
  check(
    e?.state === "passed" &&
      e.winner === t.id &&
      e.revision === t.revision &&
      e.benchmark === t.benchmark &&
      e.development?.best === t.score &&
      Number.isFinite(t.score) &&
      e.revision === snapshot.revision &&
      e.benchmark === snapshot.benchmark &&
      e.digest === hash(t.candidate) &&
      t.digest === e.digest &&
      snapshot.head() === snapshot.revision,
    "No passing review at this revision",
  );
  if (e.assignment) {
    const receipt = store.report(e.assignment);
    check(
      receipt?.state === "completed" &&
        receipt.best === e.development.best &&
        receipt.baseline === e.development.baseline &&
        receipt.evaluations === e.evaluations,
      "Missing matching hosted receipt",
    );
    if (
      snapshot.c.volunteer &&
      !snapshot.c.criteria &&
      snapshot.c.direction === "max"
    ) {
      const v = receipt.verification;
      check(
        v?.improved &&
          v.score === e.development.best &&
          v.baseline === e.development.baseline &&
          v.confirmation === e.candidate.score &&
          v.reference === e.baseline.score,
        "Hosted confirmation disagrees",
      );
    }
  }
  check(
    better(snapshot.c.direction, t.score, e.development.baseline),
    "The recorded development score did not improve",
  );
  const file = snapshot.c.solution;
  check(
    out &&
      /^[a-zA-Z0-9][a-zA-Z0-9_./-]*\.json$/.test(file) &&
      file.split("/").every((p) => p && !p.startsWith(".")),
    "Expected output directory and a numeric JSON solution",
  );
  for (const raw of [snapshot.original, t.candidate]) {
    const value = JSON.parse(raw);
    check(
      Number.isFinite(value) ||
        (Array.isArray(value) &&
          value.length > 0 &&
          value.length <= 64 &&
          value.every(Number.isFinite)),
      "Only numeric JSON solutions may be drafted",
    );
  }
  const deadline = performance.now() + seconds * 1000;
  const holdout = prepare(snapshot);
  check(
    measure(snapshot, snapshot.original, deadline).score ===
      e.development.baseline &&
      measure(snapshot, t.candidate, deadline).score === e.development.best,
    "Development replay changed",
  );
  const pair = confirm(holdout, snapshot.original, t.candidate, deadline);
  check(
    pair.state === "passed" &&
      ["baseline", "candidate"].every(
        (k) => JSON.stringify(pair[k]) === JSON.stringify(e[k]),
      ) &&
      snapshot.head() === snapshot.revision,
    "Confirmation replay changed",
  );
  const dir = mkdtempSync(join(tmpdir(), "aptllm-patch-"));
  try {
    for (const [side, data] of [
      ["a", snapshot.original],
      ["b", t.candidate],
    ]) {
      mkdirSync(dirname(join(dir, side, file)), { recursive: true });
      writeFileSync(join(dir, side, file), data);
    }
    let patch;
    try {
      execFileSync(
        "git",
        [
          "diff",
          "--no-index",
          "--no-prefix",
          "--no-ext-diff",
          "--no-textconv",
          "--text",
          "--",
          "a/" + file,
          "b/" + file,
        ],
        { cwd: dir, stdio: "pipe" },
      );
    } catch (err) {
      if (err.status !== 1) throw err;
      patch = err.stdout;
    }
    check(patch?.length, "No patch");
    const preview = reviewPreview(snapshot, holdout, t.candidate);
    const validated = !!snapshot.c.validate;
    const evidence = {
      ...e,
      replayEvaluations: 4,
      replayValidations: validated ? 4 : 0,
      validation: validated ? "passed" : "undeclared",
      preview,
    };
    mkdirSync(out, { mode: 0o700 });
    writeFileSync(join(out, "candidate.patch"), patch);
    writeFileSync(
      join(out, "review.json"),
      JSON.stringify(evidence, null, 2) + "\n",
    );
    writeFileSync(
      join(out, "PR.md"),
      [
        "Update " + file,
        "",
        "Base `" + e.revision + "` · benchmark `" + e.benchmark + "`",
        "",
        "Development moved from " +
          e.development.baseline +
          " to " +
          e.development.best +
          ".",
        "Confirmation moved from " +
          e.baseline.score +
          " to " +
          e.candidate.score +
          ".",
        "",
        validated
          ? "Required validation passed for the base and the edit on both replays."
          : "No validation command was declared. Check correctness separately.",
        "",
        "### Review this edit",
        "",
        "In a clean checkout of the base commit, inspect and apply `candidate.patch`. Preview with AptLLM CLI v0.15.0 or later.",
        "",
        "```sh",
        preview.command,
        "```",
        "",
        "Match both file hashes to `review.json`. Inspect the evaluator and run the project tests, including a test that would catch a shortcut. Review the budget before running the returned plan in isolation.",
        "",
        "Attempt `" + id + "`. Independent review is still required.",
        "",
      ].join("\n"),
    );
    return { out, winner: id, state: "draft-ready" };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
