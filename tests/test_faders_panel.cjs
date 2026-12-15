const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const { chromium } = require("playwright-core");

const pageSource = `<!doctype html><meta charset="utf-8">
<link rel="stylesheet" href="/theme.css"><link rel="stylesheet" href="/style.css"><link rel="stylesheet" href="/settings-faders.css">
<main id="faders"></main>
<script type="module">
import { mountFaders } from "/settings-faders.js";
const root = document.querySelector("#faders");
let captured, dispose, deviceId = "test-dsp";
window.writes = [];
const runtime = {
  describe: () => ({ deviceId, label: "Test DSP", channels: [
    { id: "Out1", label: "Out1 · Left", parameters: ["gain", "limiter-threshold"] },
  ] }),
  async capture(bindings) {
    captured = bindings.map((binding) => ({
      ...binding, deviceId, baseline: -12, current: -12,
    }));
    return captured;
  },
  preview(outputs) {
    return outputs.map((output, index) => ({
      ...captured[index], offset: output.offset, requested: captured[index].baseline + output.offset,
    }));
  },
  async apply(outputs) {
    const entries = this.preview(outputs).map((entry) => ({ ...entry, state: "confirmed" }));
    window.writes.push(entries.map(({ requested }) => requested));
    return { entries, suspended: false };
  },
  disarm() { captured = undefined; },
};
window.remount = () => { dispose?.(); dispose = mountFaders(root, runtime); };
window.switchDevice = () => { deviceId = "another-dsp"; dispose.sync(); };
window.remount();
</script>`;

const profile = {
  version: 1,
  name: "Test offset",
  nodes: [
    { id: "fader", type: "fader", label: "Master", min: -4, max: 4, step: 0.1, initial: 1 },
    { id: "boost", type: "scale", input: "fader", factor: 2 },
  ],
  bindings: [
    { source: "boost", deviceId: "@selected", channel: "Out1", parameter: "gain" },
    { source: "fader", deviceId: "@selected", channel: "Out1", parameter: "limiter-threshold" },
  ],
};

async function fadersPage(t) {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 800 } });
  page.setDefaultTimeout(5000);
  await page.route("http://console.test/**", async route => {
    const name = new URL(route.request().url()).pathname.slice(1);
    if (!name) return route.fulfill({ body: pageSource, contentType: "text/html" });
    const body = await fs.readFile(path.join(__dirname, "../web", name)).catch(() => undefined);
    if (!body) return route.fulfill({ status: 404 });
    await route.fulfill({ body, contentType: name.endsWith(".css") ? "text/css" : "text/javascript" });
  });
  await page.goto("http://console.test/?lang=en");
  return page;
}

test("Faders preview relative offsets and release one live batch after explicit activation", async t => {
  const page = await fadersPage(t);
  await page.getByText("Profile JSON", { exact: true }).click();
  await page.locator('input[type="file"]').setInputFiles({
    name: "test-profile.json",
    mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify(profile)),
  });
  await page.getByRole("button", { name: "Load JSON", exact: true }).click();
  const slider = page.getByRole("slider", { name: "Master" });
  const ledger = page.getByRole("table", { name: "Target preview" });
  assert.equal(await ledger.getByText("0 dB", { exact: true }).count(), 2);
  await slider.fill("2");
  await ledger.getByText("+2 dB", { exact: true }).waitFor();
  assert.deepEqual(await page.evaluate(() => writes), []);

  await page.getByRole("button", { name: "Read DSP values" }).click();
  await page.getByRole("button", { name: "Enable live" }).click();
  assert.equal(await slider.inputValue(), "1");
  assert.deepEqual(await page.evaluate(() => writes), []);
  await slider.evaluate((input) => {
    input.value = 2;
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await ledger.getByText("-10 dB", { exact: true }).waitFor();
  assert.deepEqual(await page.evaluate(() => writes), []);
  await slider.dispatchEvent("change");
  await ledger.getByText("Confirmed", { exact: true }).first().waitFor();
  assert.deepEqual(await page.evaluate(() => writes), [[-10, -11]]);

  await page.evaluate(() => switchDevice());
  await slider.fill("3");
  assert.deepEqual(await page.evaluate(() => writes), [[-10, -11]]);
  await page.evaluate(() => remount());
  assert.equal(await slider.inputValue(), "1");
  assert.equal(await page.getByRole("button", { name: "Enable live" }).isVisible(), false);
  const fits = await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth);
  assert.equal(fits, true);
});

test("The visual editor builds a binding and keeps the valid profile if JSON is invalid", async t => {
  const page = await fadersPage(t);
  await page.getByText("Edit profile", { exact: true }).click();
  const nodeType = page.getByLabel("Node type");
  const nodeLabel = page.getByLabel("Node label");
  const addNode = page.getByRole("button", { name: "Add node" });
  await nodeLabel.fill("Monitor trim");
  await addNode.click();
  await nodeType.selectOption("switch");
  await nodeLabel.fill("Trim enabled");
  await addNode.click();
  await nodeType.selectOption("constant");
  await nodeLabel.fill("Zero");
  await addNode.click();
  await nodeType.selectOption("if");
  await nodeLabel.fill("Conditional trim");
  await page.getByLabel("Condition", { exact: true }).selectOption({ label: "Trim enabled · Switch" });
  await page.getByLabel("Then", { exact: true }).selectOption({ label: "Monitor trim · Fader" });
  await page.getByLabel("Else", { exact: true }).selectOption({ label: "Zero · Constant" });
  await addNode.click();
  await page.getByLabel("Binding source").selectOption({ label: "Conditional trim · If / then / else" });
  await page.getByLabel("Target channel").selectOption("Out1");
  await page.getByRole("button", { name: "Add binding" }).click();
  const ledger = page.getByRole("table", { name: "Target preview" });
  await ledger.getByText("Out1 · Left").waitFor();
  await page.getByRole("slider", { name: "Monitor trim" }).fill("-3");
  await ledger.getByText("0 dB", { exact: true }).waitFor();
  await page.getByRole("switch", { name: "Trim enabled" }).check();
  await ledger.getByText("-3 dB", { exact: true }).waitFor();

  await page.getByText("Profile JSON", { exact: true }).click();
  const json = page.getByRole("textbox", { name: "Profile JSON" });
  const valid = JSON.parse(await json.inputValue());
  assert.equal(valid.nodes.find(node => node.label === "Monitor trim").type, "fader");
  assert.deepEqual(valid.bindings.map(binding => binding.parameter), ["gain"]);
  const [download] = await Promise.all([
    page.waitForEvent("download"),
    page.getByRole("button", { name: "Download JSON" }).click(),
  ]);
  assert.deepEqual(JSON.parse(await fs.readFile(await download.path(), "utf8")), valid);
  await json.fill("{");
  await page.getByRole("button", { name: "Load JSON", exact: true }).click();
  assert.equal(await json.getAttribute("aria-invalid"), "true");
  assert.equal(await page.locator("[data-fader-draft]").count(), 1);
  await ledger.getByText("Out1 · Left").waitFor();
  await page.evaluate(() => remount());
  await page.getByText("Profile JSON", { exact: true }).click();
  assert.deepEqual(JSON.parse(await json.inputValue()), valid);
  assert.deepEqual(await page.evaluate(() => writes), []);
});

test("enabling an absolute profile keeps the DSP value captured in preview", async t => {
  const page = await fadersPage(t);
  const absolute = { ...profile, nodes: [{ ...profile.nodes[0], min: -60 }],
    bindings: [{ ...profile.bindings[0], source: "fader", mode: "absolute" }] };
  await page.getByText("Profile JSON", { exact: true }).click();
  await page.getByLabel("Profile JSON", { exact: true }).fill(JSON.stringify(absolute));
  await page.getByRole("button", { name: "Load JSON", exact: true }).click();
  await page.getByRole("button", { name: "Read DSP values" }).click();
  await page.getByRole("button", { name: "Enable live" }).click();
  assert.equal(await page.getByRole("slider", { name: "Master" }).inputValue(), "-12");
  assert.deepEqual(await page.evaluate(() => writes), []);
});

test("releasing an unassigned fader never sends an absolute binding from another control", async t => {
  const page = await fadersPage(t);
  const independent = { ...profile, nodes: [...profile.nodes,
    { id: "spare", type: "fader", min: 0, max: 4, step: 1, initial: 0 }],
  bindings: [{ ...profile.bindings[0], mode: "absolute" }] };
  await page.getByText("Profile JSON", { exact: true }).click();
  await page.getByLabel("Profile JSON", { exact: true }).fill(JSON.stringify(independent));
  await page.getByRole("button", { name: "Load JSON", exact: true }).click();
  await page.getByRole("button", { name: "Read DSP values" }).click();
  await page.getByRole("button", { name: "Enable live" }).click();
  await page.getByRole("slider", { name: "spare" }).fill("2");
  assert.deepEqual(await page.evaluate(() => writes), []);
});
