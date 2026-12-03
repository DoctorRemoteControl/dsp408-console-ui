import assert from "node:assert/strict";
import test from "node:test";
import { compileSurface } from "../web/surface-layout.js";
import { connectSurfaceTarget, disconnectSurfaceTarget } from "../web/surface-targets.js";

const gain = { channel: "Out1", parameter: "gain" };
const threshold = { channel: "Out1", parameter: "limiter-threshold" };
const bind = (source, target, deviceId = "@selected") => ({ source, deviceId, ...target });
const fader = (id, label) => ({ id, type: "fader", label, min: -12, max: 0, initial: 0 });

function surface({ bindings = [], nodes = [] } = {}) {
  return compileSurface({
    version: 1, id: "house", name: "House", columns: 2, scenes: [],
    widgets: [
      { id: "master", type: "fader", label: "Master", control: "master" },
      { id: "trim", type: "fader", label: "Trim", control: "trim" },
      { id: "night", type: "fader", label: "Night", control: "night" },
    ],
    profile: { version: 1, name: "House", bindings,
      nodes: [fader("master", "Master"), fader("trim", "Trim"), fader("night", "Night"), ...nodes] },
  });
}

test("a fader can add gain and limiter targets with one selected-DSP binding per physical parameter", () => {
  const first = connectSurfaceTarget(surface(), "master", gain);
  const output = compileSurface(connectSurfaceTarget(compileSurface(first.surface), "master", threshold).surface);
  assert.deepEqual(output.mapping.evaluate({ master: -3 }), [
    { ...bind("master", gain), offset: -3 }, { ...bind("master", threshold), offset: -3 },
  ]);
  assert.deepEqual(output.surface.widgets.map(({ id }) => id), ["master", "trim", "night"]);
});

test("a collision is explicit and adding a fader preserves the imported device and other target calculations", () => {
  const otherOutput = { channel: "Out2", parameter: "limiter-threshold" };
  const original = surface({ nodes: [{ id: "sum", type: "add", inputs: ["master", "trim"] }],
    bindings: [bind("sum", threshold, "house-dsp"), bind("sum", otherOutput, "house-dsp")] });
  const proposal = connectSurfaceTarget(original, "night", threshold);
  assert.deepEqual(proposal.conflict, ["master", "trim"]);
  assert.equal(proposal.surface, undefined);

  const reviewed = compileSurface(connectSurfaceTarget(original, "night", threshold, { combine: true }).surface);
  const values = reviewed.mapping.evaluate({ master: -2, trim: -3, night: -4 });
  assert.deepEqual(values.map(({ channel, deviceId, offset }) => ({ channel, deviceId, offset })), [
    { channel: "Out1", deviceId: "house-dsp", offset: -9 },
    { channel: "Out2", deviceId: "house-dsp", offset: -5 },
  ]);
  assert.equal(connectSurfaceTarget(reviewed, "night", threshold, { combine: true }).surface, undefined);

  const detached = compileSurface(disconnectSurfaceTarget(reviewed, "trim", threshold));
  assert.deepEqual(detached.mapping.evaluate({ master: -2, trim: -3, night: -4 }).map(({ offset }) => offset), [-6, -5]);
  assert.deepEqual(original.surface.profile.nodes.find(({ id }) => id === "sum").inputs, ["master", "trim"]);
});

test("a simple removal preserves unrelated targets and an indirect formula stays intact", () => {
  const original = surface({ nodes: [{ id: "scaled", type: "scale", input: "master", factor: 2 },
    { id: "sum", type: "add", inputs: ["master", "scaled", "trim"] }],
  bindings: [bind("master", gain), bind("sum", threshold)] });
  assert.equal(disconnectSurfaceTarget(original, "master", threshold), undefined);
  assert.equal(connectSurfaceTarget(original, "master", threshold, { combine: true }).surface, undefined);
  const detached = compileSurface(disconnectSurfaceTarget(original, "master", gain));
  assert.deepEqual(detached.mapping.evaluate({ master: -2, trim: -3 }), [{ ...bind("sum", threshold), offset: -9 }]);
});

test("removing the only named target keeps remaining assignments on the original DSP", () => {
  const original = surface({ bindings: [bind("master", gain, "house-dsp"), bind("trim", threshold),
    bind("night", { channel: "Out2", parameter: "limiter-threshold" })] });
  const detached = compileSurface(disconnectSurfaceTarget(original, "master", gain));
  assert.equal(detached.requiredDevice, "house-dsp");
  assert.deepEqual(detached.surface.profile.bindings, [
    bind("trim", threshold, "house-dsp"),
    bind("night", { channel: "Out2", parameter: "limiter-threshold" }, "house-dsp"),
  ]);
});

test("assignments keep absolute mode and address distinct PEQ bands independently", () => {
  const first = { channel: "Out1", parameter: "peq-gain", band: 2, mode: "absolute" };
  const second = { ...first, band: 3 };
  const assigned = connectSurfaceTarget(surface(), "master", first).surface;
  assert.deepEqual(assigned.profile.bindings, [bind("master", first)]);
  const both = connectSurfaceTarget(compileSurface(assigned), "trim", second).surface;
  assert.deepEqual(both.profile.bindings, [bind("master", first), bind("trim", second)]);
  const remaining = disconnectSurfaceTarget(compileSurface(both), "master", first);
  assert.deepEqual(remaining.profile.bindings, [bind("trim", second)]);
  assert.equal(connectSurfaceTarget(compileSurface(assigned), "trim", first, { combine: true }).surface, undefined);
});
