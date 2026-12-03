import assert from "node:assert/strict";
import test from "node:test";
import * as display from "../web/surface-display.js";

test("value tiles can display a selected leaf including a false DSP switch", () => {
  const tile = { type: "value", channel: "Out2", parameter: "matrix-route", input: "InC" };
  const state = { online: true, channels: new Map(), limiters: new Map(), valueFor: binding =>
    binding.channel === tile.channel && binding.input === "InC" ? false : undefined };
  assert.deepEqual(display.surfaceDisplay(tile, state), { value: false, available: true });
});

test("tiles share a read per bank and old responses never replace a newer snapshot", async () => {
  const pending = [];
  let updates = 0;
  const cache = display.createSurfaceReadCache({ readStructured(op, params) {
    return new Promise(resolve => pending.push({ op, params, resolve }));
  }, notify() { updates++; }, isCurrent: () => true });
  const spec = { key: "peq-json/Out1", operation: "peq-json", params: { channel: "Out1" } };
  cache.read(spec, "1");
  cache.read(spec, "1");
  assert.equal(pending.length, 1);
  cache.read(spec, "2");
  assert.equal(pending.length, 2);
  cache.remember(spec.key, { bands: [3] }, "2");
  pending[1].resolve({ bands: [2] });
  pending[0].resolve({ bands: [1] });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(cache.read(spec, "2"), { bands: [3] });
  assert.equal(updates, 0);
});

test("failed display reads retry after four seconds on the same settings revision", async t => {
  let now = 0;
  t.mock.method(performance, "now", () => now);
  let attempts = 0;
  const cache = display.createSurfaceReadCache({ async readStructured() {
    if (++attempts === 1) throw Error("unavailable");
    return { threshold: -26 };
  }, notify() {}, isCurrent: () => true });
  const spec = { key: "compressor", operation: "compressors-json" };
  cache.read(spec, "1");
  await new Promise(resolve => setImmediate(resolve));
  cache.read(spec, "1");
  assert.equal(attempts, 1);
  now = 4000;
  cache.read(spec, "1");
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(cache.read(spec, "1"), { threshold: -26 });
});
