import assert from "node:assert/strict";
import test from "node:test";
import { crossoverResponse } from "../web/settings-crossover-plot.js";
import { frequencyHz, frequencySelector, maxFrequencySelector } from "../web/filter-frequency.js";

test("every editable cutoff retains its DSP selector at the precision shown in the form", () => {
  assert.equal(maxFrequencySelector, 300);
  assert.equal(frequencyHz(170), 1000);
  for (let selector = 0; selector <= 300; selector++) {
    assert.equal(frequencySelector(Number(frequencyHz(selector).toFixed(2))), selector);
  }
});

test("nominal crossover curves use the family cutoff and attenuate the correct side", () => {
  const functionAt = (mode, hz, highPass = false) => crossoverResponse({ mode, frequency_hz: 1000 }, hz, highPass);
  assert.equal(functionAt("bypass", 20000), 0);
  for (const [family, slopes, cutoffDb] of [
    ["bw", [6, 12, 18, 24, 30, 36, 42, 48], -10 * Math.log10(2)],
    ["bs", [6, 12, 18, 24, 30, 36, 42, 48], -10 * Math.log10(2)],
    ["lr", [12, 24, 36, 48], -20 * Math.log10(2)],
  ]) {
    for (const slope of slopes) {
      const mode = family + slope;
      assert.ok(Math.abs(functionAt(mode, 1000) - cutoffDb) < 1e-6, mode);
      assert.ok(functionAt(mode, 100) > functionAt(mode, 10000), mode);
      assert.ok(functionAt(mode, 100, true) < functionAt(mode, 10000, true), mode);
    }
  }
});
