// Bounded integer search. Alternate global restarts and local perturbations.
export function propose(bounds, parent, policy, step, random) {
  const [period, radius, cooling] = policy;
  return bounds.map(([lo, hi], i) => {
    if (step % period === 0) return lo + Math.floor(random() * (hi - lo + 1));
    const width = Math.max(
      1,
      Math.round(((hi - lo) * radius) / 100 / (1 + (step * cooling) / 100)),
    );
    return Math.max(
      lo,
      Math.min(hi, parent[i] + Math.round((2 * random() - 1) * width)),
    );
  });
}
export function stream(seed) {
  return () => {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
    return seed / 4294967296;
  };
}
export function optimize(bounds, start, policy, budget, seed, measure) {
  const random = stream(seed);
  let best = start,
    score = measure(start);
  const seen = new Set([String(best)]),
    trace = [score];
  for (let step = 1; trace.length < budget && step < budget * 100; step++) {
    const p = propose(bounds, best, policy, step, random);
    if (seen.has(String(p))) continue;
    seen.add(String(p));
    const value = measure(p);
    if (value < score) {
      score = value;
      best = p;
    }
    trace.push(score);
  }
  if (trace.length !== budget) throw Error("Search space exhausted");
  return { best, score, trace };
}
