const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const { chromium } = require("playwright-core");

test("USB monitor uses reported scalar banks, read-only values and the available diagnostic reports", async t => {
  const browser = await chromium.launch({ executablePath:process.env.CHROMIUM_PATH });
  t.after(()=>browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(4500);
  const adapter = `export function createHost(){
    const mini = location.search.includes("mini");
    const firmware = mini ? "4x4MINIPRO V010" : "FIR408 V0115P";
    const inputs=["InA","InB"], outputs=["Out1","Out2"];
    const channels=[...inputs,...outputs].map(id=>({id, name:id, gain_db:mini?0:null, muted:mini?false:null,
      delay_ms:mini&&outputs.includes(id)?0:null, phase:null, level_db:-19, clip:false, limiter_active:false}));
    window.ops=[];
    return {describe:()=>({connected:true, label:firmware, inputs, outputs, transport:"usb", transports:["usb"],
      readOnly:true, reads:["meters","status","capabilities","clip",...(mini?["gates-json","output-compressors-json"]:[])],
      readChannels:{"gates-json":inputs,"output-compressors-json":outputs}, writes:[]}),
      request(op){window.ops.push(op);
        if(op==="status"||op==="meters")return {firmware,channels};
        if(op==="capabilities")return {firmware,write_channels:{"--set-mute":[],"--set-gain":[]}};
        if(op==="clip")return {text:"Out1 clip 0\\n"};
        throw Error(op);
      }};
  }`;
  await page.route("http://profile.test/**", async route => {
    const file = new URL(route.request().url()).pathname.slice(1) || "index.html";
    const body = file === "console-adapter.js" ? adapter : await fs.readFile(path.join(__dirname, "../web", file));
    await route.fulfill({body, contentType:file.endsWith(".html")?"text/html":file.endsWith(".css")?"text/css":"text/javascript"});
  });
  await page.goto("http://profile.test/?host=desktop&lang=en&mini=1");
  await page.locator('#connection[data-state="online"]').waitFor();
  const common = () => page.locator("#common-tabs button:visible").evaluateAll(items=>items.map(b=>b.id));
  assert.deepEqual(await common(), ["nav-overview","nav-faders","nav-surfaces","nav-gate","nav-compressor","nav-delay"]);
  await page.locator("#nav-delay").click();
  await page.locator("#delay-controls table").waitFor();
  assert.deepEqual(await page.locator("#delay-controls tbody th").allTextContents(),["Out1","Out2"]);
  await page.locator("#nav-inputs").click();
  const channel = page.locator("#channel-controls");
  await channel.getByText("Gain (dB)",{exact:true}).waitFor();
  assert.equal(await channel.getByText("Delay (ms)",{exact:true}).count(),0);
  assert.equal(await channel.getByText("Polarity",{exact:true}).count(),0);
  assert.equal(await channel.locator("form").count(),0);
  await page.locator("#nav-diagnostics").click();
  assert.equal(await page.locator(".view-tabs button[aria-current]").count(),0);
  assert.equal(await page.locator(".context-tabs:visible,#channel-tools:visible").count(),0);
  await page.getByRole("button",{name:"Read clip indicators"}).click();
  await page.getByText("Out1 clip 0",{exact:true}).waitFor();
  assert.equal(await page.getByRole("button",{name:"Read channel names"}).count(),0);
  assert.equal(await page.getByRole("button",{name:"Read test tone"}).count(),0);
  await page.locator("#nav-inputs").click();
  await channel.getByText("Gain (dB)",{exact:true}).waitFor();
  await page.goto("http://profile.test/?host=desktop&lang=en");
  await page.locator('#connection[data-state="online"]').waitFor();
  assert.deepEqual(await common(),["nav-overview","nav-faders","nav-surfaces"]);
  assert.ok(!(await page.evaluate(()=>window.ops)).includes("geq-json"));
});

test("persistent C50 monitoring reads FIR408 link groups and queues a settings refresh", async t => {
  const browser = await chromium.launch({executablePath:process.env.CHROMIUM_PATH});
  t.after(()=>browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(4500);
  const inputs=["InA","InB","InC","InD"], outputs=Array.from({length:8},(_,i)=>"Out"+(i+1));
  const firmware="FIR408 V0113P", recorded_at=new Date().toISOString();
  const channels=[...inputs,...outputs].map(id=>({id,name:id,gain_db:0,muted:false,phase:"normal",
    delay_ms:0,level_db:-20,clip:false,limiter_active:false}));
  const snapshot={firmware,preset_name:"Hall",channels,recorded_at};
  const readOps=[];
  await page.route(/https?:\/\/router\.test:\d+\//, async route => {
    const file=new URL(route.request().url()).pathname.slice(1) || "index.html";
    if (file.startsWith("cgi-bin/")) {
      const op=file.split("/").pop();
      readOps.push([op,route.request().method()]);
      if(op==="cached-status")return route.fulfill({json:{state:"ready",status:snapshot,recorded_at,settings_version:"1"}});
      if(op==="capabilities")return route.fulfill({json:{firmware,write_channels:{"--set-mute":[],"--set-gain":[]}}});
      if(op==="live-meters")return route.fulfill({json:{firmware,channels,recorded_at}});
      if(op==="refresh-status")return route.fulfill({status:202,json:{ok:true}});
      if(op==="fir-file-name")return route.fulfill({json:{firmware,channel:"InA",name:"test"}});
      if(op==="links-json"){
        const row=channel=>({channel,state:"independent",members:[]});
        return route.fulfill({json:{firmware,inputs:inputs.map(row),outputs:outputs.map(row)}});
      }
      return route.fulfill({status:404,json:{error:"Unknown operation"}});
    }
    if(file==="initial-status.json")return route.fulfill({json:snapshot});
    let body=await fs.readFile(path.join(__dirname, "../web", file),"utf8");
    if(file==="index.html")body=body.replace("<body>",'<body data-live-console="true" data-live-metering="true" data-live-edit-port="8443">');
    await route.fulfill({body,contentType:file.endsWith(".html")?"text/html":file.endsWith(".css")?"text/css":"text/javascript"});
  });
  await page.goto("http://router.test:8080/?lang=en");
  await page.locator('#connection[data-state="online"]').waitFor();
  assert.equal(await page.locator("#nav-geq").isVisible(),false);
  assert.equal(await page.locator("#nav-compressor").isVisible(),true);
  await page.locator("#nav-inputs").click();
  await page.getByRole("button",{name:"Read channel links"}).click();
  await page.locator("#channel-controls dd").filter({hasText:"Independent"}).first().waitFor();
  await page.locator("#nav-diagnostics").click();
  assert.equal(await page.getByRole("button",{name:"Read test tone"}).count(),0);
  await page.getByRole("button",{name:"Refresh settings",exact:true}).click();
  await page.getByText("Settings refresh requested",{exact:true}).waitFor();
  assert.ok(readOps.some(([op])=>op==="refresh-status"));
  await page.goto("https://router.test:8443/?lang=en");
  await page.locator('#connection[data-state="online"]').waitFor();
  await page.locator("#nav-inputs").click();
  await page.getByRole("button",{name:"Read channel links"}).click();
  await page.locator("#channel-controls dd").filter({hasText:"Independent"}).first().waitFor();
  assert.ok(!readOps.some(([op])=>op==="link-edit-capabilities"));
  assert.ok(readOps.every(([,method])=>method==="GET"));
});

test("a test-tone source change requires explicit recovery and preserves the frequency selector", async t => {
  const browser = await chromium.launch({executablePath:process.env.CHROMIUM_PATH});
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(3000);
  const adapter = `export function createHost() {
    const firmware = "DSP408 V0104";
    const channels = ["InA", "Out1"].map(id => ({id, name:id, gain_db:0, muted:false, phase:"normal",
      delay_ms:0, level_db:null, clip:false, limiter_active:false}));
    window.tone = {firmware, source:"pink", source_raw:1, sine_selector_raw:258, sine_frequency_hz:null};
    window.writes = [];
    return {
      describe:() => ({connected:true, label:firmware, inputs:["InA"], outputs:["Out1"], transports:[],
        reads:["test-tone"], writes:["test-tone-source","test-tone-sine"]}),
      request(op, {method, body}) {
        if (op==="status" || op==="meters") return {firmware, channels};
        if (op==="capabilities") return {firmware, write_channels:{"--set-gain":[], "--set-mute":[]}};
        if (op==="test-tone") return window.tone;
        if (method==="POST" && op==="test-tone-source") {
          window.writes.push(body.value);
          return {ok:true, readback:{firmware, source:"analog", source_raw:0,
            sine_selector_raw:window.replySelector, sine_frequency_hz:window.replySelector===0?20:25}};
        }
        throw Error(op);
      }
    }
  }`;
  await page.route("http://tone.test/**", async route => {
    const file = new URL(route.request().url()).pathname.slice(1) || "index.html";
    const body = file === "console-adapter.js" ? adapter : await fs.readFile(path.join(__dirname, "../web", file));
    await route.fulfill({body, contentType:file.endsWith(".html")?"text/html":file.endsWith(".css")?"text/css":"text/javascript"});
  });
  await page.goto("http://tone.test/?host=desktop&lang=en");
  await page.locator('#connection[data-state="online"]').waitFor();
  await page.locator("#nav-diagnostics").click();
  const read = page.getByRole("button", {name:"Read test tone"});
  const source = page.getByLabel("Test-tone source", {exact:true});
  const apply = page.getByRole("button", {name:"Apply source"});
  await read.click();
  await source.waitFor();
  assert.equal(await source.inputValue(), "", "the form must not substitute analog for the actual pink noise");
  await apply.click();
  assert.deepEqual(await page.evaluate(() => window.writes), []);
  await page.evaluate(() => { window.replySelector = 0; });
  await source.selectOption("analog");
  await apply.click();
  await page.getByText("Change confirmed", {exact:true}).waitFor();

  await page.evaluate(() => {
    window.tone = {...window.tone, sine_selector_raw:17, sine_frequency_hz:1000};
    window.replySelector = 1;
  });
  await read.click();
  await page.waitForFunction(() => document.querySelector("#diagnostic-controls select")?.value === "pink");
  await source.selectOption("analog");
  await apply.click();
  await page.getByText(/The response did not confirm the change/).waitFor();
  assert.deepEqual(await page.evaluate(() => window.writes), ["analog", "analog"]);
});
