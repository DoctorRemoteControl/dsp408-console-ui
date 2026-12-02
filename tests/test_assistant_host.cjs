const { navigate, openNavigation, selectChannel } = require("./console-navigation.js");
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const { chromium } = require("playwright-core");

test("the connected console routes assistant reads and confirmed writes through its selected host", async context => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  context.after(() => browser.close());
  const page = await browser.newPage();
  const adapter = `export function createHost() {
    const firmware = 'DSP408 V0104';
    let version = 12;
    let hp = {frequency_hz:80,mode:'bw12'};
    const pair = () => ({channel:'Out1',hp,lp:{frequency_hz:3000,mode:'lr24'}});
    const channels = [{id:'Out1',name:'Sub',gain_db:0,phase:'normal',muted:false,delay_ms:0,level_db:-21,clip:false}];
    window.posts = [];
    return {
      describe:()=>({connected:true, inputs:[], outputs:['Out1'], transports:[], readOnly:false,
        reads:['status','capabilities','crossovers-json'], writes:[], identity:'selected', label:'fixture'}),
      request(op,{method,body}) {
        if(method==='POST' && op==='crossover') {
          window.posts.push(body);
          if(body.channel!=='Out1' || body.settings_version!==String(version) || body.readback!=='1') throw Error('Invalid request');
          hp = {frequency_hz:Number(body.arg1),mode:body.arg2};
          version++;
          return {ok:true,outcome:'verified',readback:pair()};
        }
        if(op==='status'||op==='meters') return {firmware,channels,settings_version:'8'};
        if(op==='capabilities') return {firmware,write_channels:{'--set-gain':[],'--set-mute':[],'--set-crossover':['Out1']}};
        if(op==='crossovers-json') return {firmware,outputs:[pair()],settings_version:String(version),
          output_links:[{channel:'Out1',state:'independent',owner:null,members:[]}]};
        throw Error('Unexpected operation '+op);
      },
    };
  }`;
  await page.route("http://device.test/**", async route => {
    const filename = new URL(route.request().url()).pathname.slice(1) || "index.html";
    const body = filename === "console-adapter.js" ? adapter : filename === "assistant-panel.js" ?
      "export function mountAssistant({device}) { window.assistantDevice = device; }" :
      await fs.readFile(path.join(__dirname, "../web", filename));
    await route.fulfill({ body, contentType: filename.endsWith(".html") ? "text/html" :
      filename.endsWith(".css") ? "text/css" : "text/javascript" });
  });
  await page.goto("http://device.test/?host=desktop");
  await page.waitForFunction(() => window.assistantDevice, null, { timeout: 2500 });
  const result = await page.evaluate(async () => {
    const snapshot = await assistantDevice.call("dsp_status", {});
    const proposal = await assistantDevice.call("dsp_propose_crossover",
      {channel:"Out1",pass:"hp",frequency_hz:1000,mode:"bw24"});
    const before = window.posts.length;
    const confirmed = await assistantDevice.apply(proposal);
    return { snapshot, before, confirmed, posts:window.posts };
  });
  assert.deepEqual(result.snapshot.channels, [{id:"Out1",name:"Sub"}]);
  assert.equal(result.before, 0);
  assert.deepEqual(result.posts, [{ channel:"Out1", value:"hp", arg1:"1000", arg2:"bw24", settings_version:"12", readback:"1" }]);
  assert.deepEqual(result.confirmed.actual, {frequency_hz:1000,mode:"bw24"});
});

test("the assistant and its settings remain accessible across views on a host without diagnostics", async context => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  context.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 375, height: 800 } });
  const adapter = `export function createHost() {
    return {
      describe:()=>({connected:true,inputs:[],outputs:['Out1'],transports:[],readOnly:true,
        reads:['status','capabilities'],writes:[],identity:'device-1',label:'Studio DSP'}),
      request(op) {
        const firmware='DSP408 V0104';
        if(op==='capabilities') return {firmware,write_channels:{'--set-gain':[],'--set-mute':[]}};
        return {firmware,channels:[{id:'Out1',name:'Sub',gain_db:0,phase:'normal',muted:false,delay_ms:0,level_db:-21,clip:false}]};
      }
    };
  }`;
  await page.route("https://device.test/**", async route => {
    const filename = new URL(route.request().url()).pathname.slice(1) || "index.html";
    await route.fulfill({ body: filename === "console-adapter.js" ? adapter :
      await fs.readFile(path.join(__dirname, "../web", filename)), contentType: filename.endsWith(".html") ?
      "text/html" : filename.endsWith(".css") ? "text/css" : "text/javascript" });
  });
  await page.goto("https://device.test/?host=desktop");
  await page.locator('#connection[data-state="online"]').waitFor();
  const assistant = page.locator("#nav-assistant");
  await navigate(page, "#nav-assistant");
  assert.deepEqual(await page.locator(".view-tabs > button").evaluateAll(tabs => tabs.map(tab => tab.id)),
    ["nav-common", "nav-inputs", "nav-outputs", "nav-surfaces", "nav-assistant"]);
  assert.match(await page.locator("#assistant-device").innerText(), /Studio DSP/);
  await page.locator("#assistant-direct-key:enabled").waitFor({ state: "visible", timeout: 3000 });
  assert.equal(await page.locator("#assistant-direct-key").getAttribute("type"), "password");
  await page.locator("#assistant-setup").click();
  assert.ok(await page.locator("#assistant-key").isVisible());
  assert.ok(await page.locator("#assistant-mcp > summary").isVisible());
  assert.ok(await page.locator("#assistant-pairing").isHidden());
  await page.locator("#assistant-mcp > summary").click();
  assert.ok(await page.locator("#assistant-pairing").isVisible());
  assert.ok(await page.locator("#assistant-key").evaluate(el => el.closest("#view-diagnostics") && el.type === "password"));
  await page.locator("#assistant-model").fill("test-model");
  await page.locator("#assistant-back").click();
  assert.equal(await assistant.getAttribute("aria-current"), "page");
  await selectChannel(page, "Out1");
  await navigate(page, "#nav-diagnostics");
  assert.equal(await page.locator("#assistant-model").inputValue(), "test-model");
  assert.ok(await page.locator("#assistant-settings").isVisible());
  for (const width of [320, 375, 844, 1280]) {
    await page.setViewportSize({ width, height: 700 });
    assert.ok(await page.locator("body").evaluate(el => el.scrollWidth <= window.innerWidth), "settings at " + width);
    await openNavigation(page);
    const strip = await page.locator("#workspace-nav").evaluate(el => ({ scroll: el.scrollWidth, available: el.clientWidth }));
    assert.ok(strip.scroll <= strip.available, "tab strip at " + width + "px: " + JSON.stringify(strip));
  }
});
