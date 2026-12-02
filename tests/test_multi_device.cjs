const assert = require("node:assert/strict");
const { readFile } = require("node:fs/promises");
const { join } = require("node:path");
const test = require("node:test");
const { chromium } = require("playwright-core");

test("two identical firmware devices show independent levels and a guarded selection", async t => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(4000);
  const adapter = `export function createHost() {
    const selected = sessionStorage.getItem("selected") || "sub";
    const firmware = "4x4MINIPRO V010";
    const names = {sub:"Subwoofer",monitor:"Monitor"};
    const row = (id, level_db) => ({id,level_db,clip:false,limiter_active:false,
      gain_db:0, muted:false, name:id, phase:"normal",delay_ms:0});
    const sample = (id) => ({firmware,channels:[row("InA",id==="sub"?-22:-32),row("Out1",id==="sub"?(window.subLevel??-10):-20)]});
    return {
      describe:async()=>{
        if(!sessionStorage.getItem("selected"))await new Promise(resolve=>window.finishDescribe=resolve);
        return {connected:true,deviceId:selected,identity:selected+"-instance",label:names[selected],
          target:{transport:"registered",id:selected},transports:["registered"],
          inputs:["InA"],outputs:["Out1"],reads:["status","meters","capabilities"],writes:[]};
      },
      listTargets:()=>Object.entries(names).map(([id,label])=>({id,label})),
      listDevices:()=>Object.entries(names).map(([id,label])=>({id,label,firmware,transport:"usb",connected:true})),
      readDeviceMeters:async id=>{
        if(id==="monitor" && window.slowMonitor)await new Promise(resolve=>window.finishMonitor=resolve);
        if(id==="monitor" && window.failMonitor)throw Error("Device is offline");
        return sample(id);
      },
      selectDevice:async id=>{
        await new Promise(resolve=>window.finishSelection=resolve);
        sessionStorage.setItem("selected",id);
      },
      request:(op,context)=>{
        if(context.deviceId!==selected || context.identity!==selected+"-instance")throw Error("Wrong device scope");
        if(op==="capabilities")return {firmware,write_channels:{"--set-gain":[],"--set-mute":[]}};
        return {...sample(selected),preset_name:names[selected]+" configuration"};
      }
    };
  }`;
  await page.route("http://multi-dsp.test/**", async route => {
    const file = new URL(route.request().url()).pathname.slice(1) || "index.html";
    const body = file === "console-adapter.js" ? adapter : await readFile(join(__dirname, "../web", file)).catch(() => "");
    await route.fulfill({ body, contentType: file.endsWith(".html") ? "text/html" :
      file.endsWith(".css") ? "text/css" : "text/javascript" });
  });
  await page.goto("http://multi-dsp.test/?host=desktop&lang=en", {waitUntil:"commit"});
  const overview = page.locator("#host-overview");
  const sub = overview.locator('[data-device-id="sub"]');
  const monitor = overview.locator('[data-device-id="monitor"]');
  await sub.getByText(/-10[.,]0 dB/).waitFor();
  await monitor.getByText(/-20[.,]0 dB/).waitFor();
  assert.equal(await sub.getByRole("button").isDisabled(), true);
  await page.evaluate(() => window.finishDescribe());
  await page.waitForFunction(() => document.querySelector('[data-device-id="sub"] button')?.getAttribute("aria-current")==="true");
  const selectedDevice = page.locator(".masthead #active-device-trigger");
  await selectedDevice.waitFor();
  assert.equal(await selectedDevice.innerText(), "Subwoofer");
  assert.equal(await selectedDevice.getAttribute("title"), "Select device");
  const connection = page.locator("#host-connection");
  assert.ok(await connection.isHidden());
  await selectedDevice.click();
  assert.ok(await connection.evaluate(el => el.open));
  assert.ok(await connection.locator("summary").isVisible());
  assert.ok(await sub.getByRole("button").evaluate(el => el === document.activeElement));
  assert.equal(await page.evaluate(() => typeof window.finishSelection), "undefined");
  await page.evaluate(() => { window.slowMonitor = true; window.subLevel = -9; });
  await page.waitForFunction(() => typeof window.finishMonitor === "function");
  await sub.getByText(/-9[.,]0 dB/).waitFor();
  await page.evaluate(() => { window.subLevel = -8; });
  await sub.getByText(/-8[.,]0 dB/).waitFor();
  await monitor.getByText(/Meters unavailable/).waitFor();
  await page.evaluate(() => { window.failMonitor = true; window.finishMonitor(); });
  await monitor.getByRole("button", {name:"Monitor",exact:true}).click();
  await page.waitForFunction(() => document.querySelector("main").inert && typeof window.finishSelection === "function");
  await page.evaluate(() => window.finishSelection());
  await page.getByRole("button", {name:"Monitor",exact:true}).and(selectedDevice).waitFor();
  assert.equal(await monitor.getByRole("button").getAttribute("aria-current"), "true");
  assert.equal(await selectedDevice.innerText(), "Monitor");
  await page.getByText("Monitor configuration", {exact:true}).waitFor();
});
