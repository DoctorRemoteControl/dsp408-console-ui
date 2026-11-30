const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const { chromium } = require("playwright-core");

test("channel comparison reads one bank, honors channel scope and opens the selected processor", async context => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  context.after(() => browser.close());
  const page = await browser.newPage();
  await page.route("http://comparison.test/**", async route => {
    const name = new URL(route.request().url()).pathname.slice(1);
    if (!name) return route.fulfill({ contentType: "text/html", body: '<main id="controls"></main>' });
    try {
      const body = await fs.readFile(path.join(__dirname, "../web", name));
      return route.fulfill({ contentType: "text/javascript", body });
    } catch {
      return route.fulfill({ status: 404 });
    }
  });
  await page.goto("http://comparison.test/?lang=de");
  await page.evaluate(async () => {
    const { createSettingForms } = await import("./settings-forms.js");
    const { createDynamicsView } = await import("./settings-dynamics.js");
    const scope = {"gates-json":["InA"], "input-compressors-json":["InA"], "compressors-json":["Out2"]};
    const channels = new Map([["InA", {id:"InA", name:"Vocal", delay_ms:1.5}],
      ["Out1", {id:"Out1", delay_ms:null}], ["Out2", {id:"Out2", delay_ms:0}]]);
    const replies = {
      "gates-json":{inputs:[{channel:"InA", threshold_db:-50, attack_ms:1, release_ms:9, hold_ms:30}]},
      "input-compressors-json":{inputs:[{channel:"InA", threshold_db:-23.5, ratio:3,
        attack_ms:5, release_ms:10, knee_db:1, frequency_hz:150, type:3}]},
      "compressors-json":{outputs:[{channel:"Out2", threshold_db:-3, ratio:1, attack_ms:9, release_ms:15, knee_db:2}]},
    };
    const reads = [];
    let current = 0;
    const updates = [];
    const device = {
      host:{readOnly:true}, inputIds:["InA"], outputIds:["Out1","Out2"], firmware:"FIR408 V0113P",
      capabilities:{}, channels, queueTask:work => Promise.resolve().then(work), writableStatus:() => false,
      canRead:(op, id) => Object.hasOwn(scope, op) && (!id || scope[op].includes(id)),
    };
    const settings = {
      beginView:() => { updates.length = 0; return ++current; }, sameView:token => token === current,
      onStatusUpdate:update => updates.push(update), settingSupported:() => false,
      readDeviceStatus:async () => { reads.push("status"); return channels; },
      readStructured:async op => { reads.push(op); return { firmware:device.firmware, settings_version:"11", ...replies[op] }; },
    };
    const forms = createSettingForms(device, settings);
    const selector = {value:"InA"};
    const dynamics = createDynamicsView(device, settings, forms, selector, controls);
    const open = (channel, kind) => { selector.value = channel; dynamics(kind); };
    Object.assign(window, { reads, replies, device, settings, forms, openChannel:open, selector, updates });
    open("InA", "compressor");
  });
  await page.locator("#channel-input-compressor dd").first().waitFor();
  assert.equal(await page.locator("#controls section").count(), 1);
  assert.deepEqual(await page.evaluate(() => reads), ["input-compressors-json"]);

  await page.evaluate(async () => {
    const { createComparisonView } = await import("./settings-comparison.js");
    window.compare = createComparisonView(device, settings, forms, controls, openChannel);
    reads.length = 0;
    compare("compressor");
  });
  const rows = page.locator("tbody tr");
  await rows.nth(1).waitFor();
  assert.deepEqual(await rows.locator("th").allInnerTexts(), ["InA · Vocal", "Out2"]);
  assert.deepEqual(await page.evaluate(() => reads), ["input-compressors-json", "compressors-json"]);
  assert.match(await rows.first().innerText(), /-23,5/);
  assert.match(await rows.first().innerText(), /1:1,5/);
  await rows.last().getByRole("button").click();
  await page.locator("#channel-output-compressor dd").first().waitFor();
  assert.equal(await page.evaluate(() => selector.value), "Out2");

  await page.evaluate(() => { reads.length = 0; compare("delay"); });
  await rows.nth(2).waitFor();
  assert.deepEqual(await rows.locator("td").allInnerTexts(), ["1,5", "Unbekannt", "0"]);
  assert.deepEqual(await page.evaluate(() => reads), ["status"]);

  await page.evaluate(() => {
    Object.assign(device, { host:undefined, liveConsole:true, liveWrites:false, cachedSettings:true,
      cachedReady:false, cachedRecordedAt:"A", canRead:() => true });
    reads.length = 0;
    compare("compressor");
  });
  assert.equal(await page.locator("#controls table").count(), 0);
  await page.evaluate(() => { device.cachedReady = true; updates.forEach(fn => fn()); });
  await rows.first().waitFor();
  assert.deepEqual(await page.evaluate(() => reads), ["input-compressors-json"]);
  await page.evaluate(() => { reads.length = 0; compare("delay"); });
  await rows.nth(2).waitFor();
  assert.deepEqual(await page.evaluate(() => reads), []);

  await page.evaluate(() => { replies["gates-json"].settings_version = null; compare("gate"); });
  await page.getByText(/Der aktuelle Stand der DSP-Einstellungen ist nicht verfügbar/).waitFor();
  assert.equal(await rows.count(), 0);

  await page.evaluate(() => { device.cachedSettings = false; reads.length = 0; compare("gate"); });
  const read = page.getByRole("button", {name:"Gate lesen"});
  await read.waitFor();
  assert.deepEqual(await page.evaluate(() => reads), []);
  await read.click();
  await rows.first().waitFor();
  assert.deepEqual(await page.evaluate(() => reads), ["gates-json"]);
});
