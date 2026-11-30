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
