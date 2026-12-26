import { propose, stream } from "../../search.js";
const { attempt, parent } = await Bun.stdin.json();
const next = propose(
  [
    [1, 10],
    [5, 100],
    [0, 80],
  ],
  JSON.parse(parent.candidate),
  [3, 40, 5],
  attempt,
  stream(301 + attempt * 1871),
);
console.log(
  JSON.stringify({
    candidate: JSON.stringify(next) + "\n",
    hypothesis:
      "Test a restart every " +
      next[0] +
      " steps with " +
      next[1] +
      "% radius and " +
      next[2] +
      "% cooling.",
  }),
);
