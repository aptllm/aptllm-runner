// Run from a disposable base checkout. Only numeric data crosses from the PR.
import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  lstatSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { checkConfirmation, checkFields } from "../contract.js";

function policy(root, name) {
  let path = root;
  for (const part of ["challenges", name, "policy.json"]) {
    path = join(path, part);
    if (lstatSync(path).isSymbolicLink()) throw Error("Unexpected symlink");
  }
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.size > 4096) throw Error("Invalid policy file");
  const data = JSON.parse(readFileSync(path, "utf8"));
  if (
    !Array.isArray(data) ||
    !data.length ||
    data.length > 64 ||
    !data.every((x) => Number.isSafeInteger(x) && x >= 0 && x <= 100)
  )
    throw Error("Expected bounded integers");
  return data;
}

function measure(config, confirm) {
  checkFields(config);
  // This receipt is specific to this repository's six simple policies. Never
  // turn an unsupported gate or result profile into a passing PR check.
  for (const field of ["validate", "tests", "criteria", "seeds", "receiptSchema", "subjects", "volunteer"]) {
    if (Object.hasOwn(config, field)) throw Error("Unsupported policy field " + field + ". Use aptllm compare.");
  }
  if (!Array.isArray(config.evaluate) || !Array.isArray(config.inputs) ||
    (config.status !== undefined && config.status !== "open"))
    throw Error("Unsupported policy profile. Use aptllm compare.");
  checkConfirmation(config);
  // This repository receipt measures in a checkout. It cannot withhold files
  // during development the way the staged runner and CLI can.
  const hidden = config.confirmation.inputs;
  if (hidden !== undefined && (!Array.isArray(hidden) || hidden.length))
    throw Error("Use aptllm compare for separate confirmation files.");
  const [exe, ...args] = config.evaluate;
  if (confirm) args.push(config.confirmation.flag);
  const result = JSON.parse(execFileSync(exe, args, { timeout: 30000 }));
  if (!Number.isFinite(result.score)) throw Error("Invalid score");
  return result;
}

function gain(a, b, direction) {
  if (
    !Number.isFinite(a) ||
    !Number.isFinite(b) ||
    !["min", "max"].includes(direction)
  )
    throw Error("Invalid comparison");
  return direction === "min" ? a - b : b - a;
}

const candidate = process.argv[2] ?? ".";
// Compare checkout scores only. Never use Action outputs for trusted PR receipts.
const actionScores = process.env.ACTION_SCORES === undefined
  ? undefined
  : JSON.parse(process.env.ACTION_SCORES);
if (actionScores !== undefined && (candidate !== "." || process.env.RECEIPT_BASE))
  throw Error("Action comparison requires a local checkout");
const lines = [
  "| Challenge | Split | Base | Candidate | Result |",
  "| --- | --- | ---: | ---: | --- |",
];
const entries = [];
let failed = false;
for (const dir of readdirSync("challenges", { withFileTypes: true })) {
  if (!dir.isDirectory()) continue;
  const name = dir.name;
  const config = JSON.parse(
    readFileSync("challenges/" + name + "/aptllm.json", "utf8"),
  );
  const file = "challenges/" + name + "/policy.json";
  if (!/^[a-z0-9-]{1,48}$/.test(name) || config.solution !== file)
    throw Error("Invalid challenge");
  const original = readFileSync(file);
  const next = policy(candidate, name);
  const changed = JSON.stringify(policy(".", name)) !== JSON.stringify(next);
  const scores = [];
  let decision = changed ? "pass" : "base";
  for (const confirm of [false, true]) {
    const base = measure(config, confirm);
    if (!confirm && actionScores !== undefined) {
      if (actionScores[name] !== String(base.score))
        throw Error("Missing or inconsistent Action score for " + name);
      delete actionScores[name];
    }
    let result = base;
    if (changed) {
      try {
        writeFileSync(file, JSON.stringify(next));
        result = measure(config, confirm);
      } finally {
        writeFileSync(file, original);
      }
    }
    for (const key of ["tasks", "measurements"]) {
      if (base.metrics?.[key] !== result.metrics?.[key])
        throw Error("Budget mismatch");
    }
    const delta = gain(base.score, result.score, config.direction);
    const guards = confirm
      ? (config.confirmation.guards ?? []).filter(
          (g) =>
            gain(
              base.metrics[g.metric],
              result.metrics[g.metric],
              g.direction,
            ) < -(g.tolerance ?? 0),
        )
      : [];
    const verdict = !changed
      ? "unchanged"
      : delta > 0
        ? "improved"
        : delta < 0
          ? "regressed"
          : "tie";
    if (changed && (delta <= 0 || guards.length)) decision = "fail";
    scores.push(result.score);
    lines.push(
      `| ${name} | ${confirm ? "confirmation" : "development"} | ${base.score} | ${result.score} | ${verdict} ${guards.map((g) => g.metric + " regressed").join(", ")} |`,
    );
  }
  if (changed || candidate === ".")
    entries.push([name, ...scores, decision].join(","));
  if (decision === "fail") failed = true;
}
if (actionScores !== undefined && Object.keys(actionScores).length)
  throw Error("Unexpected Action challenge");
const summary = lines.join("\n") + "\n";
console.log(summary);
if (process.env.GITHUB_STEP_SUMMARY)
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
if (process.env.GITHUB_OUTPUT && process.env.RECEIPT_BASE) {
  const { RECEIPT_BASE: base, RECEIPT_PR: pr } = process.env;
  if (!/^[a-f0-9]{40}$/.test(base) || !/^\d+$/.test(pr))
    throw Error("Invalid scope");
  const prefix = "AptLLM/v1 " + base + " " + pr;
  const groups = [];
  for (const entry of entries) {
    if (!groups.length || groups.at(-1).length + entry.length >= 230)
      groups.push(prefix);
    groups[groups.length - 1] += " " + entry;
  }
  appendFileSync(
    process.env.GITHUB_OUTPUT,
    "names=" +
      JSON.stringify(groups.length ? groups : ["Tests"]) +
      "\nfailed=" +
      failed +
      "\n",
  );
} else if (failed) process.exitCode = 1;
