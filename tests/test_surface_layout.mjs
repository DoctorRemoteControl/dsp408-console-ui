import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { compileSurface, SurfaceError, surfaceIconLabels } from "../web/surface-layout.js";

const profile = (nodes = [], bindings = []) => ({ version: 1, name: "System levels", nodes, bindings });
const fader = (id = "level") => ({ id, type: "fader", min: -12, max: 6, initial: -3 });
const toggle = { id: "enabled", type: "switch", initial: false };
const binding = (source = "level", channel = "Out1", parameter = "gain", deviceId = "@selected") =>
  ({ source, channel, parameter, deviceId });
const surface = (changes = {}) => ({
  version: 1, id: "test-surface", name: "Control surface", profile: profile(), widgets: [], scenes: [], ...changes,
});
const slider = { id: "slider", type: "fader", label: "Level", control: "level" };
const scene = (values) => ({ id: "quiet", name: "Quiet", values });

function rejects(input, code, path) {
  assert.throws(() => compileSurface(input), (error) => {
    assert.ok(error instanceof SurfaceError);
    assert.equal(error.code, code);
    assert.equal(error.path, path);
    return true;
  });
}

test("normalizes layout defaults and keeps opaque node IDs and partial scene values", () => {
  const input = surface({ profile: profile([fader("Main_level"), toggle]),
    widgets: [{ ...slider, control: "Main_level" }], scenes: [scene({ Main_level: -8 })] });
  const compiled = compileSurface(input);
  assert.deepEqual(compiled.surface, { ...input, columns: 2,
    profile: profile([{ ...fader("Main_level"), step: 0.1 }, toggle]),
    widgets: [{ ...slider, control: "Main_level", span: 1 }],
  });
  assert.deepEqual(compiled.widgets, compiled.surface.widgets);
  assert.deepEqual(compiled.scenes, [scene({ Main_level: -8 })]);
  assert.equal(compiled.requiredDevice, null);
  assert.deepEqual(compiled.channels, []);
  assert.deepEqual(compiled.policy, []);
});

test("tile icons round trip without changing bindings and reject unsupported names", async () => {
  const plain = surface({ profile: profile([fader()], [binding()]), widgets: [slider] });
  const decorated = surface({ ...plain, widgets: [{ ...slider, icon: "limiter" }] });
  const compiled = compileSurface(decorated);
  assert.equal(compiled.widgets[0].icon, "limiter");
  assert.deepEqual(compiled.policy, compileSurface(plain).policy);
  rejects(surface({ ...plain, widgets: [{ ...slider, icon: "unknown" }] }), "invalid-value", "widgets[0].icon");
  const schema = JSON.parse(await readFile(new URL("../docs/surface-layout.schema.json", import.meta.url), "utf8"));
  assert.deepEqual(schema.$defs.widget.properties.icon.enum, Object.keys(surfaceIconLabels));
});

test("derives writes through both branches and the boolean condition, with widget-specific absolute bounds", () => {
  const compiled = compileSurface(surface({
    profile: profile([
      fader(), fader("trim"), toggle, { id: "zero", type: "constant", value: 0 },
      { id: "scale", type: "scale", input: "level", factor: 0.5 },
      { id: "choice", type: "if", condition: "enabled", then: "scale", else: "trim" },
    ], [binding("choice"), binding("scale", "Out2", "limiter-threshold", "dsp-1"), binding("zero", "InD")]),
    widgets: [
      { ...slider, limits: { gain: { min: -20, max: -2 } } },
      { id: "toggle", type: "button", label: "Switch", control: "enabled" },
      { id: "scene", type: "button", label: "Quiet", scene: "quiet" },
      { id: "meter", type: "meter", label: "Output level", channel: "Out3" },
      { id: "clip", type: "indicator", label: "Clipping", source: "clip", channel: "Out1" },
      { id: "online", type: "indicator", label: "Connected", source: "online" },
      { id: "value", type: "value", label: "Current level", channel: "InA", parameter: "gain" },
    ],
    scenes: [scene({ trim: -8, level: -2 })],
  }));

  assert.equal(compiled.requiredDevice, "dsp-1");
  assert.deepEqual(compiled.channels, ["Out1", "Out2", "InD", "Out3", "InA"]);
  assert.deepEqual(compiled.policy, [
    { widget: "slider", operation: "gain", channel: "Out1", min: -20, max: -2 },
    { widget: "slider", operation: "limiter", channel: "Out2", min: -90, max: 20 },
    { widget: "toggle", operation: "gain", channel: "Out1", min: -60, max: 12 },
    { widget: "scene", operation: "gain", channel: "Out1", min: -60, max: 12 },
    { widget: "scene", operation: "limiter", channel: "Out2", min: -90, max: 20 },
  ]);
  assert.equal(compiled.mapping.evaluate({ enabled: true })[0].offset, -1.5);
});

test("rejects surface and widget fields outside their declared forms", () => {
  const editable = { profile: profile([fader(), toggle]) };
  const oneWidget = (changed) => surface({ ...editable, widgets: [changed] });
  for (const [invalid, code, path] of [
    [null, "invalid-type", "surface"],
    [surface({ version: 2 }), "unsupported-version", "version"],
    [surface({ id: "Test" }), "invalid-value", "id"],
    [surface({ id: "x\n" }), "invalid-value", "id"],
    [surface({ name: " " }), "invalid-value", "name"],
    [surface({ columns: 7 }), "invalid-range", "columns"],
    [surface({ extra: 1 }), "unknown-field", "extra"],
    [surface({ widgets: [slider, slider], ...editable }), "duplicate-id", "widgets[1].id"],
    [surface({ scenes: [scene({}), scene({})] }), "duplicate-id", "scenes[1].id"],
    [oneWidget({ ...slider, span: 3 }), "invalid-range", "widgets[0].span"],
    [oneWidget(null), "invalid-type", "widgets[0]"],
    [oneWidget({ ...slider, channel: "Out1" }), "unknown-field", "widgets[0].channel"],
    [oneWidget({ ...slider, control: "missing" }), "missing-reference", "widgets[0].control"],
    [oneWidget({ ...slider, control: "enabled" }), "type-mismatch", "widgets[0].control"],
    [oneWidget({ id: "button", type: "button", label: "Press" }), "invalid-value", "widgets[0]"],
    [oneWidget({ id: "button", type: "button", label: "Press", control: "enabled", scene: "quiet" }),
      "invalid-value", "widgets[0]"],
    [oneWidget({ id: "button", type: "button", label: "Press", control: "level" }),
      "type-mismatch", "widgets[0].control"],
    [oneWidget({ id: "button", type: "button", label: "Press", scene: "unknown" }),
      "missing-reference", "widgets[0].scene"],
    [oneWidget({ id: "indicator", type: "indicator", label: "Online", source: "online", channel: "Out1" }),
      "unknown-field", "widgets[0].channel"],
    [oneWidget({ id: "indicator", type: "indicator", label: "Clip", source: "clip" }),
      "invalid-value", "widgets[0].channel"],
    [oneWidget({ id: "value", type: "value", label: "Limit", channel: "InA", parameter: "limiter-threshold" }),
      "invalid-value", "widgets[0].channel"],
    [oneWidget({ id: "meter", type: "meter", label: "Level", channel: "InA\n" }),
      "invalid-value", "widgets[0].channel"],
    [oneWidget({ id: "meter", type: "meter", label: "Level", channel: "Out1", limits: {} }),
      "unknown-field", "widgets[0].limits"],
    [oneWidget({ ...slider, limits: { gain: { min: -61, max: 12 } } }), "invalid-range", "widgets[0].limits.gain.min"],
    [oneWidget({ ...slider, limits: { "limiter-threshold": { min: -1, max: -6 } } }),
      "invalid-range", "widgets[0].limits.limiter-threshold.max"],
    [oneWidget({ ...slider, limits: { gain: { min: -1, max: 21 } } }), "invalid-range", "widgets[0].limits.gain.max"],
  ]) rejects(invalid, code, path);
});

test("checks embedded mapping and scene overrides before making a surface available", () => {
  const nodes = [fader(), toggle];
  for (const [values, code, path] of [
    [undefined, "invalid-type", "scenes[0].values"],
    [null, "invalid-type", "scenes[0].values"],
    [{ noSuchControl: 2 }, "unknown-control", "scenes[0].values.noSuchControl"],
    [{ level: 8 }, "invalid-range", "scenes[0].values.level"],
    [{ enabled: 1 }, "invalid-type", "scenes[0].values.enabled"],
  ]) rejects(surface({ profile: profile(nodes), scenes: [scene(values)] }), code, path);
  rejects(surface({ profile: null }), "invalid-type", "profile");
  rejects(surface({ profile: { ...profile(), profile: {} } }), "unknown-field", "profile.profile");
  rejects(surface({ profile: profile([{ ...fader(), initial: 7 }]) }), "invalid-range", "profile.nodes[0].initial");

  const overflowNodes = Array.from({ length: 60 }, (_, index) => ({
    id: `scale-${index}`, type: "scale", factor: 1e6, input: index ? `scale-${index - 1}` : "level",
  }));
  const overflowingProfile = profile([{ ...fader(), initial: 0 }, ...overflowNodes], [binding("scale-59")]);
  rejects(surface({ profile: overflowingProfile, scenes: [scene({ level: 2 })] }),
    "non-finite-result", "scenes[0].values");
  overflowingProfile.nodes[0].initial = 2;
  rejects(surface({ profile: overflowingProfile }), "non-finite-result", "profile.nodes[52]");
});

test("rejects several selected DSP requirements or duplicate physical targets", () => {
  rejects(surface({ profile: profile([fader()], [
    binding("level", "Out1", "gain", "dsp-1"), binding("level", "Out2", "gain", "dsp-2"),
  ]) }), "multiple-devices", "profile.bindings[1].deviceId");
  rejects(surface({ profile: profile([fader()], [
    binding(), binding("level", "Out1", "gain", "dsp-1"),
  ]) }), "duplicate-target", "profile.bindings[1]");
});

test("compiles the documented surface example", async () => {
  const input = await readFile(new URL("../docs/surface-example.json", import.meta.url), "utf8");
  const compiled = compileSurface(JSON.parse(input));
  assert.deepEqual(compiled.widgets.map(({ type }) => type), ["fader", "button", "button", "meter", "indicator", "value"]);
  assert.deepEqual(compiled.scenes[0].values, { master: -12, night: true });
  assert.deepEqual(compiled.channels, ["Out1"]);
});

test("selector-specific grants, readouts and both matrix channels survive a round trip", () => {
  const b = { ...binding("enabled", "Out1", "matrix-route"), input: "InB" };
  const display = { id: "band", label: "Band 2", type: "value", channel: "InA", parameter: "peq-q", band: 2 };
  const compiled = compileSurface(surface({ profile: profile([toggle], [b]), widgets: [
    { type: "button", id: "routing", label: "B to 1", control: "enabled" }, display] }));
  assert.deepEqual(compiled.policy, [{ widget: "routing", operation: "matrix-route-InB", channel: "Out1", min: 0, max: 1 }]);
  assert.equal(compiled.widgets[1].band, 2);
  assert.deepEqual(new Set(compiled.channels), new Set(["InA", "InB", "Out1"]));
});
