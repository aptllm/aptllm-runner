// Keep the runner's supported subset explicit. A CLI execution profile can
// include more files, environment, data or a different result selector.
const argv = (v) =>
  Array.isArray(v) &&
  typeof v[0] === "string" &&
  !!v[0].trim() &&
  v.every((s) => typeof s === "string" && !s.includes("\0"));
const direction = (s) => ["min", "max"].includes(s);
const label = (s) => typeof s === "string" && /^[\w][\w./:@+-]{0,199}$/.test(s);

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
  require(direction(c.direction) &&
    Number.isSafeInteger(c.timeoutMs) &&
    c.timeoutMs > 0 &&
    c.timeoutMs <= 2147478647, "evaluation policy");
  require(typeof c.metric === "string" &&
    c.metric.trim() &&
    c.metric.length <= 2000, "metric");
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
