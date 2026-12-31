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
export function checkConfirmation(c) {
  if (!["--confirm", "--confirmation"].includes(c.confirmation?.flag))
    throw Error("Missing confirmation protocol or unsupported flag");
  if (c.evaluate.some((arg) => /^--confirm(?:ation)?(?:=|$)/.test(arg)))
    throw Error(
      "Reserve confirmation for the selected candidate. Remove --confirm and --confirmation from evaluate.",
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
  if (c.confirmation !== undefined) checkConfirmation(c);
  require(c.validate === undefined ||
    (argv(c.validate) && c.volunteer === undefined), "validate command");
  require(c.propose === undefined || argv(c.propose), "propose command");
  require(c.proposalInputs === undefined ||
    Array.isArray(c.proposalInputs), "proposal inputs");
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
