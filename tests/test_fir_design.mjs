import assert from "node:assert/strict";
import test from "node:test";
import {
  designFir, exportFirText, FIR_RATE, FIR_TAPS, parseFirText, parseMeasurement, responseDb, targetDb,
} from "../web/fir-design.js";

function close(actual, expected, tolerance) {
  assert.ok(Math.abs(actual - expected) < tolerance, `${actual} differs from ${expected} by more than ${tolerance}`);
}
const points = (...pairs) => pairs.map(([hz, db]) => ({ hz, db }));
const coefficientFile = (first) => [first, ...Array(511).fill("0")].join("\n");

test("interpolates dB against log frequency and holds the endpoint gains", () => {
  const curve = points([100, -12], [10000, 0]);
  assert.equal(targetDb(curve, 0), -12);
  close(targetDb(curve, 1000), -6, 1e-12);
  assert.equal(targetDb(curve, 48000), 0);
  close(targetDb(points([10, 70], [1000, 100]), 100), 85, 1e-12);
  close(targetDb(points([1e-300, 40], [1e300, 100]), 1), 70, 1e-10);
});

test("constant targets preserve absolute gain across the entire 96 kHz spectrum", () => {
  assert.equal(FIR_RATE, 96000);
  assert.equal(FIR_TAPS, 512);
  for (const db of [-24, 0, 12]) {
    const taps = designFir(points([20, db], [20000, db]));
    assert.ok(taps instanceof Float32Array);
    assert.equal(taps.length, 512);
    for (const hz of [0, 20, 250, 4000, 20000, 48000]) close(responseDb(taps, hz), db, 1e-5);
    close(taps[256], 10 ** (db / 20), 1e-6);
  }
});

test("the painted filter follows broad shelves and shows finite-length smoothing at bass", () => {
  const curve = points([20, -10], [1200, -10], [4000, 6], [20000, 6]);
  const taps = designFir(curve);
  close(responseDb(taps, 200), -10, 0.15);
  close(responseDb(taps, 8000), 6, 0.15);
  assert.equal(taps[0], 0);
  for (let i = 1; i < 256; i++) assert.equal(taps[256 - i], taps[256 + i]);

  const narrow = points([20, 0], [50, 12], [100, 0], [20000, 0]);
  const bass = responseDb(designFir(narrow), 50);
  assert.ok(bass > 0.5 && bass < 9, `actual ${bass} dB for a narrow +12 dB target`);
});

test("rejects invalid or unordered design nodes", () => {
  for (const curve of [[], points([0, 1]), points([20001, 0]), points([200, -25]), points([20, 13]),
    points([100, NaN]), points([100, 0], [100, 1]), points([200, 0], [100, 1])]) {
    assert.throws(() => designFir(curve));
  }
});

test("computes the DTFT of arbitrary imported taps including interference and silence", () => {
  const taps = new Float32Array(512);
  assert.equal(responseDb(taps, 100), -Infinity);
  taps[7] = 0.5;
  taps[19] = -0.5;
  assert.equal(responseDb(taps, 0), -Infinity);
  close(responseDb(taps, 4000), 0, 1e-8);
  close(responseDb(taps, 2000), -3.01029995664, 1e-8);
});

test("reads decimal Float32 taps and the separators accepted by the DSP importer", () => {
  const text = "+0.5, -.25;1e-1\t2.E-3\r\n-0.0\v" + Array(507).fill("0").join("\f");
  const taps = parseFirText(text);
  assert.ok(taps instanceof Float32Array);
  assert.deepEqual(taps.slice(0, 5), new Float32Array([0.5, -0.25, 0.1, 0.002, -0]));
  assert.equal(taps.length, 512);
});

test("validates tap count, token length, Float32 range, decimal syntax and file size", () => {
  for (const value of ["1e999", "-3.5e38", "1_0", "0x1", "NaN", "Infinity", "1,2", ".", "1e",
    "\ufeff0", "0".repeat(64), "340282356779733661637539395458142568448"]) {
    assert.throws(() => parseFirText(coefficientFile(value)), undefined, value);
  }
  assert.throws(() => parseFirText("0\n".repeat(511)));
  assert.throws(() => parseFirText("0\n".repeat(513)));
  assert.throws(() => parseFirText(coefficientFile("0") + " ".repeat(32768)));
});

test("matches direct decimal-to-Float32 rounding on both sides of a midpoint", () => {
  for (const [token, expected] of [
    ["340282356779733661637539395458142568447", 3.4028234663852886e38],
    ["1.0000000596046447753906250001", 1.0000001192092896],
    ["-1.0000000596046447753906250001", -1.0000001192092896],
    ["1.000000059604644775390625", 1],
    ["1.0000000596046447753906249999", 1],
    ["7.006492321624085354618647916449580657e-46", 1.401298464324817e-45],
  ]) assert.equal(parseFirText(coefficientFile(token))[0], expected, token);
});

test("writes one coefficient per line and round-trips every Float32 bit, including negative zero", () => {
  const taps = designFir(points([20, -10], [1000, 5], [20000, -6]));
  taps.set([-0, 3.4028234663852886e38, -1.401298464324817e-45]);
  const text = exportFirText(taps);
  assert.equal(text.split("\n").length, 513);
  assert.ok(text.endsWith("\n"));
  assert.deepEqual(new Uint8Array(parseFirText(text).buffer), new Uint8Array(taps.buffer));
  assert.throws(() => exportFirText(taps.subarray(1)));
  taps[12] = Infinity;
  assert.throws(() => exportFirText(taps));
});

test("selects the measured column from FIR Tools design CSV and preserves the full measurement", () => {
  const csv = "frequency_hz,measured_db,target_db,correction_db,final_fir_gain_db\r\n" +
    "48000,-61,-20,12,8\r\n20,13,0,-6,-4\r\n";
  assert.deepEqual(parseMeasurement(csv), points([20, 13], [48000, -61]));
  assert.deepEqual(parseMeasurement("target_db,measured_db,frequency_hz\n4,-9,1500"), points([1500, -9]));
});

test("accepts two-column Hz/dB measurements with plain text or delimited fields", () => {
  const expected = points([30, -27], [20000, 4]);
  for (const file of ["30 -27\n20000\t4", "Hz,dB\r\n30,-27\r\n2e4,+4", "\ufeffdB;Hz\n-27;30\n4;20000"]) {
    assert.deepEqual(parseMeasurement(file), expected);
  }
});

test("rejects ambiguous measurements, invalid rows, duplicate frequencies and oversize files", () => {
  for (const file of ["", "Hz,dB", "frequency_hz,gain_db\n100,3", "frequency_hz,target_db\n100,3",
    "Hz,dB,measured_db\n100,3,4", "Hz,Hz,measured_db\n100,200,3", "20 1 2", "20,,1", "20;Inf", "20;1e999",
    "-20;1", "0;1", "0x40 4", "100,2\n100,3", "100,1\n200", "20,1\n".padEnd(524289, " "),
    Array.from({ length: 8193 }, (_, i) => (i + 1) + ",0").join("\n")]) {
    assert.throws(() => parseMeasurement(file), undefined, file.slice(0, 60));
  }
});
