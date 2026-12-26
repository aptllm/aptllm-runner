import { deflateSync, inflateSync } from "node:zlib";
import { readFileSync } from "node:fs";
import { optimize } from "../../search.js";
import policy from "./policy.json";
if (
  !Array.isArray(policy) ||
  policy.length !== 3 ||
  !policy.every(
    (v, i) => Number.isInteger(v) && v >= [1, 5, 0][i] && v <= [10, 100, 80][i],
  )
)
  throw Error("Invalid policy");
const bytes = [];
const holdout = process.argv.includes("--confirm");
for (const name of ["engine.js", "cli.js", "hosted.js", "search.js"]) {
  const input = readFileSync(name);
  for (const seed of holdout ? [131, 199, 241, 307] : [11, 23, 37, 71]) {
    const result = optimize(
      [
        [1, 9],
        [1, 9],
        [9, 15],
        [0, 4],
      ],
      [3, 4, 11, 0],
      policy,
      8,
      seed,
      ([level, memLevel, windowBits, strategy]) => {
        const output = deflateSync(input, {
          level,
          memLevel,
          windowBits,
          strategy,
        });
        if (!inflateSync(output).equals(input))
          throw Error("Round trip failed");
        return output.length;
      },
    );
    bytes.push(result.score);
  }
}
console.log(
  JSON.stringify({ score: bytes.reduce((a, b) => a + b) / bytes.length }),
);
