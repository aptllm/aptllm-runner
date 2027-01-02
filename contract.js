function decimalLimit(value) {
  const [mantissa, exponent = "0"] = value.split(/[eE]/);
  const [whole, fraction = ""] = mantissa.replace(/^-/, "").split(".");
  const digits = (whole + fraction).replace(/^0+/, "");
  if (!digits) return "0";
  let end = digits.length;
  while (digits[end - 1] === "0") end--;
  const power = Number(exponent) - fraction.length + digits.length - end;
  return (
    (value.startsWith("-") ? "-" : "") + digits.slice(0, end) + "e" + power
  );
}

export function challengeJSON(raw) {
  const rounded = new WeakSet();
  const manifest = JSON.parse(raw, function (key, value, context) {
    if (
      rounded.has(value) ||
      (typeof value === "number" &&
        (!Number.isFinite(value) ||
          !context?.source ||
          decimalLimit(context.source) !== decimalLimit(String(value))))
    )
      rounded.add(this);
    return value;
  });
  for (const key of [
    "bounds",
    "confirmation",
    "criteria",
    "evaluate",
    "seeds",
    "volunteer",
  ]) {
    if (rounded.has(manifest?.[key]))
      throw Error(
        "A number in aptllm.json (" +
          key +
          ") would round. Use a finite decimal that round-trips exactly.",
      );
  }
  return manifest;
}
// Keep the runner's supported subset explicit. A CLI execution profile can
// include more files, environment, data or a different result selector.
const argv = (v) =>
  Array.isArray(v) &&
  typeof v[0] === "string" &&
  !!v[0].trim() &&
  v.every((s) => typeof s === "string" && !s.includes("\0"));
const direction = (s) => ["min", "max"].includes(s);
const label = (s) => typeof s === "string" && /^[\w][\w./:@+-]{0,199}$/.test(s);
const integral = (n) =>
  Number.isFinite(n) && Math.abs(n - Math.round(n)) < 1e-6;
const interval = (row) => {
  if (!Array.isArray(row) || row.length !== 3 || !row.every(Number.isFinite))
    return false;
  const [lo, hi, step] = row;
  const n = (hi - lo) / step;
  return (
    lo < hi &&
    step > 0 &&
    lo + step > lo &&
    hi - step < hi &&
    n >= 1 &&
    n <= 1e8 &&
    integral(n)
  );
};
const onGrid = (v, [lo, hi, step]) =>
  Number.isFinite(v) && v >= lo && v <= hi && integral((v - lo) / step);

// A solver can choose a smaller search space. The allowed values still
// come from the author, including the spacing between points.
export function checkGrid(bounds, declared) {
  if (
    !Array.isArray(bounds) ||
    !bounds.length ||
    bounds.length > 64 ||
    !bounds.every(interval)
  )
    throw Error("Declare a numeric grid or supply valid --bounds");
  if (declared === undefined) return;
  if (
    !Array.isArray(declared) ||
    declared.length !== bounds.length ||
    !declared.every(interval) ||
    !bounds.every(
      ([lo, hi, step], i) =>
        onGrid(lo, declared[i]) &&
        onGrid(hi, declared[i]) &&
        Math.round(step / declared[i][2]) >= 1 &&
        integral(step / declared[i][2]),
    )
  )
    throw Error("Search must stay on the declared challenge grid");
}

export function checkPoint(bounds, point) {
  if (
    !Array.isArray(point) ||
    point.length !== bounds.length ||
    !point.every((v, i) => onGrid(v, bounds[i]))
  )
    throw Error("Point outside the declared grid");
}

export function checkCandidate(snapshot, candidate) {
  if (
    typeof candidate !== "string" ||
    candidate.includes("\0") ||
    Buffer.byteLength(candidate) > 262144 ||
    Buffer.from(candidate).toString() !== candidate
  )
    throw Error("Expected a UTF-8 solution up to 256 KiB");
  const bounds = snapshot.c.bounds;
  if (bounds === undefined) return;
  const point = JSON.parse(candidate);
  if (Array.isArray(point) !== Array.isArray(JSON.parse(snapshot.original)))
    throw Error("Keep the original grid shape");
  checkPoint(bounds, Array.isArray(point) ? point : [point]);
}
const text = (s) =>
  typeof s === "string" && s.trim().length > 0 && s.trim().length <= 2000;

function volunteer(v) {
  const fields =
    v?.kind === "source-ranking-v1"
      ? ["corpus", "queries"]
      : v?.kind === "linear-ranking-v1"
        ? ["cases"]
        : undefined;
  return (
    fields &&
    fields.every((k) => typeof v[k] === "string") &&
    (v.confirmation === undefined ||
      (typeof v.confirmation === "string" && v.confirmation.length > 0)) &&
    Object.keys(v).every((k) => ["kind", "confirmation", ...fields].includes(k))
  );
}

// Check at load time, before any scored call or saved work. A selected
// candidate gets exactly one phase switch when prepare builds its evaluator.
export function checkConfirmation(c, name = "default") {
  const rule = c.confirmation;
  if (!["--confirm", "--confirmation"].includes(rule?.flag))
    throw Error("Missing confirmation protocol or unsupported flag");
  if (c.evaluate.some((arg) => /^--confirm(?:ation)?(?:=|$)/.test(arg)))
    throw Error(
      "Reserve confirmation for the selected candidate. Remove --confirm and --confirmation from evaluate.",
    );
  // A misspelled guard list must never become an unguarded comparison.
  if (
    Object.keys(rule).some((key) => !["flag", "inputs", "guards"].includes(key))
  )
    throw Error("Unknown confirmation field. Use flag, inputs and guards.");
  const { flag, inputs = [], guards = [] } = rule;
  if (!Array.isArray(guards))
    throw Error("Expected a confirmation guards array");
  const metrics = new Set();
  for (const g of guards) {
    if (
      !g ||
      typeof g.metric !== "string" ||
      !/^[a-zA-Z][a-zA-Z0-9_]*$/.test(g.metric) ||
      metrics.has(g.metric) ||
      !direction(g.direction) ||
      (g.tolerance !== undefined &&
        (!Number.isFinite(g.tolerance) || g.tolerance < 0)) ||
      Object.keys(g).some(
        (key) => !["metric", "direction", "tolerance"].includes(key),
      )
    )
      throw Error(
        "Invalid regression guard in confirmation. Use a unique metric, direction and optional tolerance.",
      );
    metrics.add(g.metric);
  }
  if (!Array.isArray(inputs) || inputs.length > 16)
    throw Error("Invalid confirmation inputs");
  const paths = [
    name === "default" ? "aptllm.json" : "challenges/" + name + "/aptllm.json",
    c.solution,
    ...c.inputs,
    ...(c.proposalInputs ?? []),
  ].map((p) => String(p).toLowerCase());
  for (const input of inputs) {
    if (
      typeof input !== "string" ||
      !input
        .split("/")
        .every(
          (segment) =>
            /^[\w. -]+$/.test(segment) &&
            ![".", "..", ".git", ".aptllm", ".nest"].includes(
              segment.toLowerCase(),
            ),
        )
    )
      throw Error("Invalid confirmation input path");
    const path = input.toLowerCase();
    if (
      paths.some(
        (p) =>
          p === path || p.startsWith(path + "/") || path.startsWith(p + "/"),
      )
    )
      throw Error(
        "Confirmation inputs must be distinct from search files and one another.",
      );
    paths.push(path);
  }
  return { flag, inputs, guards };
}

const challengeFields = new Set([
  "$schema",
  "metadata",
  "title",
  "objective",
  "ideas",
  "status",
  "direction",
  "metric",
  "solution",
  "inputs",
  "evaluate",
  "timeoutMs",
  "validate",
  "tests",
  "subjects",
  "receiptSchema",
  "volunteer",
  "criteria",
  "seeds",
  "propose",
  "proposalInputs",
  "bounds",
  "confirmation",
]);
export function checkFields(manifest) {
  if (
    Object.keys(manifest).some(
      (key) => !challengeFields.has(key) && !key.startsWith("x-"),
    )
  )
    throw Error(
      "Unknown challenge field. Use validate for tests and confirmation.guards for held-out checks. Move custom annotations into metadata or an x- field.",
    );
}

export function checkContract(c, name) {
  const require = (ok, field) => {
    if (!ok)
      throw Error(
        "Unsupported or invalid " +
          field +
          ". Check the manifest with aptllm --challenge " +
          name +
          " check and use aptllm --challenge " +
          name +
          " compare --base HEAD.",
      );
  };
  require(c && typeof c === "object", "manifest");
  checkFields(c);
  if (c.bounds !== undefined) checkGrid(c.bounds);
  require(text(c.title), "title");
  require(c.objective === undefined ||
    (typeof c.objective === "string" &&
      c.objective.length <= 2000), "objective");
  require(c.ideas === undefined ||
    (Array.isArray(c.ideas) &&
      c.ideas.length <= 32 &&
      c.ideas.every(text)), "ideas");
  require(c.volunteer === undefined || volunteer(c.volunteer), "volunteer");
  require(c.status === undefined || c.status === "open", "status");
  require(c.tests === undefined, "tests (use validate)");
  require(c.seeds === undefined, "repeated seeds");
  require(Array.isArray(c.inputs) && c.inputs.length <= 64, "inputs");
  require(argv(c.evaluate), "evaluate command or execution profile");
  require(c.validate === undefined ||
    (argv(c.validate) && c.volunteer === undefined), "validate command");
  require(c.propose === undefined || argv(c.propose), "propose command");
  require(c.proposalInputs === undefined ||
    Array.isArray(c.proposalInputs), "proposal inputs");
  if (c.confirmation !== undefined) checkConfirmation(c, name);
  require(direction(c.direction) &&
    Number.isSafeInteger(c.timeoutMs) &&
    c.timeoutMs > 0 &&
    c.timeoutMs <= 2147478647, "evaluation policy");
  require(text(c.metric), "metric");
  c.metric = c.metric.trim();
  if (c.subjects !== undefined) {
    require(Array.isArray(c.subjects) &&
      c.subjects.length > 0 &&
      c.subjects.length <= 16 &&
      c.subjects.every(
        (s) =>
          s &&
          ["repository", "project", "model", "dataset", "runtime"].includes(
            s.kind,
          ) &&
          label(s.id) &&
          label(s.revision) &&
          Object.keys(s).length === 3,
      ) &&
      new Set(c.subjects.map((s) => s.kind + ":" + s.id)).size ===
        c.subjects.length, "subjects");
  }
  if (c.receiptSchema !== undefined)
    require(label(c.receiptSchema), "receiptSchema");
  if (c.criteria !== undefined) {
    const allowed = new Set([
      "name",
      "direction",
      "weight",
      "scale",
      "min",
      "max",
    ]);
    require(Array.isArray(c.criteria) &&
      c.criteria.length > 0 &&
      c.criteria.length <= 32 &&
      c.criteria.every(
        (x) =>
          x &&
          Object.keys(x).every((k) => allowed.has(k)) &&
          typeof x.name === "string" &&
          /^[a-zA-Z][\w.-]{0,63}$/.test(x.name) &&
          direction(x.direction) &&
          Number.isFinite(x.weight) &&
          x.weight >= 0 &&
          (x.scale === undefined ||
            (Number.isFinite(x.scale) && x.scale > 0)) &&
          (x.min === undefined || Number.isFinite(x.min)) &&
          (x.max === undefined || Number.isFinite(x.max)) &&
          (x.min ?? -Infinity) <= (x.max ?? Infinity),
      ) &&
      c.criteria.some((x) => x.weight > 0) &&
      new Set(c.criteria.map((x) => x.name)).size ===
        c.criteria.length, "criteria");
  }
}
