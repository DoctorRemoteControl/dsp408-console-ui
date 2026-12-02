const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const { chromium } = require("playwright-core");

async function routingPage(t) {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(4000);
  await page.route("http://routing.test/**", async route => {
    const file = new URL(route.request().url()).pathname.slice(1) || "index.html";
    if (file === "console-adapter.js") return route.fulfill({ contentType: "text/javascript",
      body: "export const createHost = () => window.matrixHost" });
    const body = await fs.readFile(path.join(__dirname, "../web", file));
    const contentType = file.endsWith(".html") ? "text/html" : file.endsWith(".css") ? "text/css" : "text/javascript";
    await route.fulfill({ contentType, body });
  });
  return page;
}

async function openMatrix(t, { versioned = true } = {}) {
  const page = await routingPage(t);
  await page.addInitScript(versioned => {
    const firmware = "FIR408 V0113P";
    const inputs = ["InA", "InB", "InC", "InD"];
    const outputs = ["Out1", "Out2", "Out3", "Out4", "Out5", "Out6", "Out7", "Out8"];
    const channels = [...inputs, ...outputs].map(id => ({
      id, name: id, gain_db: 0, muted: false, delay_ms: 0, phase: "normal",
      level_db: -19, clip: false, limiter_active: false,
    }));
    const rows = outputs.map(channel => ({ channel, inputs: inputs.map((channel, index) => ({
      channel, enabled: index === 1 || index === 3, gain_db: index === 1 ? -6 : 0,
    })) }));
    rows[1].inputs[1].enabled = null;
    rows[2].inputs[0].gain_db = null;
    rows[3].inputs.forEach(point => { point.gain_db = null; });
    const writes = [];
    let version = 7;
    window.dsp = { rows, writes };
    window.matrixHost = {
      describe: () => ({ connected: true, firmware, label: "Test DSP", inputs, outputs, writes: ["route", "matrix-gain"],
        transport: "tcp", transports: ["tcp"], reads: ["status", "meters", "capabilities", "matrix-json"] }),
      async request(op, { method, body }) {
        if (method === "POST") {
          writes.push({ op, ...body });
          if (window.dsp.conflict) throw Object.assign(new Error("Settings changed"), { httpStatus: 409 });
          const row = rows.find(row => row.channel === body.channel);
          if (!window.dsp.ignoreWrite) {
            if (op === "route") row.inputs.forEach(point => { point.enabled = body.value.split("+").includes(point.channel); });
            else if (op === "matrix-gain") row.inputs.find(point => point.channel === body.value).gain_db = Number(body.arg1);
            else throw Error("Unexpected write: " + op);
            if (window.dsp.dropCompanion) row.inputs[1].enabled = false;
            version++;
          }
          return { ok: true, outcome: "acknowledged" };
        }
        if (op === "status" || op === "meters") return { firmware, channels, settings_version: String(version) };
        if (op === "capabilities") return { firmware, write_channels: {
          "--set-gain": [], "--set-mute": [],
          "--set-route": ["Out1", "Out2", "Out3", "Out4"],
          "--set-matrix-gain": ["Out1", "Out2", "Out3", "Out5"],
        } };
        if (op === "matrix-json") {
          if (window.dsp.holdRead) await new Promise(resolve => { window.dsp.release = resolve; });
          if (window.dsp.readError) throw Error("Matrix unavailable");
          return { firmware, outputs: structuredClone(rows), ...(versioned ? { settings_version: String(version) } : {}) };
        }
        throw Error("Unexpected request: " + op);
      },
    };
  }, versioned);
  await page.goto("http://routing.test/?host=desktop&lang=en");
  await page.locator('#connection[data-state="online"]').waitFor();
  await page.locator("#nav-routing").click();
  await page.locator(".routing-table").waitFor();
  return page;
}

const cell = (page, output, input) => page.locator(`td[data-output="${output}"][data-input="${input}"]`);
const toggle = (page, output, input) => cell(page, output, input).locator("button.routing-point");
const level = (page, output, input) => cell(page, output, input).locator("button.routing-level");

test("each crosspoint exposes its confirmed switch and independent gain in the matrix", async t => {
  const page = await openMatrix(t);
  assert.equal(await page.locator("td[data-output][data-input]").count(), 32);
  assert.equal(await page.locator(".routing-detail").count(), 0);
  const a = toggle(page, "Out1", "InA"), b = toggle(page, "Out1", "InB");
  assert.equal(await a.getAttribute("aria-pressed"), "false");
  assert.equal(await b.getAttribute("aria-pressed"), "true");
  assert.equal((await a.innerText()).trim(), "Off");
  assert.equal((await b.innerText()).trim(), "On");
  assert.match(await level(page, "Out1", "InB").innerText(), /-6\.0/);
  const original = await a.elementHandle();
  await page.getByRole("button", { name: "Full screen routing" }).click();
  await page.locator("#routing-workspace:modal .routing-table").waitFor();
  assert.ok(await a.evaluate((node, before) => node === before, original));
  await page.getByRole("button", { name: "Close routing workspace" }).click();
  await page.locator("#view-routing > #routing-controls .routing-table").waitFor();
  assert.ok(await a.evaluate((node, before) => node === before, original));
});

function writeLog(page) {
  return page.evaluate(() => window.dsp.writes.map(({ op, channel, value, arg1, settings_version }) =>
    [op, channel, value, arg1 ?? null, settings_version]));
}

async function confirmedRoute(page, output, input, enabled) {
  const button = toggle(page, output, input);
  await button.filter({ hasText: enabled ? /^\s*On\s*$/ : /^\s*Off\s*$/ }).waitFor();
  assert.equal(await button.getAttribute("aria-pressed"), String(enabled));
  assert.equal(await button.getAttribute("data-enabled"), String(enabled));
}

test("one tap sends the complete routing mask and waits for a new DSP read before showing the change", async t => {
  const page = await openMatrix(t);
  const a = toggle(page, "Out1", "InA");
  await page.evaluate(() => { window.dsp.holdRead = true; });
  await a.evaluate(button => { button.click(); button.click(); });
  await page.waitForFunction(() => typeof window.dsp.release === "function", null, { timeout: 4000 });
  assert.match(await cell(page, "Out1", "InA").innerText(), /Switching…/);
  assert.equal(await a.getAttribute("data-enabled"), "false");
  assert.equal(await a.getAttribute("aria-pressed"), "false");
  const refresh = page.getByRole("button", { name: "Refresh values" });
  await refresh.evaluate(button => button.click());
  await page.evaluate(() => { window.dsp.holdRead = false; window.dsp.release(); });
  await confirmedRoute(page, "Out1", "InA", true);
  assert.deepEqual(await writeLog(page), [["route", "Out1", "InA+InB+InD", null, "7"]]);

  await toggle(page, "Out1", "InB").click();
  await confirmedRoute(page, "Out1", "InB", false);
  await toggle(page, "Out1", "InD").click();
  await confirmedRoute(page, "Out1", "InD", false);
  await a.click();
  await confirmedRoute(page, "Out1", "InA", false);
  assert.deepEqual(await writeLog(page), [
    ["route", "Out1", "InA+InB+InD", null, "7"],
    ["route", "Out1", "InA+InD", null, "8"],
    ["route", "Out1", "InA", null, "9"],
    ["route", "Out1", "off", null, "10"],
  ]);
});

test("incomplete and denied rows retain their independently readable switch and gain values", async t => {
  const page = await openMatrix(t);
  for (const output of ["Out2", "Out3", "Out6"]) {
    assert.ok(await toggle(page, output, "InB").isDisabled());
    assert.ok(await level(page, output, "InB").isDisabled());
  }
  assert.equal(await toggle(page, "Out2", "InB").getAttribute("data-enabled"), "unknown");
  assert.match(await level(page, "Out2", "InB").innerText(), /-6\.0/);
  assert.match(await level(page, "Out3", "InA").innerText(), /—/);
  await confirmedRoute(page, "Out3", "InB", true);
  assert.deepEqual(await writeLog(page), []);

  const mini = toggle(page, "Out4", "InC");
  assert.ok(await mini.isEnabled());
  assert.ok(await level(page, "Out4", "InC").isDisabled());
  await mini.click();
  await confirmedRoute(page, "Out4", "InC", true);
  assert.deepEqual(await writeLog(page), [["route", "Out4", "InB+InC+InD", null, "7"]]);
});

test("the gain-only crosspoint edits in place, validates and quantizes Enter and blur, and cancels with Escape", async t => {
  const page = await openMatrix(t);
  const point = cell(page, "Out5", "InB");
  const db = level(page, "Out5", "InB");
  const input = point.locator('input[type="number"]');
  assert.ok(await toggle(page, "Out5", "InB").isDisabled());
  await db.click();
  assert.equal(Number(await input.inputValue()), -6);
  await input.fill("-7");
  await input.press("Escape");
  assert.ok(await input.isHidden());
  assert.match(await db.innerText(), /-6\.0/);
  assert.deepEqual(await writeLog(page), []);

  for (const invalid of ["", "0.05", "-60.1"]) {
    await db.click();
    await input.fill(invalid);
    await input.press("Enter");
    await page.keyboard.press("Escape");
    assert.deepEqual(await writeLog(page), []);
  }
  await db.click();
  await input.fill("-20.9");
  await input.press("Enter");
  await db.filter({ hasText: "-20.5" }).waitFor();
  await db.click();
  await input.fill("-19.89");
  await input.press("Tab");
  await db.filter({ hasText: "-19.8" }).waitFor();
  await confirmedRoute(page, "Out5", "InB", true);
  assert.deepEqual(await writeLog(page), [
    ["matrix-gain", "Out5", "InB", "-20.5", "7"],
    ["matrix-gain", "Out5", "InB", "-19.8", "8"],
  ]);
});

test("a conflicting routing write reads back the DSP switch and reports the rejection", async t => {
  const page = await openMatrix(t);
  const a = toggle(page, "Out1", "InA");
  const errors = page.locator('#routing-controls [data-state="error"]:visible');
  await page.evaluate(() => { window.dsp.conflict = true; });
  await a.click();
  await errors.filter({ hasText: "Settings changed" }).waitFor();
  await confirmedRoute(page, "Out1", "InA", false);

  assert.deepEqual(await writeLog(page), [["route", "Out1", "InA+InB+InD", null, "7"]]);
});

test("a route readback that lost another input reports a mismatch even when the requested switch matches", async t => {
  const page = await openMatrix(t);
  const a = toggle(page, "Out1", "InA");
  const errors = page.locator('#routing-controls [data-state="error"]:visible');
  await page.evaluate(() => { window.dsp.dropCompanion = true; });
  await a.click();
  await confirmedRoute(page, "Out1", "InA", true);
  await confirmedRoute(page, "Out1", "InB", false);
  await errors.first().waitFor();
  assert.equal(await page.locator('#routing-controls [data-state="success"]:visible').count(), 0);
});

test("a gain write with mismatching readback displays the DSP level and an error", async t => {
  const page = await openMatrix(t);
  const errors = page.locator('#routing-controls [data-state="error"]:visible');
  await page.evaluate(() => { window.dsp.ignoreWrite = true; });
  const point = cell(page, "Out1", "InC"), db = level(page, "Out1", "InC");
  await db.click();
  const input = point.locator('input[type="number"]');
  await input.fill("-8");
  await input.press("Enter");
  await page.waitForFunction(() => window.dsp.writes.length === 1);
  await db.waitFor();
  await errors.first().waitFor();
  assert.match(await db.innerText(), /^\s*0\.0\b/);
  assert.deepEqual(await writeLog(page), [["matrix-gain", "Out1", "InC", "-8", "7"]]);
  assert.equal(await page.locator('#routing-controls [data-state="success"]:visible').count(), 0);
});

test("a failed post-write matrix read blocks stale writes until refresh restores the actual values", async t => {
  const page = await openMatrix(t);
  const a = toggle(page, "Out1", "InA");
  await page.evaluate(() => { window.dsp.readError = true; });
  await a.click();
  await page.locator('#routing-controls [data-state="error"]').filter({ hasText: "Matrix unavailable" }).first().waitFor();
  assert.ok(await a.isDisabled());
  assert.ok(await level(page, "Out1", "InA").isDisabled());
  assert.equal(await a.getAttribute("data-enabled"), "unknown");
  await a.evaluate(button => button.click());
  assert.equal((await writeLog(page)).length, 1);

  await page.evaluate(() => { window.dsp.readError = false; });
  await page.getByRole("button", { name: "Refresh values" }).click();
  await confirmedRoute(page, "Out1", "InA", true);
  assert.ok(await a.isEnabled());
});

test("a versionless transport checks the latest row before toggling and preserves external route changes", async t => {
  const page = await openMatrix(t, { versioned: false });
  await page.evaluate(() => { window.dsp.rows[0].inputs[3].enabled = false; });
  await toggle(page, "Out1", "InA").click();
  await page.locator('#routing-controls [data-state="error"]:visible').first().waitFor();
  await confirmedRoute(page, "Out1", "InA", false);
  await confirmedRoute(page, "Out1", "InD", false);
  assert.deepEqual(await writeLog(page), []);

  await toggle(page, "Out1", "InA").click();
  await confirmedRoute(page, "Out1", "InA", true);
  assert.deepEqual(await writeLog(page), [["route", "Out1", "InA+InB", null, undefined]]);
});

test("an automatic cached refresh keeps a pending crosspoint attached until its queued write is confirmed", async t => {
  const page = await routingPage(t);
  await page.route("http://routing.test/cached.html*", route => route.fulfill({ contentType: "text/html", body:
    '<button id="open-routing-workspace"></button><div id="view-routing"><main id="routing-controls"></main>' +
    '<dialog id="routing-workspace"><header><button>Close</button></header></dialog></div>' }));
  await page.goto("http://routing.test/cached.html?lang=en");
  await page.evaluate(async () => {
    const { createRoutingView } = await import("/settings-routing.js");
    const { createSettingForms } = await import("/settings-forms.js");
    const events = [], updates = [];
    let queue = Promise.resolve(), enabled = false;
    const device = {
      inputIds: ["InA"], outputIds: ["Out1"], channels: new Map(), activeView: "routing",
      cachedSettings: true, cachedReady: true, cachedRecordedAt: 1, liveConsole: true, liveWrites: true,
      writableStatus: () => true,
      queueTask(task) { queue = queue.then(task); return queue; },
      async postSetting(op, channel, values, version) {
        events.push([op, channel, values, version]);
        enabled = true;
      },
    };
    const settings = {
      beginView: () => 1, sameView: () => true, settingSupported: () => true,
      onStatusUpdate: update => updates.push(update),
      async readStructured() {
        if (window.holdRefresh) await new Promise(resolve => { window.releaseRefresh = resolve; });
        return { settings_version: enabled ? "2" : "1",
          outputs: [{ channel: "Out1", inputs: [{ channel: "InA", enabled, gain_db: 0 }] }] };
      },
    };
    window.writes = events;
    window.refresh = () => {
      window.holdRefresh = true;
      device.cachedRecordedAt++;
      updates.forEach(update => update());
    };
    createRoutingView(device, settings, createSettingForms(device, settings), document.querySelector("main"))();
  });
  const button = toggle(page, "Out1", "InA");
  await button.waitFor();
  const original = await button.elementHandle();
  await page.evaluate(() => window.refresh());
  await page.waitForFunction(() => typeof window.releaseRefresh === "function");
  await button.click();
  assert.match(await button.innerText(), /Switching…/);
  await page.evaluate(() => { window.holdRefresh = false; window.releaseRefresh(); });
  await confirmedRoute(page, "Out1", "InA", true);
  assert.ok(await button.evaluate((node, before) => node === before, original));
  assert.deepEqual(await page.evaluate(() => window.writes), [["route", "Out1", ["InA"], "1"]]);
});
