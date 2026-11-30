import assert from "node:assert/strict";
import test from "node:test";
import { gainAtPosition, gainPosition } from "../web/settings-fields.js";

test("every original channel-gain fader position maps to exactly one DSP value", () => {
  const expected = Array.from({ length: 81 }, (_, i) => -60 + i / 2)
    .concat(Array.from({ length: 320 }, (_, i) => (i - 199) / 10));
  assert.equal(expected.length, 401);
  for (const [position, db] of expected.entries()) {
    assert.equal(gainAtPosition(position), db);
    assert.equal(gainPosition(db), position);
  }
});

test("a decimal channel gain midpoint and its nearest lower double select different positions", () => {
  assert.equal(gainPosition(-15.950000000000001), 120);
  assert.equal(gainPosition(-15.95), 121);
});

test("editable dB fields preview the step for their own DSP control", async () => {
  const { matrixGainField } = await import("../web/settings-routing.js");
  const { filterFields } = await import("../web/settings-eq.js");
  const { gate, limiter, compressor } = await import("../web/settings-dynamics.js");
  for (const [spec, entered, expected] of [
    [matrixGainField("InA"), -20.9, -20.5], [matrixGainField("InA"), -19.89, -19.8],
    [matrixGainField("InA"), -0.8999999999999999, -0.8],
    [filterFields[2], -3.19, -3.1], [filterFields[2], 3.19, 3.1],
    [gate.fields[0], -60.3, -60], [limiter.fields[0], 9.9, 9.5], [compressor.fields[0], -0.49, 0],
  ]) assert.equal(spec.storedDb(entered) || 0, expected);
  assert.equal(limiter.fields[4].step, 1);
});
