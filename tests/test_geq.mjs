import assert from "node:assert/strict";
import test from "node:test";
import * as geq from "../web/settings-geq.js";

test("GEQ keeps missing bands unknown and rejects duplicate, mismatched or invalid device values", () => {
  const row = { band: 3, frequency_hz: 31.5, gain_db: -2.3 };
  const data = { channel: "InB", bands: [row] };
  const values = geq.geqBands(data, "InB");
  assert.equal(values.length, 31);
  assert.equal(values[0], null);
  assert.equal(values[2], row);
  assert.throws(() => geq.geqBands(data, "InA"));
  for (const band of [{ ...row, band: 32 }, { ...row, frequency_hz: null }, { ...row, gain_db: 99 }]) {
    assert.throws(() => geq.geqBands({ ...data, bands: [band] }, "InB"));
  }
  assert.throws(() => geq.geqBands({ ...data, bands: [row, row] }, "InB"));
});
