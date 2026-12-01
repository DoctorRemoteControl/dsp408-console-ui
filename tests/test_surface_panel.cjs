const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const test = require("node:test");
const { chromium } = require("playwright-core");

const surface = {
  version: 1, id: "house", name: "House", columns: 3,
  profile: {
    version: 1, name: "Controls",
    nodes: [
      { id: "master", type: "fader", min: -4, max: 4, step: 0.1, initial: 1 },
      { id: "scale", type: "scale", input: "master", factor: 2 },
      { id: "reduce", type: "switch", initial: false },
      { id: "normal", type: "constant", value: 0 },
      { id: "quiet", type: "constant", value: -3 },
      { id: "threshold", type: "if", condition: "reduce", then: "quiet", else: "normal" },
    ],
    bindings: [
      { source: "scale", deviceId: "@selected", channel: "Out1", parameter: "gain" },
      { source: "threshold", deviceId: "@selected", channel: "Out1", parameter: "limiter-threshold" },
    ],
  },
  widgets: [
    { id: "trim", type: "fader", label: "Master trim", span: 2, control: "master" },
    { id: "switch", type: "button", label: "Reduce", span: 1, control: "reduce" },
    { id: "scene", type: "button", label: "Soundcheck", span: 1, scene: "test" },
    { id: "meter", type: "meter", label: "Level", span: 1, channel: "Out1" },
    { id: "clip", type: "indicator", label: "Out 1 clip", span: 1, source: "clip", channel: "Out1" },
    { id: "gain", type: "value", label: "Current gain", span: 1, channel: "Out1", parameter: "gain" },
    { id: "limiter", type: "value", label: "Current threshold", span: 1, channel: "Out1", parameter: "limiter-threshold" },
    { id: "device", type: "indicator", label: "DSP connection", span: 1, source: "online" },
  ],
  scenes: [{ id: "test", name: "Test", values: { master: -2, reduce: true } }],
};

async function openPanel(t, view = "player", lang = "en") {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 360, height: 800 } });
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  t.after(() => assert.deepEqual(errors, []));
  const markup = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<link rel="stylesheet" href="/style.css"><link rel="stylesheet" href="/surface-panel.css">
<main id="root"></main>
<script type="module">
import { compileSurface } from "/surface-layout.js";
import { mountSurfaceLibrary, mountSurfacePlayer } from "/surface-panel.js";
const surface = ${JSON.stringify(surface)};
const root = document.querySelector("#root");
let panel, captured, identity = 'fixture-1', level = -19, available = true;
const listeners = new Set();
const notify = () => listeners.forEach(callback => callback());
const subscribe = callback => { listeners.add(callback); return () => listeners.delete(callback); };
window.writes = [];
window.changeReading = value => { level = value; notify(); };
window.loseReading = () => { available = false; notify(); };
window.switchDSP = () => { identity = 'fixture-2'; notify(); };
const runtime = {
  describe: () => ({ deviceId: 'desk', identity, label: 'Desk DSP', channels: [
    { id: 'Out1', label: 'Out 1', parameters: ['gain', 'limiter-threshold'] },
  ] }),
  async capture(bindings) {
    captured = new Map(bindings.map(binding => [binding.source,
      { ...binding, deviceId: 'desk', baseline: -12, current: -12 }]));
    return [...captured.values()];
  },
  preview(outputs) {
    return outputs.map(({ source, offset }) => {
      const target = captured.get(source);
      if (!target) throw new Error('Uncaptured target');
      return { ...target, offset, requested: target.baseline + offset };
    });
  },
  async apply(outputs, { widgetId }) {
    const entries = this.preview(outputs);
    if (window.rejectWidget && entries.some(({ requested }) => requested > -10)) {
      return { entries: entries.map(entry => ({ ...entry, state: 'not-sent' })),
        suspended: false, error: 'This control cannot set Out1 to that value.' };
    }
    writes.push({ widgetId, values: entries.map(({ requested }) => requested) });
    if (window.suspend) return { entries: entries.map((entry, index) => ({
      ...entry, state: index ? 'not-sent' : 'confirmed',
    })), suspended: true, error: 'Second change failed' };
    return { entries: entries.map(entry => ({ ...entry, state: 'confirmed' })), suspended: false };
  },
  disarm() { captured = undefined; },
};
const display = widget => ({ available, value: widget.type === 'meter' ? level : widget.type === 'value' ?
  (widget.parameter === 'gain' ? -12 : -16.5) : widget.source === 'online' });
window.remount = () => {
  panel?.destroy();
  panel = ${JSON.stringify(view)} === 'player' ? mountSurfacePlayer(root, { runtime, display, subscribe,
    compiled: compileSurface(surface), allowedWidgets: new Set(['trim', 'scene', 'meter', 'clip', 'gain', 'limiter', 'device']),
  }) : mountSurfaceLibrary(root, { runtime, display, subscribe, readProfile: () => surface.profile });
};
window.remount();
</script>`;
  await page.route("http://surfaces.test/**", async route => {
    const name = new URL(route.request().url()).pathname.slice(1);
    if (!name) return route.fulfill({ contentType: "text/html", body: markup });
    const body = await fs.readFile(path.join(__dirname, "../web", name)).catch(() => undefined);
    if (!body) return route.fulfill({ status: 404 });
    await route.fulfill({ body, contentType: name.endsWith(".css") ? "text/css" : "text/javascript" });
  });
  await page.goto(`http://surfaces.test/?lang=${lang}`);
  return page;
}

test("A permitted widget writes its own relative outputs only after explicit live enable and release", async t => {
  const page = await openPanel(t);
  const trim = page.getByRole("slider", { name: "Master trim" });
  await trim.waitFor();
  assert.equal(await page.getByRole("button", { name: "Reduce" }).count(), 0);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  const columnCount = () => page.locator(".surface-grid")
    .evaluate(grid => getComputedStyle(grid).gridTemplateColumns.split(" ").length);
  assert.equal(await columnCount(), 1);
  await page.setViewportSize({ width: 900, height: 800 });
  assert.equal(await columnCount(), 3);
  await page.locator("[data-surface-widget=meter]").getByText("-19 dB").waitFor();
  await page.locator("[data-surface-widget=gain]").getByText("-12 dB").waitFor();
  await page.locator("[data-surface-widget=limiter]").getByText("-16.5 dB").waitFor();
  await page.locator("[data-surface-widget=device]").getByText("Online").waitFor();
  await page.evaluate(() => changeReading(-7));
  await page.locator("[data-surface-widget=meter]").getByText("-7 dB").waitFor();
  const scene = page.getByRole("button", { name: "Soundcheck" });
  await scene.click();
  assert.deepEqual(await page.evaluate(() => writes), []);
  await page.getByRole("button", { name: "Read DSP values" }).click();
  await page.locator("[data-surface-enable]").click();
  assert.equal(await trim.inputValue(), "1");
  await trim.evaluate(node => {
    node.value = 2;
    node.dispatchEvent(new Event("input", { bubbles: true }));
  });
  assert.deepEqual(await page.evaluate(() => writes), []);
  await trim.dispatchEvent("change");
  await page.getByText("Surface changes verified").waitFor();
  assert.deepEqual(await page.evaluate(() => writes), [{ widgetId: "trim", values: [-10] }]);
  await page.evaluate(() => { window.suspend = true; });
  await scene.click();
  await page.getByText("Second change failed", { exact: false }).waitFor();
  assert.deepEqual(await page.evaluate(() => writes), [
    { widgetId: "trim", values: [-10] }, { widgetId: "scene", values: [-18, -15] },
  ]);
  assert.equal(await page.locator('[data-state="confirmed"]').count(), 1);
  assert.equal(await page.locator('[data-state="not-sent"]').count(), 1);
  await scene.click();
  await page.evaluate(() => remount());
  assert.equal((await page.evaluate(() => writes)).length, 2);
});

test("A device change clears live enable and an unavailable sample clears the reading", async t => {
  const page = await openPanel(t, "player", "de");
  await page.locator("[data-surface-capture]").click();
  await page.locator("[data-surface-enable]").click();
  await page.getByText("Live-Steuerung aktiv").waitFor();
  await page.evaluate(() => { switchDSP(); loseReading(); });
  assert.equal(await page.locator("[data-surface-disable]").isVisible(), false);
  assert.equal(await page.getByRole("meter", { name: "Level" }).isVisible(), false);
  await page.locator("[data-surface-widget=device]").getByText("Nicht verfügbar").waitFor();
  await page.getByRole("button", { name: "Soundcheck" }).click();
  assert.deepEqual(await page.evaluate(() => writes), []);
});

test("A preflight rejection keeps live enabled and restores the last confirmed position", async t => {
  const page = await openPanel(t);
  const trim = page.getByRole("slider", { name: "Master trim" });
  await page.locator("[data-surface-capture]").click();
  await page.locator("[data-surface-enable]").click();
  await page.evaluate(() => { window.rejectWidget = true; });
  await trim.fill("2");
  await page.getByText("Surface changes verified").waitFor();
  await trim.fill("3");
  await page.getByText("This control cannot set Out1 to that value.").waitFor();
  assert.equal(await trim.inputValue(), "2");
  assert.equal(await page.locator("[data-surface-disable]").isVisible(), true);
  assert.equal(await page.getByText("Surface changes verified").count(), 0);
  assert.deepEqual(await page.evaluate(() => writes), [{ widgetId: "trim", values: [-10] }]);
  await trim.fill("1");
  await page.getByText("Surface changes verified").waitFor();
  assert.deepEqual(await page.evaluate(() => writes), [
    { widgetId: "trim", values: [-10] }, { widgetId: "trim", values: [-12] },
  ]);
});

test("The editor saves multiple surfaces and exchanges their configuration as JSON", async t => {
  const page = await openPanel(t, "library");
  const select = page.locator("[data-surface-library-select]");
  await page.getByRole("button", { name: "New surface" }).click();
  await page.getByText("Edit surface", { exact: true }).click();
  await page.getByLabel("Surface name").fill("Local test");
  await page.getByRole("button", { name: "Save layout" }).click();
  await page.getByRole("button", { name: "Use Fader profile" }).click();
  await page.getByLabel("Element label").fill("Custom master");
  await page.getByRole("button", { name: "Add element" }).click();
  await page.getByRole("slider", { name: "Custom master" }).waitFor();
  await page.getByLabel("Scene name").fill("Quiet");
  await page.getByLabel("master position").fill("-2.05");
  await page.getByRole("button", { name: "Add scene" }).click();
  await page.getByLabel("Element type").selectOption("button");
  await page.getByLabel("Button action").selectOption("scene");
  await page.getByLabel("Element label").fill("Recall quiet");
  await page.getByRole("button", { name: "Add element" }).click();
  await page.getByRole("button", { name: "Move Recall quiet earlier" }).click();
  const widgets = page.locator("[data-surface-widget]");
  assert.equal(await widgets.first().innerText(), "Recall quiet");
  await page.getByRole("button", { name: "Recall quiet", exact: true }).click();
  assert.equal(await page.getByRole("slider", { name: "Custom master" }).inputValue(), "-2.05");
  await page.locator('input[type="file"]').setInputFiles({
    name: "house.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(surface)),
  });
  await select.selectOption("house");
  await page.getByRole("slider", { name: "Master trim" }).waitFor();
  await page.getByText("Surface JSON", { exact: true }).click();
  const json = page.getByRole("textbox", { name: "Surface JSON" });
  const reference = await json.inputValue();
  await json.fill("{");
  assert.equal(await json.getAttribute("data-surface-draft"), "");
  await page.getByRole("button", { name: "Load JSON", exact: true }).click();
  assert.equal(await json.getAttribute("aria-invalid"), "true");
  await page.getByRole("slider", { name: "Master trim" }).waitFor();
  const [download] = await Promise.all([
    page.waitForEvent("download"), page.getByRole("button", { name: "Download JSON" }).click(),
  ]);
  assert.equal(JSON.parse(await fs.readFile(await download.path(), "utf8")).id, "house");
  await json.fill(reference);
  assert.equal(await json.getAttribute("data-surface-draft"), null);
  await json.fill(reference.trimEnd());
  assert.equal(await json.getAttribute("data-surface-draft"), "");
  await page.getByRole("button", { name: "Load JSON", exact: true }).click();
  assert.equal(await json.getAttribute("data-surface-draft"), null);
  await page.evaluate(() => remount());
  await select.selectOption({ label: "Local test" });
  await page.getByRole("slider", { name: "Custom master" }).waitFor();
  assert.deepEqual(await page.evaluate(() => writes), []);
});

test("Local deletion persists only the confirmed selection and preserves it when storage fails", async t => {
  const page = await openPanel(t, "library");
  const select = page.locator("[data-surface-library-select]");
  await page.getByRole("button", { name: "New surface" }).click();
  await page.getByRole("button", { name: "Load example" }).click();
  const remove = page.getByRole("button", { name: "Delete surface" });
  page.once("dialog", dialog => dialog.dismiss());
  await remove.click();
  assert.equal(await select.locator("option").count(), 2);
  await page.evaluate(() => {
    window.writeSurfaces = Storage.prototype.setItem;
    Storage.prototype.setItem = () => { throw new Error("Write failed"); };
  });
  page.once("dialog", dialog => dialog.accept());
  await remove.click();
  await page.getByText("Could not delete the surface from this browser.").waitFor();
  assert.equal(await select.locator("option").count(), 2);
  await page.evaluate(() => { Storage.prototype.setItem = window.writeSurfaces; });
  page.once("dialog", dialog => dialog.accept());
  await remove.click();
  await page.evaluate(() => remount());
  assert.deepEqual(await select.locator("option").allTextContents(), ["Untitled surface"]);
  assert.deepEqual(await page.evaluate(() => writes), []);
});
