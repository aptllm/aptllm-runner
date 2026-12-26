import { readFileSync } from "node:fs";
import { optimize } from "../search.js";

// Replay scheduling and cache decisions against real runner source sizes.
const sizes = [
  "engine.js",
  "cli.js",
  "hosted.js",
  "search.js",
  "adapters.js",
].map((name) => readFileSync(name).length);
export function run(kind, policy, confirm = false) {
  if (
    !Array.isArray(policy) ||
    policy.length !== 3 ||
    !policy.every(
      (v, i) =>
        Number.isInteger(v) && v >= [1, 5, 0][i] && v <= [10, 100, 80][i],
    )
  )
    throw Error("Invalid policy");
  const scores = [];
  for (let i = 1; i <= 32; i++) {
    const seed = i * 7919 + (confirm ? 1234567 : 0);
    const sizesByJob = sizes.map((size, j) => size * (1 + ((seed >> j) % 5)));
    const result = optimize(
      Array(5).fill([0, 7]),
      [3, 3, 3, 3, 3],
      policy,
      12,
      seed,
      (point) => {
        if (kind === "balance") {
          const workers = [0, 0, 0];
          for (const [j, n] of point.entries()) {
            workers[0] += sizesByJob[j] * n;
            workers[1] += sizesByJob[j] * Math.floor((8 - n) / 2);
            workers[2] += sizesByJob[j] * Math.ceil((8 - n) / 2);
          }
          return (
            (Math.max(...workers) * 3) /
            (8 * sizesByJob.reduce((a, b) => a + b))
          );
        }
        if (kind !== "cache") throw Error("Unknown workload");
        // Allocate up to 20 pages across five queues. Overflow goes to disk.
        let pages = 20,
          missed = 0;
        for (const [j, n] of point.entries()) {
          const used = Math.min(n, pages);
          pages -= used;
          missed += Math.max(0, sizesByJob[j] - 4096 * used);
        }
        return missed;
      },
    );
    scores.push(
      kind === "balance"
        ? result.score
        : result.trace.reduce((a, b) => a + b) / result.trace.length,
    );
  }
  scores.sort((a, b) => a - b);
  return {
    score:
      kind === "balance"
        ? scores[Math.ceil(0.95 * scores.length) - 1]
        : scores.reduce((a, b) => a + b) / scores.length,
    metrics: { tasks: scores.length, measurements: scores.length * 12 },
  };
}
