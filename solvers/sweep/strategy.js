// Coordinate sweep over a bounded numeric grid. A policy selects the first
// axis. No model, network, problem-specific objective or confirmation data.
const {
  version,
  bounds,
  policy,
  original: baseline,
  parent,
  history,
  attempt,
} = await Bun.stdin.json();
if (
  version !== 1 ||
  !Number.isSafeInteger(attempt) ||
  attempt < 1 ||
  !Array.isArray(policy) ||
  !Number.isSafeInteger(policy[0]) ||
  policy[0] < 0 ||
  policy[0] >= bounds.length
)
  throw Error("Choose a first axis inside this grid.");
const anchor = baseline ?? history[0]?.point ?? parent;
const seen = new Set([
  JSON.stringify(parent),
  ...history.map((r) => JSON.stringify(r.point)),
]);
let remaining = attempt - 1;
for (let i = 0; i < bounds.length; i++) {
  const axis = (i + policy[0]) % bounds.length;
  const [lo, hi, step] = bounds[axis];
  const size = Math.round((hi - lo) / step);
  const original = Math.round((anchor[axis] - lo) / step);
  if (remaining >= size) {
    remaining -= size;
    continue;
  }
  const index = remaining >= original ? remaining + 1 : remaining;
  const point = [...anchor];
  point[axis] = Math.min(hi, lo + step * index);
  if (!seen.has(JSON.stringify(point))) {
    console.log(
      JSON.stringify({
        point,
        hypothesis:
          "Test coordinate " +
          (axis + 1) +
          " at grid index " +
          index +
          " with the other settings fixed.",
      }),
    );
    process.exit(0);
  }
  break;
}
throw Error("Coordinate sweep exhausted or point already measured.");
