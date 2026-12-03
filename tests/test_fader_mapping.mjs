import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { compileMapping, MappingError } from "../web/fader-mapping.js";

const profile = (nodes = [], bindings = []) => ({ version: 1, name: "System levels", nodes, bindings });
const fader = (id = "level") => ({ id, type: "fader", min: -12, max: 6, initial: -3 });
const constant = (id, value) => ({ id, type: "constant", value });
const binding = (source = "level", deviceId = "@selected", channel = "Out1", parameter = "gain") =>
  ({ source, deviceId, channel, parameter });

function rejects(run, code, path) {
  assert.throws(run, (error) => {
    assert.ok(error instanceof MappingError);
    assert.equal(error.code, code);
    assert.equal(error.path, path);
    return true;
  });
}

test("evaluates the documented stage and foyer profile", async () => {
  const example = await readFile(new URL("../docs/fader-profile-example.json", import.meta.url), "utf8");
  const mapping = compileMapping(JSON.parse(example));
  const offsets = (values) => mapping.evaluate(values).map(({ offset }) => offset);
  assert.deepEqual(offsets({ master: -3, stage: -2 }), [-5, -3, -1.5, -1.5]);
  assert.deepEqual(offsets({ master: -3, stage: -2, night: true }), [-5, -3, -4.5, -4.5]);
});

test("evaluates composed arithmetic and conditions in dependency order", () => {
  const targets = [binding("limited"), binding("boost", "USB DSP 2", "Out8", "limiter-threshold"),
    binding("level", "USB DSP 2", "InD")];
  const mapping = compileMapping(profile([
    { id: "limited", type: "clamp", input: "conditional", min: -5, max: 4 },
    { id: "conditional", type: "if", condition: "enabled", then: "sum", else: "level" },
    { id: "sum", type: "add", inputs: ["level", "boost", "one"] },
    { ...fader(), label: "Master level" },
    { id: "boost", type: "scale", input: "level", factor: 2 },
    { id: "enabled", type: "switch", initial: false },
    constant("one", 1),
  ], targets));

  assert.deepEqual(mapping.controls, [
    { ...fader(), label: "Master level", step: 0.1 },
    { id: "enabled", type: "switch", initial: false },
  ]);
  assert.deepEqual(mapping.evaluate(), [
    { ...targets[0], offset: -3 }, { ...targets[1], offset: -6 }, { ...targets[2], offset: -3 },
  ]);
  assert.deepEqual(mapping.evaluate({ enabled: true }), [
    { ...targets[0], offset: -5 }, { ...targets[1], offset: -6 }, { ...targets[2], offset: -3 },
  ]);
  assert.deepEqual(mapping.evaluate({ enabled: true, level: 2 }), [
    { ...targets[0], offset: 4 }, { ...targets[1], offset: 4 }, { ...targets[2], offset: 2 },
  ]);
});

test("combines numeric comparisons and boolean nodes in a conditional", () => {
  const mapping = compileMapping(profile([
    fader(), constant("zero", 0), constant("yes", true), constant("no", false),
    { id: "override", type: "switch", initial: false },
    { id: "positive", type: "compare", op: "gt", left: "level", right: "zero" },
    { id: "up", type: "if", condition: "positive", then: "yes", else: "no" },
    { id: "inverted", type: "not", input: "up" },
    { id: "bypass", type: "and", inputs: ["inverted", "override"] },
    { id: "active", type: "or", inputs: ["up", "bypass"] },
    { id: "result", type: "if", condition: "active", then: "level", else: "zero" },
  ], [binding("result")]));

  assert.equal(mapping.evaluate()[0].offset, 0);
  assert.equal(mapping.evaluate({ level: 0.45 })[0].offset, 0.45);
  assert.equal(mapping.evaluate({ override: true })[0].offset, -3);
});

for (const [op, offsets] of [
  ["lt", [1, 0, 0]], ["lte", [1, 1, 0]], ["eq", [0, 1, 0]],
  ["gte", [0, 1, 1]], ["gt", [0, 0, 1]],
]) {
  test(`compares values using ${op}`, () => {
    const mapping = compileMapping(profile([
      fader(), constant("zero", 0), constant("one", 1),
      { id: "condition", type: "compare", op, left: "level", right: "zero" },
      { id: "result", type: "if", condition: "condition", then: "one", else: "zero" },
    ], [binding("result")]));
    assert.deepEqual([-1, 0, 1].map((level) => mapping.evaluate({ level })[0].offset), offsets);
  });
}

test("permits an empty profile", () => {
  const mapping = compileMapping(profile());
  assert.deepEqual(mapping.profile, profile());
  assert.deepEqual(mapping.controls, []);
  assert.deepEqual(mapping.evaluate(), []);
});

test("accepts a decimal fader range one default step wide", () => {
  const mapping = compileMapping(profile([{ ...fader(), min: 0.2, max: 0.3, initial: 0.2 }], [binding()]));
  assert.equal(mapping.controls[0].step, 0.1);
  assert.equal(mapping.evaluate({ level: 0.3 })[0].offset, 0.3);
});

test("isolates compiled evaluation from mutations to profile and control objects", () => {
  const input = profile([fader(), { id: "sum", type: "add", inputs: ["level"] }], [binding("sum")]);
  const mapping = compileMapping(input);
  input.nodes[0].initial = 6;
  input.nodes[1].inputs.pop();
  assert.equal(mapping.profile.nodes[0].initial, -3);
  assert.deepEqual(mapping.profile.nodes[1].inputs, ["level"]);
  assert.doesNotThrow(() => {
    mapping.profile.nodes[0].initial = 2;
    mapping.profile.nodes[1].inputs.pop();
    mapping.controls[0].initial = 1;
    mapping.profile.bindings[0].channel = "Out8";
  });
  assert.deepEqual(mapping.evaluate(), [{ ...binding("sum"), offset: -3 }]);
});

test("keeps opaque IDs exact and permits the same channel and parameter on separate devices", () => {
  const bindings = [binding(), binding("level", " USB:ä/0 "), binding("level", " USB:ä/0 ", "Out1", "limiter-threshold")];
  assert.deepEqual(compileMapping(profile([fader()], bindings)).evaluate(),
    bindings.map((target) => ({ ...target, offset: -3 })));
});

test("rejects duplicate IDs and repeated binding targets", () => {
  rejects(() => compileMapping(profile([fader(), constant("level", 1)])), "duplicate-id", "nodes[1].id");
  rejects(() => compileMapping(profile([fader(), constant("zero", 0)], [binding(), binding("zero")])),
    "duplicate-target", "bindings[1]");
});

test("validates references and detects cycles even in unused nodes", () => {
  rejects(() => compileMapping(profile([{ id: "sum", type: "add", inputs: ["missing"] }])),
    "missing-reference", "nodes[0].inputs[0]");
  rejects(() => compileMapping(profile([fader()], [binding("missing")])), "missing-reference", "bindings[0].source");
  rejects(() => compileMapping(profile([
    { id: "scale", type: "scale", input: "clamp", factor: 1 },
    { id: "clamp", type: "clamp", input: "scale", min: -1, max: 1 },
  ])), "cycle", "nodes[1].input");
});

test("rejects incompatible types without waiting for evaluation", () => {
  const nodes = [fader(), constant("yes", true)];
  for (const [node, path] of [
    [{ id: "sum", type: "add", inputs: ["yes"] }, "inputs[0]"],
    [{ id: "all", type: "and", inputs: ["yes", "level"] }, "inputs[1]"],
    [{ id: "different", type: "if", condition: "yes", then: "level", else: "yes" }, "else"],
    [{ id: "condition", type: "if", condition: "level", then: "yes", else: "yes" }, "condition"],
    [{ id: "comparison", type: "compare", op: "eq", left: "yes", right: "yes" }, "left"],
  ]) rejects(() => compileMapping(profile([...nodes, node])), "type-mismatch", `nodes[2].${path}`);
  rejects(() => compileMapping(profile(nodes, [binding("yes")])), "type-mismatch", "bindings[0].source");
});

test("checks profile, node and binding fields before compiling", () => {
  for (const [input, code, path] of [
    [[], "invalid-type", "profile"],
    [{ ...profile(), version: 2 }, "unsupported-version", "version"],
    [{ ...profile(), name: "\n" }, "invalid-value", "name"],
    [{ ...profile(), nodes: {} }, "invalid-type", "nodes"],
    [profile([null]), "invalid-type", "nodes[0]"],
    [profile([fader("invalid id")]), "invalid-value", "nodes[0].id"],
    [profile([{ id: "script", type: "expression", code: "globalThis.x = 1" }]), "invalid-value", "nodes[0].type"],
    [profile([{ ...fader(), factor: 2 }]), "unknown-field", "nodes[0].factor"],
    [profile([{ ...fader(), initial: "-3" }]), "invalid-type", "nodes[0].initial"],
    [profile([{ ...fader(), initial: 7 }]), "invalid-range", "nodes[0].initial"],
    [profile([{ ...fader(), max: -12 }]), "invalid-range", "nodes[0].max"],
    [profile([{ ...fader(), step: 0 }]), "invalid-range", "nodes[0].step"],
    [profile([{ ...fader(), step: 30 }]), "invalid-range", "nodes[0].step"],
    [profile([{ id: "sw", type: "switch", initial: 0 }]), "invalid-type", "nodes[0].initial"],
    [profile([constant("bad", Infinity)]), "invalid-range", "nodes[0].value"],
    [profile([constant("huge", Number.MAX_VALUE)]), "invalid-range", "nodes[0].value"],
    [profile([{ id: "add", type: "add", inputs: [] }]), "invalid-range", "nodes[0].inputs"],
    [profile([{ id: "clamp", type: "clamp", input: "level", min: 5, max: 0 }]), "invalid-range", "nodes[0].max"],
    [profile([{ id: "comp", type: "compare", op: "===", left: "level", right: "level" }]), "invalid-value", "nodes[0].op"],
    [profile([fader()], [binding("level", "DSP\n2")]), "invalid-value", "bindings[0].deviceId"],
    [profile([fader()], [binding("level", "@selected", "out1")]), "invalid-value", "bindings[0].channel"],
    [profile([fader()], [binding("level", "@selected", "Out1", "threshold")]), "invalid-value", "bindings[0].parameter"],
    [profile([fader()], [binding("level", "@selected", "InA", "limiter-threshold")]), "invalid-value", "bindings[0].channel"],
  ]) rejects(() => compileMapping(input), code, path);
});

test("rejects invalid overrides even for controls that have no bindings", () => {
  const mapping = compileMapping(profile([fader(), { id: "enabled", type: "switch", initial: false }]));
  for (const [values, code, path] of [
    [null, "invalid-type", "values"],
    [{ missing: 1 }, "unknown-control", "values.missing"],
    [{ level: 99 }, "invalid-range", "values.level"],
    [{ level: NaN }, "invalid-range", "values.level"],
    [{ level: "-3" }, "invalid-type", "values.level"],
    [{ enabled: 1 }, "invalid-type", "values.enabled"],
  ]) rejects(() => mapping.evaluate(values), code, path);
});

test("resolves control IDs that match object prototype properties", () => {
  const mapping = compileMapping(profile([fader("constructor")], [binding("constructor")]));
  assert.equal(mapping.evaluate()[0].offset, -3);
  assert.equal(mapping.evaluate({ constructor: 2 })[0].offset, 2);
});

test("skips inactive computation and rejects overflow when an active result is not finite", () => {
  const factors = Array.from({ length: 60 }, (_, index) => ({
    id: `scale-${index}`, type: "scale", factor: 1e6, input: index ? `scale-${index - 1}` : "one",
  }));
  const mapping = compileMapping(profile([
    constant("one", 1), ...factors, { id: "enabled", type: "switch", initial: false },
    { id: "result", type: "if", condition: "enabled", then: "scale-59", else: "one" },
  ], [binding("result")]));
  assert.equal(mapping.evaluate()[0].offset, 1);
  rejects(() => mapping.evaluate({ enabled: true }), "non-finite-result", "nodes[52]");
});

test("typed leaves keep selectors and absolute controls keep their graph value", async () => {
  const { mappingOutputs, policyOperation, targetKey } = await import("../web/mapping-parameters.js");
  const nodes = [{ id: "x", type: "fader", min: -12, max: 12, initial: 4 },
    { id: "s", type: "switch", initial: true }];
  const target = { source: "x", deviceId: "@selected", channel: "Out1", parameter: "peq-gain", band: 2 };
  const doc = { version: 1, name: "Mix", nodes, bindings: [target, { ...target, band: 3, mode: "relative" },
    { source: "s", deviceId: "@selected", channel: "Out1", parameter: "matrix-route", input: "InC" }] };
  const graph = compileMapping(doc);
  assert.deepEqual(mappingOutputs(graph.evaluate({ x: 5, s: false }), graph.evaluate()).map(b => b.offset), [5, 1, 0]);
  assert.equal(targetKey(target), "Out1/peq-gain-2");
  assert.equal(policyOperation(doc.bindings[2]), "matrix-route-InC");
  for (const invalid of [{ ...target, parameter: ["peq-gain"] }, { ...target, band: 10 }, { ...target, channel: "InA", band: 9 }, { ...target, input: "InD" },
    { ...doc.bindings[2], mode: "relative" }, { ...doc.bindings[2], source: "x" }]) {
    assert.throws(() => compileMapping({ ...doc, bindings: [invalid] }));
  }
});

test("the published schemas cover the same parameters and bounds as the editor", async () => {
  const { PARAMETERS } = await import("../web/mapping-parameters.js");
  const schema = async name => JSON.parse(await readFile(new URL("../docs/" + name + ".schema.json", import.meta.url), "utf8"));
  const profile = await schema("fader-profile"), surface = await schema("surface-layout");
  assert.deepEqual(profile.$defs.target.properties.parameter.enum.sort(), Object.keys(PARAMETERS).sort());
  for (const [id, { min, max }] of Object.entries(PARAMETERS)) {
    const ref = surface.$defs.limits.properties[id].$ref.split("/").at(-1);
    for (const limit of Object.values(surface.$defs[ref].properties)) {
      assert.deepEqual([limit.minimum, limit.maximum], [min, max], id);
    }
  }
});
