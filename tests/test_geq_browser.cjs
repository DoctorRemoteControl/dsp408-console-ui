const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const { chromium } = require("playwright-core");

test("GEQ selects physical inputs in Common and follows the channel tabs in Inputs", async t => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  const adapter = `export function createHost() {
    const fir = location.search.includes("fir=1");
    const firmware = fir ? "FIR408 V0113P" : "DSP408 V0104";
    const inputs = ["InA", "InB"], outputs = ["Out1"];
    const channels = [...inputs, ...outputs].map(id => ({id, name:id, gain_db:0, phase:"normal",
      delay_ms:0, muted:false, level_db:-19, clip:false, limiter_active:false}));
    window.geqReads = [];
    return {
      describe:async () => ({connected:true, label:"Test", inputs, outputs, transports:["tcp"],
        reads:["status","meters","capabilities", ...(fir ? [] : ["geq-json"])], readChannels:{"geq-json":inputs}, writes:[]}),
      request:async (op, {query}) => {
        if(op === "capabilities") return {firmware,write_channels:{"--set-gain":[],"--set-mute":[]}};
        if(op === "status" || op === "meters") return {firmware,channels};
        if(op === "geq-json") {
          window.geqReads.push(query.channel);
          return {firmware, channel:query.channel, bands:[
            {band:3,frequency_hz:31.5,gain_db:query.channel==="InB"?-2.3:6.2}
          ]};
        }
        throw Error(op);
      }
    };
  }`;
  await page.route("http://console.test/**", async route => {
    const name = new URL(route.request().url()).pathname.slice(1) || "index.html";
    const body = name === "console-adapter.js" ? adapter : await fs.readFile(path.join(__dirname, "../web", name));
    await route.fulfill({ body, contentType: name.endsWith(".html") ? "text/html" :
      name.endsWith(".css") ? "text/css" : "text/javascript" });
  });

  await page.goto("http://console.test/?host=desktop&lang=de");
  await page.locator("#nav-geq").click();
  const controls = page.locator("#geq-controls");
  await controls.getByText("6,2 dB", {exact:true}).waitFor();
  assert.equal(await controls.locator(".geq-band").count(), 31);
  assert.equal(await controls.locator(".geq-band dd").first().innerText(), "Unbekannt");
  await controls.locator("select").selectOption("InB");
  await controls.getByText("-2,3 dB", {exact:true}).waitFor();
  await page.locator("#nav-inputs").click();
  await page.locator("#nav-channel-geq").click();
  await controls.getByText("6,2 dB", {exact:true}).waitFor();
  assert.equal(await controls.locator("select").count(), 0);
  await page.locator('[data-channel-tab="InB"]').click();
  await controls.getByText("-2,3 dB", {exact:true}).waitFor();
  assert.deepEqual(await page.evaluate(() => window.geqReads), ["InA", "InB", "InA", "InB"]);
  await page.locator("#nav-outputs").click();
  assert.equal(await page.locator("#nav-channel-geq").isVisible(), false);

  await page.goto("http://console.test/?host=desktop&lang=de&fir=1");
  await page.locator('#connection[data-state="online"]').waitFor();
  assert.equal(await page.locator("#nav-geq").isVisible(), false);
  await page.locator("#nav-inputs").click();
  assert.equal(await page.locator("#nav-channel-geq").isVisible(), false);
  assert.deepEqual(await page.evaluate(() => window.geqReads), []);
});
