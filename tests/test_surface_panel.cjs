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

async function openPanel(t, view = "player", lang = "en", extended = false, profile = surface) {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 360, height: 800 } });
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  t.after(() => assert.deepEqual(errors, []));
  const markup = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<link rel="stylesheet" href="/theme.css"><link rel="stylesheet" href="/style.css"><link rel="stylesheet" href="/control-icons.css"><link rel="stylesheet" href="/settings-faders.css"><link rel="stylesheet" href="/surface-panel.css">
<main id="root"></main>
<script type="module">
import { compileSurface } from "/surface-layout.js";
import { mountSurfaceLibrary } from "/surface-library.js";
import { mountSurfacePlayer } from "/surface-panel.js";
const surface = ${JSON.stringify(profile)};
const root = document.querySelector("#root");
let panel, captured, identity = 'fixture-1', level = -19, available = true;
const listeners = new Set();
const notify = () => listeners.forEach(callback => callback());
const subscribe = callback => { listeners.add(callback); return () => listeners.delete(callback); };
window.writes = [];
window.captures = 0;
window.changeReading = value => { level = value; notify(); };
window.loseReading = () => { available = false; notify(); };
window.switchDSP = () => { identity = 'fixture-2'; notify(); };
const runtime = {
  describe: () => ({ deviceId: 'desk', identity, label: 'Desk DSP', channels: [
    { id: 'Out1', label: 'Out 1', parameters: ['gain', 'limiter-threshold'] },
    { id: 'Out2', label: 'Out 2', parameters: ['gain', 'limiter-threshold'] },
  ].map(channel => ${extended} ? { ...channel, bandCount: 6,
    parameters: [...channel.parameters, 'mute', 'delay', 'compressor-threshold', 'peq-frequency'] } : channel) }),
  async capture(bindings) {
    window.captures++;
    if (window.failRead) throw new Error('DSP unavailable');
    captured = new Map(bindings.map(binding => [binding.channel + '/' + binding.parameter,
      { ...binding, deviceId: 'desk', baseline: -12,
        current: window.levels?.[binding.channel] ?? (binding.parameter === 'mute' ? 0 :
          binding.parameter === 'peq-frequency' ? 1000 : -12) }]));
    return [...captured.values()];
  },
  preview(outputs) {
    return outputs.map(({ channel, parameter, offset }) => {
      const target = captured.get(channel + '/' + parameter);
      if (!target) throw new Error('Uncaptured target');
      return { ...target, offset, requested: target.mode === "absolute" ? offset : target.baseline + offset };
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
    const contentType = name.endsWith(".css") ? "text/css" : name.endsWith(".svg") ? "image/svg+xml" : "text/javascript";
    await route.fulfill({ body, contentType });
  });
  await page.goto(`http://surfaces.test/?lang=${lang}`);
  return page;
}

test("Opening a saved surface fills the window and keeps editor and DSP setup behind their own controls", async t => {
  const page = await openPanel(t, "library");
  await page.locator('input[type="file"]').setInputFiles({
    name: "house.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(surface)),
  });
  const card = page.getByRole("listitem").filter({ has: page.getByRole("heading", { name: "House" }) });
  await card.getByRole("button", { name: "Open control window" }).click();
  const workspace = page.getByRole("dialog", { name: "House" });
  await workspace.getByRole("slider", { name: "Master trim" }).waitFor();
  assert.equal(await workspace.getByLabel("Surface JSON").count(), 0);
  assert.equal(await workspace.getByRole("button", { name: "Read DSP values" }).isVisible(), false);
  assert.deepEqual(await workspace.boundingBox(), { x: 0, y: 0, width: 360, height: 800 });
  const columns = () => workspace.locator(".surface-grid")
    .evaluate(grid => getComputedStyle(grid).gridTemplateColumns.split(" ").length);
  assert.equal(await columns(), 1);
  await page.setViewportSize({ width: 1000, height: 800 });
  assert.equal(await columns(), 3);
  await waitForSurface(page);
  assert.deepEqual(await page.evaluate(() => [captures, writes]), [1, []]);
  assert.equal(await workspace.getByRole("button", { name: /Enable live|Disable live/ }).count(), 0);
  await workspace.getByRole("button", { name: "Soundcheck" }).click();
  assert.equal(await page.evaluate(() => writes.length), 1);
  await page.keyboard.press("Escape");
  await workspace.waitFor({ state: "hidden" });
  await card.getByRole("button", { name: "Open control window" }).click();
  await waitForSurface(page);
  assert.deepEqual(await page.evaluate(() => [captures, writes.length]), [2, 1]);
});

async function waitForSurface(page) {
  await page.locator('[data-surface-phase="live"]').waitFor();
}

function absoluteSurface(channels) {
  const config = structuredClone(surface);
  config.profile.nodes[0] = { id: "master", type: "fader", min: -60, max: 12, step: 0.1, initial: 0 };
  config.profile.bindings = channels.map(channel =>
    ({ source: "master", deviceId: "@selected", channel, parameter: "gain", mode: "absolute" }));
  config.widgets = config.widgets.slice(0, 1);
  config.scenes = [];
  return config;
}

test("the first decrement follows the absolute gain and re-reads after an external edit", async t => {
  const page = await openPanel(t, "player", "en", false, absoluteSurface(["Out1"]));
  await waitForSurface(page);
  const field = page.getByRole("spinbutton");
  assert.equal(await field.inputValue(), "-12");
  await page.getByRole("button", { name: /Decrease/ }).click();
  assert.deepEqual(await page.evaluate(() => writes[0].values), [-12.1]);
  await page.evaluate(() => { window.levels = { Out1: -28 }; remount(); });
  await waitForSurface(page);
  assert.equal(await field.inputValue(), "-28");
});

test("different absolute gains require an explicit shared target before nudging", async t => {
  const page = await openPanel(t, "player", "en", false, absoluteSurface(["Out1", "Out2"]));
  await page.evaluate(() => { window.levels = { Out1: -12, Out2: -18 }; remount(); });
  await waitForSurface(page);
  const field = page.getByRole("spinbutton");
  assert.equal(await field.inputValue(), "");
  const down = page.getByRole("button", { name: /Decrease/ });
  assert.ok(await down.isDisabled());
  assert.deepEqual(await page.evaluate(() => writes), []);
  await field.fill("-20");
  await field.press("Enter");
  await down.click();
  assert.deepEqual(await page.evaluate(() => writes.map(w => w.values)), [[-20, -20], [-20.1, -20.1]]);
});

const cardNamed = (page, name) => page.getByRole("listitem").filter({
  has: page.getByRole("heading", { name, exact: true }),
});

test("An empty surface can gain a fader and two DSP targets through the editor before it is saved", async t => {
  const page = await openPanel(t, "library");
  await page.getByRole("button", { name: "New surface" }).click();
  const editor = page.getByRole("dialog", { name: "UI editor" });
  await editor.getByRole("button", { name: "Add fader", exact: true }).click();
  await editor.getByRole("slider", { name: "Fader", exact: true }).waitFor();
  await editor.getByLabel("Element label").fill("Master");
  const target = editor.locator(".surface-targets");
  await target.getByLabel("Target channel").selectOption("Out1");
  await target.getByLabel("Target parameter").selectOption("gain");
  await target.getByRole("button", { name: "Add DSP target" }).click();
  await target.getByLabel("Target channel").selectOption("Out1");
  await target.getByLabel("Target function").selectOption("Limiter");
  await target.getByLabel("Target parameter").selectOption("limiter-threshold");
  await target.getByRole("button", { name: "Add DSP target" }).click();
  await editor.getByRole("slider", { name: "Master" }).fill("-3");
  assert.equal(await editor.locator(".surface-editor-shell").evaluate(node => node.scrollWidth <= node.clientWidth), true);
  assert.equal(await page.evaluate(() => localStorage.getItem("dsp408.ui.surfaceLibrary.v1")), null);
  assert.deepEqual(await page.evaluate(() => [captures, writes]), [0, []]);
  await editor.getByRole("button", { name: "Save surface", exact: true }).click();
  await editor.getByRole("button", { name: "Close UI editor" }).click();
  await cardNamed(page, "Untitled surface").getByRole("button", { name: "Open control window" }).click();
  await waitForSurface(page);
  await page.getByRole("slider", { name: "Master" }).fill("-3");
  await page.waitForFunction(() => writes.length === 1);
  assert.deepEqual((await page.evaluate(() => writes))[0].values, [-15, -15]);
});

test("A chosen tile icon appears in preview and follows the saved control into the operating window", async t => {
  const page = await openPanel(t, "library");
  await page.getByRole("button", { name: "New surface" }).click();
  const editor = page.getByRole("dialog", { name: "UI editor" });
  await editor.getByRole("button", { name: "Add fader", exact: true }).click();
  const tile = editor.locator("[data-surface-widget]");
  const icon = editor.getByLabel("Tile icon");
  await icon.selectOption("indicator");
  await tile.locator('[data-icon="indicator"]').waitFor();
  await icon.selectOption("none");
  await tile.locator('[data-icon="indicator"]').waitFor({ state: "detached" });
  await icon.selectOption("limiter");
  await editor.getByRole("button", { name: "Save surface", exact: true }).click();
  await editor.getByRole("button", { name: "Close UI editor" }).click();
  await page.evaluate(() => remount());
  await cardNamed(page, "Untitled surface").getByRole("button", { name: "Open control window" }).click();
  const workspace = page.getByRole("dialog", { name: "Untitled surface" });
  await workspace.locator('[data-surface-widget] [data-icon="limiter"]').waitFor();
  await workspace.getByRole("slider", { name: "Fader", exact: true }).waitFor();
  assert.deepEqual(await page.evaluate(() => [captures, writes]), [0, []]);
});

test("Saving surfaces requires valid visible field values", async t => {
  const page = await openPanel(t, "library");
  await page.getByRole("button", { name: "New surface" }).click();
  const editor = page.getByRole("dialog", { name: "UI editor" });
  const save = editor.getByRole("button", { name: "Save surface", exact: true });
  await editor.getByRole("button", { name: "Add fader", exact: true }).click();
  const label = editor.getByLabel("Element label");
  await label.fill("  ");
  await save.click();
  assert.equal(await page.evaluate(() => localStorage.getItem("dsp408.ui.surfaceLibrary.v1")), null);
  assert.equal(await label.evaluate(node => node.validity.valid), false);
  await label.fill("Master");
  const columns = editor.getByLabel("Columns", { exact: true });
  await columns.fill("7");
  await save.click();
  assert.equal(await page.evaluate(() => localStorage.getItem("dsp408.ui.surfaceLibrary.v1")), null);
  await columns.fill("2");
  await save.click();
  const saved = await page.evaluate(() => JSON.parse(localStorage.getItem("dsp408.ui.surfaceLibrary.v1")).surfaces[0]);
  assert.equal(saved.widgets[0].label, "Master");
  assert.equal(saved.columns, 2);
});

test("Changing a label leaves the other preview tiles selectable on the first click", async t => {
  const page = await openPanel(t, "library");
  await page.getByRole("button", { name: "New surface" }).click();
  const editor = page.getByRole("dialog", { name: "UI editor" });
  await editor.getByRole("button", { name: "Add meter", exact: true }).click();
  await editor.getByRole("button", { name: "Add fader", exact: true }).click();
  await editor.getByLabel("Element label").fill("Master");
  await editor.getByRole("button", { name: "Edit Meter", exact: true }).click();
  assert.equal(await editor.getByLabel("Element label").inputValue(), "Meter");
  await editor.getByRole("slider", { name: "Master" }).waitFor();
});

test("A converted tile does not inherit another fader's targets, and removing its owner frees the target", async t => {
  const page = await openPanel(t, "library");
  await page.getByRole("button", { name: "New surface" }).click();
  const editor = page.getByRole("dialog", { name: "UI editor" });
  await editor.getByRole("button", { name: "Add fader", exact: true }).click();
  const target = editor.locator(".surface-targets");
  await target.getByRole("button", { name: "Add DSP target" }).click();
  await editor.getByRole("button", { name: "Add meter", exact: true }).click();
  await editor.getByLabel("Element type").selectOption("fader");
  await target.getByText("No DSP targets yet.").waitFor();
  await editor.getByRole("button", { name: "Edit Fader", exact: true }).click();
  await editor.getByRole("button", { name: "Remove Fader", exact: true }).click();
  await editor.getByRole("button", { name: "Edit Meter", exact: true }).click();
  await target.getByRole("button", { name: "Add DSP target" }).click();
  await target.getByText("Out1 · Gain", { exact: true }).waitFor();
  assert.equal(await target.getByRole("button", { name: "Add offsets" }).isVisible(), false);
});

test("Escape protects a label that is still being typed", async t => {
  const page = await openPanel(t, "library");
  await page.getByRole("button", { name: "New surface" }).click();
  const editor = page.getByRole("dialog", { name: "UI editor" });
  await editor.getByRole("button", { name: "Add fader", exact: true }).click();
  const save = editor.getByRole("button", { name: "Save surface", exact: true });
  await save.click();
  const label = editor.getByLabel("Element label");
  await label.fill("Master");
  const dismissed = page.waitForEvent("dialog").then(dialog => dialog.dismiss());
  await page.keyboard.press("Escape");
  await dismissed;
  assert.equal(await label.inputValue(), "Master");
  await save.click();
  await editor.getByRole("button", { name: "Close UI editor" }).click();
  await editor.waitFor({ state: "hidden" });
});

test("An advanced disclosure queued during close releases its draft", async t => {
  const page = await openPanel(t, "library");
  await page.getByRole("button", { name: "New surface" }).click();
  const editor = page.getByRole("dialog", { name: "UI editor" });
  await editor.evaluate(dialog => {
    const advanced = Array.from(dialog.querySelectorAll("summary")).find(summary => summary.textContent === "Advanced");
    advanced.parentElement.open = true;
    dialog.querySelector('button[aria-label="Close UI editor"]').click();
  });
  await editor.waitFor({ state: "hidden" });
  await page.getByRole("button", { name: "New surface" }).click();
  await editor.getByRole("button", { name: "Add fader", exact: true }).waitFor();
});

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
  assert.deepEqual(await page.evaluate(() => writes), []);
  await waitForSurface(page);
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
  assert.ok(await page.locator('[data-state="not-sent"]').isVisible());
  assert.ok(await page.locator('[data-state="confirmed"]').isVisible());
  assert.equal(await scene.isDisabled(), true);
  await page.evaluate(() => remount());
  assert.equal((await page.evaluate(() => writes)).length, 2);
});

test("A device change reads fresh baselines without writing and clears unavailable readings", async t => {
  const page = await openPanel(t, "player", "de");
  await waitForSurface(page);
  await page.evaluate(() => { switchDSP(); loseReading(); });
  await waitForSurface(page);
  assert.equal(await page.evaluate(() => captures), 2);
  assert.equal(await page.getByRole("meter", { name: "Level" }).isVisible(), false);
  await page.locator("[data-surface-widget=device]").getByText("Nicht verfügbar").waitFor();
  assert.equal(await page.getByRole("button", { name: "Soundcheck" }).isDisabled(), false);
  assert.deepEqual(await page.evaluate(() => writes), []);
});

test("A preflight rejection keeps live enabled and restores the last confirmed position", async t => {
  const page = await openPanel(t);
  const trim = page.getByRole("slider", { name: "Master trim" });
  await waitForSurface(page);
  await page.evaluate(() => { window.rejectWidget = true; });
  await trim.fill("2");
  await page.getByText("Surface changes verified").waitFor();
  await trim.fill("3");
  await page.getByText("This control cannot set Out1 to that value.").waitFor();
  assert.equal(await trim.inputValue(), "2");
  assert.equal(await trim.isEnabled(), true);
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
  const editor = page.getByRole("dialog", { name: "UI editor" });
  await page.getByRole("button", { name: "New surface" }).click();
  await editor.getByLabel("Surface name").fill("Local test");
  await editor.getByText("Advanced", { exact: true }).click();
  await editor.getByRole("button", { name: "Use Fader profile" }).click();
  await editor.getByRole("button", { name: "Add fader", exact: true }).click();
  await editor.getByLabel("Element label").fill("Custom master");
  await editor.locator('summary').filter({ hasText: /^Virtual control$/ }).click();
  await editor.getByLabel("Virtual control").selectOption("master");
  const master = editor.getByRole("slider", { name: "Custom master" });
  await master.waitFor();
  const originalId = await master.locator("..").getAttribute("data-surface-widget");
  await editor.locator("[data-surface-preview]").getByRole("button", { name: "Edit Custom master" }).click();
  await editor.getByLabel("Column span").fill("2");
  await editor.getByLabel("Column span").press("Tab");
  assert.equal(await master.locator("..").getAttribute("data-surface-widget"), originalId);
  assert.match(await master.locator("..").getAttribute("style"), /--surface-span:\s*2/);
  await editor.getByText("Scenes", { exact: true }).click();
  await editor.getByLabel("Scene name").fill("Quiet");
  await editor.getByLabel("master position", { exact: true }).fill("-2.05");
  await editor.getByRole("button", { name: "Add scene" }).click();
  await editor.getByRole("button", { name: "Add button", exact: true }).click();
  await editor.getByLabel("Button action").selectOption("scene");
  await editor.getByLabel("Element label").fill("Recall quiet");
  await editor.getByLabel("Element label").press("Tab");
  await editor.getByRole("button", { name: "Move Recall quiet earlier" }).click();
  const widgets = editor.locator("[data-surface-widget]");
  await widgets.first().getByRole("button", { name: "Recall quiet", exact: true }).click();
  assert.equal(await master.inputValue(), "-2.05");
  assert.equal(await editor.getByRole("button", { name: "Read DSP values" }).count(), 0);
  assert.deepEqual(await page.evaluate(() => [captures, writes]), [0, []]);
  await editor.getByRole("button", { name: "Save surface" }).click();
  await editor.getByRole("button", { name: "Close UI editor" }).click();
  await page.locator('input[type="file"]').setInputFiles({
    name: "house.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(surface)),
  });
  await cardNamed(page, "House").getByRole("button", { name: "Edit" }).click();
  await editor.getByRole("slider", { name: "Master trim" }).waitFor();
  await editor.getByText("Surface JSON", { exact: true }).click();
  const json = editor.getByRole("textbox", { name: "Surface JSON" });
  const reference = await json.inputValue();
  await json.fill("{");
  assert.equal(await json.getAttribute("data-surface-draft"), "");
  await editor.getByRole("button", { name: "Load JSON", exact: true }).click();
  assert.equal(await json.getAttribute("aria-invalid"), "true");
  await editor.getByRole("slider", { name: "Master trim" }).waitFor();
  const [download] = await Promise.all([
    page.waitForEvent("download"), editor.getByRole("button", { name: "Download JSON" }).click(),
  ]);
  assert.equal(JSON.parse(await fs.readFile(await download.path(), "utf8")).id, "house");
  await json.fill(reference);
  assert.equal(await json.getAttribute("data-surface-draft"), null);
  await json.fill(reference.trimEnd());
  assert.equal(await json.getAttribute("data-surface-draft"), "");
  await editor.getByRole("button", { name: "Load JSON", exact: true }).click();
  assert.equal(await json.getAttribute("data-surface-draft"), null);
  await page.evaluate(() => remount());
  await cardNamed(page, "Local test").getByRole("button", { name: "Open control window" }).click();
  await page.getByRole("dialog", { name: "Local test" }).getByRole("slider", { name: "Custom master" }).waitFor();
  assert.deepEqual(await page.evaluate(() => [captures, writes]), [1, []]);
});

test("Local deletion persists only the confirmed selection and preserves it when storage fails", async t => {
  const page = await openPanel(t, "library");
  const editor = page.getByRole("dialog", { name: "UI editor" });
  await page.getByRole("button", { name: "New surface" }).click();
  await editor.getByRole("button", { name: "Save surface" }).click();
  await editor.getByRole("button", { name: "Close UI editor" }).click();
  await page.getByRole("button", { name: "Load example" }).click();
  const card = cardNamed(page, "Soundcheck surface");
  await card.getByRole("button", { name: "Manage Soundcheck surface" }).click();
  const remove = card.getByRole("button", { name: "Delete surface" });
  page.once("dialog", async dialog => {
    await dialog.dismiss();
    assert.match(dialog.message(), /Soundcheck surface/);
  });
  await remove.click();
  await card.waitFor();
  await page.evaluate(() => {
    window.writeSurfaces = Storage.prototype.setItem;
    Storage.prototype.setItem = () => { throw new Error("Write failed"); };
  });
  page.once("dialog", dialog => dialog.accept());
  await remove.click();
  await page.getByText("Could not delete the surface from this browser.").waitFor();
  await page.evaluate(() => { Storage.prototype.setItem = window.writeSurfaces; });
  page.once("dialog", dialog => dialog.accept());
  await remove.click();
  await page.evaluate(() => remount());
  assert.deepEqual(await page.locator("[data-surface-id] h3").allTextContents(), ["Untitled surface"]);
  assert.deepEqual(await page.evaluate(() => writes), []);
});

test("The card menu exports the saved layout and duplicates it under a different ID", async t => {
  const page = await openPanel(t, "library");
  await page.getByRole("button", { name: "Load example" }).click();
  const original = cardNamed(page, "Soundcheck surface");
  await original.getByRole("button", { name: "Manage Soundcheck surface" }).click();
  const [download] = await Promise.all([
    page.waitForEvent("download"), original.getByRole("button", { name: "Export JSON" }).click(),
  ]);
  const exported = JSON.parse(await fs.readFile(await download.path(), "utf8"));
  await original.getByRole("button", { name: "Duplicate surface" }).click();
  const copy = cardNamed(page, "Copy of Soundcheck surface");
  await copy.waitFor();
  assert.notEqual(await copy.getAttribute("data-surface-id"), exported.id);
  assert.equal(await original.getAttribute("data-surface-id"), exported.id);
  await copy.getByRole("button", { name: "Open control window" }).click();
  await page.getByRole("dialog", { name: "Copy of Soundcheck surface" }).getByRole("slider", { name: "Master trim" }).waitFor();
  assert.deepEqual(await page.evaluate(() => [captures, writes]), [1, []]);
});

test("Replacing a surface's JSON discards its pending bindings draft only after validation", async t => {
  const page = await openPanel(t, "library");
  await page.locator('input[type="file"]').setInputFiles({
    name: "house.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(surface)),
  });
  await cardNamed(page, "House").getByRole("button", { name: "Edit" }).click();
  const editor = page.getByRole("dialog", { name: "UI editor" });
  await editor.getByText("Advanced", { exact: true }).click();
  await editor.locator("summary").filter({ hasText: /^Fader profile JSON$/ }).click();
  const bindings = editor.getByRole("textbox", { name: "Fader profile JSON" });
  const draft = JSON.stringify({ ...surface.profile, name: "Unapplied bindings" });
  await bindings.fill(draft);
  await editor.getByText("Surface JSON", { exact: true }).click();
  const document = editor.getByRole("textbox", { name: "Surface JSON" });
  const load = editor.getByRole("button", { name: "Load JSON", exact: true });
  await document.fill("{");
  page.once("dialog", dialog => dialog.accept());
  await load.click();
  assert.equal(await bindings.inputValue(), draft);
  await document.fill(JSON.stringify({ ...surface, profile: { ...surface.profile, name: "Replacement" } }));
  page.once("dialog", dialog => dialog.accept());
  await load.click();
  assert.equal(JSON.parse(await bindings.inputValue()).name, "Replacement");
  await editor.getByRole("button", { name: "Save surface" }).click();
  await editor.getByRole("button", { name: "Close UI editor" }).click();
  await editor.waitFor({ state: "hidden" });
});

test("An older binding JSON draft cannot silently replace newer DSP targets", async t => {
  const page = await openPanel(t, "library");
  await page.getByRole("button", { name: "New surface" }).click();
  const editor = page.getByRole("dialog", { name: "UI editor" });
  await editor.getByRole("button", { name: "Add fader", exact: true }).click();
  await editor.getByText("Advanced", { exact: true }).click();
  await editor.locator("summary").filter({ hasText: /^Fader profile JSON$/ }).click();
  const bindings = editor.getByRole("textbox", { name: "Fader profile JSON" });
  const edited = { ...JSON.parse(await bindings.inputValue()), name: "Old draft" };
  await bindings.fill(JSON.stringify(edited));
  const target = editor.locator(".surface-targets");
  await target.getByRole("button", { name: "Add DSP target" }).click();
  const confirmation = page.waitForEvent("dialog").then(async dialog => {
    await dialog.dismiss();
    return dialog.message();
  });
  await editor.getByRole("button", { name: "Save bindings" }).click();
  assert.match(await confirmation, /bindings changed/);
  await target.getByText("Out1 · Gain", { exact: true }).waitFor();
});

test("Closing the editor after discarding its JSON draft clears the unsaved marker", async t => {
  const page = await openPanel(t, "library");
  await page.getByRole("button", { name: "New surface" }).click();
  const editor = page.getByRole("dialog", { name: "UI editor" });
  await editor.getByText("Surface JSON", { exact: true }).click();
  await editor.getByRole("textbox", { name: "Surface JSON" }).fill("{");
  page.once("dialog", dialog => dialog.accept());
  await editor.getByRole("button", { name: "Close UI editor" }).click();
  await editor.waitFor({ state: "hidden" });
  assert.equal(await page.locator("[data-surface-draft]").count(), 0);
});

test("The combined template trims gain and one limiter together and adjusts all available limiters separately", async t => {
  const page = await openPanel(t, "library");
  await page.getByRole("button", { name: "Gain and limiter template" }).click();
  await cardNamed(page, "Gain and limiter").getByRole("button", { name: "Open control window" }).click();
  await waitForSurface(page);
  await page.getByRole("slider", { name: "Gain and limiter", exact: true }).fill("-3");
  await page.waitForFunction(() => writes.length === 1);
  await page.getByRole("slider", { name: "All limiters" }).fill("-2");
  await page.waitForFunction(() => writes.length === 2);
  assert.deepEqual(await page.evaluate(() => writes), [
    { widgetId: "linked-trim", values: [-15, -15] },
    { widgetId: "limiter-trim", values: [-17, -14] },
  ]);
});

test("one button mutes two outputs and a compressor value tile keeps its selected field", async t => {
  const page = await openPanel(t, "library", "en", true);
  await page.getByRole("button", { name: "New surface" }).click();
  const editor = page.getByRole("dialog", { name: "UI editor" });
  await editor.getByRole("button", { name: "Add button", exact: true }).click();
  const target = editor.locator(".surface-target-form");
  for (const id of ["Out1", "Out2"]) {
    await target.getByLabel("Target channel").selectOption(id);
    await target.getByLabel("Target parameter").selectOption("mute");
    assert.equal(await target.getByLabel("Binding mode").inputValue(), "absolute");
    await target.getByRole("button", { name: "Add DSP target" }).click();
  }
  await editor.getByRole("button", { name: "Add value", exact: true }).click();
  await editor.getByLabel("Function", { exact: true }).selectOption({ label: "Compressor" });
  await editor.getByLabel("Parameter", { exact: true }).selectOption("compressor-threshold");
  await editor.getByRole("button", { name: "Save surface" }).click();
  const saved = await page.evaluate(() => JSON.parse(localStorage.getItem("dsp408.ui.surfaceLibrary.v1")).surfaces[0]);
  assert.deepEqual(saved.profile.bindings.map(({ channel, parameter, mode }) => [channel, parameter, mode]),
    [["Out1", "mute", "absolute"], ["Out2", "mute", "absolute"]]);
  assert.equal(saved.widgets[1].parameter, "compressor-threshold");
  await editor.getByRole("button", { name: "Close UI editor" }).click();
  await cardNamed(page, "Untitled surface").getByRole("button", { name: "Open control window" }).click();
  await waitForSurface(page);
  await page.getByRole("button", { name: "Button", exact: true }).click();
  await page.getByRole("button", { name: "Button", exact: true }).click();
  assert.deepEqual(await page.evaluate(() => writes.map(entry => entry.values)), [[1, 1], [0, 0]]);
});

test("absolute PEQ fader retains its band, bounds and units through playback", async t => {
  const page = await openPanel(t, "library", "en", true);
  await page.getByRole("button", { name: "New surface" }).click();
  const editor = page.getByRole("dialog", { name: "UI editor" });
  await editor.getByRole("button", { name: "Add fader", exact: true }).click();
  const target = editor.locator(".surface-target-form");
  await target.getByLabel("Target function").selectOption({ label: "PEQ" });
  await target.getByLabel("Target parameter").selectOption("peq-frequency");
  await target.getByLabel("PEQ band").selectOption("3");
  await target.getByLabel("Binding mode").selectOption("absolute");
  await target.getByRole("button", { name: "Add DSP target" }).click();
  const slider = editor.getByRole("slider", { name: "Fader" });
  assert.ok(Number(await slider.getAttribute("max")) >= 2000);
  assert.ok(Number(await slider.inputValue()) >= 20);
  assert.match(await slider.getAttribute("aria-valuetext"), /Hz/);
  assert.equal(await slider.getAttribute("aria-description"), "Absolute target");
  await editor.getByRole("button", { name: "Save surface" }).click();
  await editor.getByRole("button", { name: "Close UI editor" }).click();
  await cardNamed(page, "Untitled surface").getByRole("button", { name: "Open control window" }).click();
  await waitForSurface(page);
  await page.getByRole("slider", { name: "Fader" }).fill("2000");
  await page.waitForFunction(() => writes.length === 1);
  assert.deepEqual((await page.evaluate(() => writes))[0].values, [2000]);
  await page.locator("[data-surface-tools-toggle]").click();
  assert.match(await page.getByLabel("DSP write results").innerText(), /Hz/);
});

test("surface precision controls commit once and a failed snapshot can be retried without a write", async t => {
  const page = await openPanel(t);
  await page.evaluate(() => { window.failRead = true; remount(); });
  const tile = page.locator('[data-surface-widget="trim"]');
  const field = tile.getByRole("spinbutton");
  await page.getByText("DSP unavailable").waitFor();
  assert.ok(await field.isDisabled());
  await page.evaluate(() => { window.failRead = false; });
  await page.getByRole("button", { name: "Read DSP values" }).click();
  await waitForSurface(page);
  assert.deepEqual(await page.evaluate(() => writes), []);
  await field.fill("8");
  await field.press("Enter");
  assert.ok(await field.evaluate(node => node.validity.rangeOverflow));
  await field.press("Escape");
  assert.equal(await field.inputValue(), "1");
  await field.fill("-1.5");
  assert.deepEqual(await page.evaluate(() => writes), []);
  await field.press("Enter");
  await tile.getByRole("button", { name: /Increase/ }).click();
  await tile.getByRole("button", { name: /Decrease/ }).click();
  await field.fill("3");
  await tile.getByRole("button", { name: /^0/ }).click();
  assert.equal(await field.inputValue(), "0");
  assert.deepEqual(await page.evaluate(() => writes.map(write => write.values)), [[-17], [-16.8], [-17], [-14]]);
});
