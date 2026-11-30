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
  const knee = limiter.fields[4];
  assert.equal(knee.step, 1);
  assert.equal(knee.storedDb("6.000"), 6);
  assert.ok(Number.isNaN(knee.storedDb("6.00000000000000000001")));
});

test("typed decimals retain their side of a device step before binary conversion", async () => {
  const { dbInRange, storedDbStep } = await import("../web/db-steps.js");
  for (const [control, text, expected] of [
    ["gain", "-15.950000000000000001", -16], ["gain", "-1595e-2", -15.9],
    ["matrix", "-0.899999999999999999", -0.8], ["peq", "+.899999999999999999", 0.8],
    ["threshold", "64999999999999999999e-19", 6], ["threshold", "0e999999", 0],
  ]) assert.equal(storedDbStep(text, control), expected);
  assert.equal(dbInRange("12.000000000000000001", -12, 12), false);
  assert.equal(dbInRange("-90.000000000000000001", -90, 20), false);
  assert.equal(dbInRange("1.2e1", -12, 12), true);
  assert.equal(dbInRange(".0000001", 0, 0), false);
  for (const invalid of ["0x0a", "", true, null, Infinity])
    assert.equal(dbInRange(invalid, -90, 20), false);
});
