const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const { chromium } = require("playwright-core");
const { swipe } = require("./touch-swipe.js");

test("a hosted preset directory loads on entry and keeps active, selected and empty slots distinct", async t => {
  const browser = await chromium.launch({executablePath:process.env.CHROMIUM_PATH});
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(2400);
  const adapter = `export function createHost() {
    const firmware=location.search.includes("fir")?"FIR408 V0113P":"DSP408 V0104", channels=["InA","Out1"].map(id =>
      ({id,name:id,muted:false,gain_db:0,delay_ms:0,phase:"normal",level_db:-18,clip:false,limiter_active:false}));
    let revision=7;
    const rows=[{slot:"U01",name:"Concert",available:true},{slot:"U02",name:"",available:false},
      {slot:"U03",name:"Concert",available:null}];
    window.reads=[]; window.writes=[];
    return {
      describe:()=>({connected:true,inputs:["InA"],outputs:["Out1"],transports:[],label:"DSP",
        reads:["presets-json","active-preset-slot"], writes:["preset-recall","preset-store"]}),
      request:(op,{method,body})=>{
        if(op==="status"||op==="meters")return {firmware,channels,preset_name:"Concert",settings_version:String(revision)};
        if(op==="capabilities")return {firmware,write_channels:{"--set-gain":[],"--set-mute":[]}};
        if(method==="POST"){
          window.writes.push({...body,op});
          const row=rows.find(row=>row.slot===body.value);
          if(op==="preset-recall" && row) return {ok:true,outcome:"verified"};
          if(op!=="preset-store"||body.settings_version!==String(revision)||!row||row.name!==body.arg2)throw Error("Stale selection");
          revision++; row.name=body.arg1.replace(/ +$/,""); row.available=true; return {ok:true,outcome:"verified"};
        }
        window.reads.push(op);
        if(op==="presets-json")return {firmware,slots:rows,active_name:location.search.includes("atomic")?"":"Concert",settings_version:String(revision),
          ...(location.search.includes("atomic") ? {active_slot:null} : {})};
        if(op==="active-preset-slot")return {firmware,slot:"U01",settings_version:window.staleSlot?"1":String(revision)};
        throw Error(op);
      }
    }
  }`;
  await page.route("http://presets.test/**", async route => {
    const file = new URL(route.request().url()).pathname.slice(1) || "index.html";
    const body = file === "console-adapter.js" ? adapter : await fs.readFile(path.join(__dirname, "../web", file));
    await route.fulfill({body,contentType:file.endsWith(".html")?"text/html":file.endsWith(".css")?"text/css":"text/javascript"});
  });
  await page.goto("http://presets.test/?host=desktop&lang=en");
  await page.locator("#open-presets").click();
  const panel=page.locator("#presets-panel"), choice=id=>panel.locator('.preset-slot[data-slot="'+id+'"]');
  await choice("U01").waitFor();
  assert.equal(await choice("U01").getAttribute("data-active"),"true");
  assert.equal(await choice("U03").getAttribute("data-availability"),"unknown");
  assert.deepEqual(await page.evaluate(()=>window.reads),["presets-json","active-preset-slot"]);
  await choice("U02").click();
  assert.equal(await panel.getByLabel("Select preset").inputValue(),"U02");
  assert.equal(await choice("U01").getAttribute("data-active"),"true");
  assert.equal(await choice("U02").getAttribute("data-selected"),"true");
  assert.equal(await panel.getByRole("button",{name:"Load preset"}).isDisabled(),true);
  await panel.getByLabel("New preset name").fill("   ");
  assert.equal(await panel.getByRole("button",{name:"Save preset"}).isDisabled(),true);
  await panel.getByLabel("New preset name").fill("Backup  ");
  await panel.getByRole("button",{name:"Read preset list"}).click();
  await page.waitForFunction(()=>window.reads.length===4);
  assert.equal(await panel.getByLabel("New preset name").inputValue(),"Backup  ");
  assert.deepEqual(await page.evaluate(()=>window.writes),[]);
  const confirmation = page.waitForEvent("dialog");
  const saving = panel.getByRole("button",{name:"Save preset"}).click();
  const dialog = await confirmation;
  assert.match(dialog.message(), /Backup\?$/);
  await dialog.accept();
  await saving;
  await choice("U02").getByText("Backup").waitFor();
  assert.deepEqual(await page.evaluate(()=>window.writes),[{value:"U02",arg1:"Backup",arg2:"",settings_version:"7",op:"preset-store"}]);
  await panel.getByLabel("Select preset").selectOption("F00");
  assert.equal(await choice("F00").getAttribute("data-selected"),"true");
  assert.equal(await panel.getByRole("button",{name:"Save preset"}).isDisabled(),true);
  await page.evaluate(()=>{ window.staleSlot=true; });
  await panel.getByRole("button",{name:"Read preset list"}).click();
  await panel.getByText(/Preset settings changed/).waitFor();
  assert.equal(await panel.getByRole("button",{name:"Load preset"}).isDisabled(),true);

  await page.goto("http://presets.test/?host=desktop&lang=en&atomic");
  await page.locator("#open-presets").click();
  await choice("U02").waitFor();
  assert.deepEqual(await page.evaluate(()=>window.reads),["presets-json"]);
  assert.equal(await panel.locator('[data-active=true]').count(),0);
  assert.equal(await panel.locator(".preset-summary").innerText(),"Active preset · (unnamed)");
  assert.equal(await panel.getByLabel("Select preset").inputValue(),"");
  await choice("U03").click();
  page.once("dialog",dialog=>dialog.accept());
  await panel.getByRole("button",{name:"Load preset"}).click();
  await panel.getByText("DSP acknowledged the preset command",{exact:true}).waitFor();
  assert.equal(await panel.locator("[data-state=success]").count(),0);

  // FIR store changes the active slot. A matching directory name alone cannot confirm it.
  await page.goto("http://presets.test/?host=desktop&lang=en&fir");
  await page.locator("#open-presets").click();
  await choice("U02").click();
  await panel.getByLabel("New preset name").fill("Backup");
  page.once("dialog",dialog=>dialog.accept());
  await panel.getByRole("button",{name:"Save preset"}).click();
  await panel.getByText("Preset readback does not match the request.",{exact:false}).waitFor();
  assert.equal(await panel.locator("[data-state=success]").count(),0);
  assert.equal(await panel.getByRole("button",{name:"Save preset"}).isDisabled(),true);

});

test("the C50 reads its cached directory without borrowing a live session for the active slot", async t => {
  const browser = await chromium.launch({executablePath:process.env.CHROMIUM_PATH});
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 570 }, hasTouch: true, isMobile: true });
  page.setDefaultTimeout(2400);
  const ids = ["InA","InB","InC","InD",...Array.from({length:8},(_,i)=>"Out"+(i+1))];
  const channels = ids.map(id=>({id,name:id,muted:false,gain_db:0,delay_ms:0,phase:"normal"}));
  const firmware = "FIR408 V0113P";
  let recorded_at = "2026-01-01T12:00:00Z", revision = "4", afterWrite = false;
  const state = {firmware,channels,preset_name:"House"};
  const dirs = Array.from({length:19},(_,i)=>({slot:"U"+String(i+1).padStart(2,"0"),name:i<2?"House":""}));
  const ops = [];
  await page.route(/^https?:\/\/c50\.test[:/]/, async route => {
    const file = new URL(route.request().url()).pathname.slice(1) || "index.html";
    if (file.includes("cgi-bin")) {
      const op = file.split("/").pop();
      ops.push([op,route.request().method()]);
      if (op === "preset-recall" && route.request().method() === "POST") {
        revision = "6";
        recorded_at = "2026-01-01T12:00:02Z";
        afterWrite = true;
        return route.fulfill({json:{ok:true}});
      }
      const payload = op === "cached-status" ? {state:"ready",status:state,recorded_at,settings_version:revision} :
        op === "capabilities" ? {firmware,preset_write:true,write_channels:{"--set-mute":[],"--set-gain":[]}} :
        op === "presets-json" ? {firmware,active_name:"House",slots:dirs,...(afterWrite ? {active_slot:"U02"} : {})} :
        op === "active-preset-slot" ? {firmware,slot:"U02"} : {};
      return route.fulfill({json:payload});
    }
    if (file==="initial-status.json") return route.fulfill({json:{...state,recorded_at}});
    let body = await fs.readFile(path.join(__dirname, "../web", file));
    if (file==="index.html") body = body.toString().replace("<body>",'<body data-live-console="true" data-live-metering="true" data-live-edit-port="8443">');
    return route.fulfill({body,contentType:file.endsWith(".html")?"text/html":file.endsWith(".css")?"text/css":"text/javascript"});
  });
  await page.goto("http://c50.test/?lang=en");
  await page.locator("#open-presets").click();
  const panel = page.locator("#presets-panel");
  await panel.locator('[data-slot=U19]').waitFor();
  assert.equal(await panel.locator(".preset-slot").count(),20);
  const list = panel.locator(".preset-list-scroll");
  await list.evaluate(node => {
    node.scrollTop = node.scrollHeight;
    window.scrollBy(0, node.getBoundingClientRect().top - 285);
  });
  const { x, y, width, height } = await list.boundingBox();
  const point = { x: x + width / 2, y: y + height / 2 };
  assert(await page.evaluate(({ x, y }) => Boolean(document.elementFromPoint(x, y)?.closest(".preset-list-scroll")), point));
  const listEnd = await page.evaluate(() => scrollY);
  await swipe(page, point, 0, -100);
  await page.waitForFunction(start => scrollY > start + 35, listEnd, { timeout: 1500 });
  assert.equal(await panel.locator('.preset-slot[data-active=true]').count(),0);
  assert.equal(await panel.locator('[data-slot=U01]').getAttribute("data-availability"),"unknown");
  assert.equal(ops.filter(([op])=>op==="active-preset-slot").length,0);
  await panel.getByRole("button",{name:"Read active slot"}).click();
  await panel.locator('[data-slot=U02][data-active=true]').waitFor();
  await panel.locator('[data-slot=F00]').click();
  assert.equal(await panel.getByLabel("Select preset").inputValue(),"F00");
  assert.equal(await panel.locator('[data-slot=U02]').getAttribute("data-active"),"true");
  assert.equal(await panel.getByRole("button",{name:"Load preset"}).isVisible(),false);
  assert.equal(ops.filter(([,method])=>method!=="GET").length,0);

  await page.goto("https://c50.test:8443/?lang=en");
  await page.locator("#open-presets").click();
  await panel.locator('[data-slot=U01]').click();
  page.once("dialog", dialog => dialog.accept());
  await panel.getByRole("button",{name:"Load preset"}).click();
  await panel.locator('[data-slot=U02][data-active=true]').waitFor();
  await panel.getByText("Write confirmed · DSP settings changed again · Showing current values").waitFor();
  assert.equal(await panel.locator('[data-slot=U01]').getAttribute("data-active"), "false");
  assert.equal(ops.filter(([op])=>op==="preset-recall").length, 1);
});

test("Mini refresh freezes the old controls and restores the selected slot and draft after success or failure", async t => {
  const browser = await chromium.launch({executablePath:process.env.CHROMIUM_PATH});
  t.after(()=>browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(2500);
  const adapter = `export function createHost() {
    const firmware="4x4MINI V010", inputs=["InA","InB","InC","InD"], outputs=["Out1","Out2","Out3","Out4"];
    const channels=[...inputs,...outputs].map(id=>({id,name:id,muted:false,gain_db:0,delay_ms:0,phase:"normal",level_db:-18,clip:false,limiter_active:false}));
    const slots=Array.from({length:30},(_,i)=>({slot:"U"+String(i+1).padStart(2,"0"),name:i===0?"Live":"",available:i===0}));
    window.writes=[];
    return {describe:()=>({connected:true,inputs,outputs,transports:[],label:"Mini",reads:["mini-links-json","active-preset-slot","presets-json"],writes:["simulation-store","simulation-recall"]}),
      request:async(op,{method})=>{
        if(method==="POST"){window.writes.push(op);throw Error("unexpected POST");}
        if(op==="status"||op==="meters")return {firmware,channels,preset_name:"Live",settings_version:"6"};
        if(op==="capabilities")return {firmware,write_channels:{"--set-gain":[],"--set-mute":[]}};
        if(op==="presets-json"){
          if(window.delayRead)await new Promise((resolve,reject)=>{window.finishRead=ok=>{window.finishRead=null;ok?resolve():reject(Error("Read interrupted"));};});
          return {firmware,active_slot:"U01",active_name:"Live",slots,simulation_revision:6};
        }
        throw Error(op);
      }};
  }`;
  await page.route("http://mini.test/**", async route => {
    const file = new URL(route.request().url()).pathname.slice(1) || "index.html";
    const body = file === "console-adapter.js" ? adapter : await fs.readFile(path.join(__dirname,"../web",file));
    await route.fulfill({body,contentType:file.endsWith(".html")?"text/html":file.endsWith(".css")?"text/css":"text/javascript"});
  });
  await page.goto("http://mini.test/?host=desktop&lang=en");
  await page.locator("#nav-inputs").click();
  await page.locator("#channel-controls .channel-basic-fields").waitFor();
  await page.locator("#open-presets").click();
  const panel=page.locator("#presets-panel"), name=panel.getByLabel("New preset name"), select=panel.getByLabel("Select preset");
  const read=panel.getByRole("button",{name:"Read preset list"}), save=panel.getByRole("button",{name:"Save preset"});
  await select.selectOption("F00");
  await read.click();
  await page.waitForFunction(()=>document.querySelector("#mini-preset-slot")?.matches(":enabled"));
  assert.equal(await save.isDisabled(),true);
  await page.evaluate(()=>document.querySelector("#presets-panel form").requestSubmit());
  assert.deepEqual(await page.evaluate(()=>window.writes),[]);
  await select.selectOption("U02");
  await name.fill("Desk draft");
  await page.evaluate(()=>{ window.delayRead = true; });
  for (const ok of [true,false]) {
    await read.click();
    await page.waitForFunction(()=>typeof window.finishRead==="function");
    assert.equal(await name.isDisabled(),true);
    assert.equal(await select.isDisabled(),true);
    assert.equal(await save.isDisabled(),true);
    await page.evaluate(()=>document.querySelector("#presets-panel form").requestSubmit());
    await page.evaluate(ok=>window.finishRead(ok),ok);
    await page.waitForFunction(()=>document.querySelector("#mini-preset-name")?.matches(":enabled"));
    assert.equal(await name.inputValue(),"Desk draft");
    assert.equal(await select.inputValue(),"U02");
    assert.equal(await save.isEnabled(),true);
    assert.deepEqual(await page.evaluate(()=>window.writes),[]);
  }
  await panel.getByText(/Read interrupted/).waitFor();
});

test("standalone Mini refresh retains an editable draft across a failed read and clears it when the model changes", async t => {
  const browser = await chromium.launch({executablePath:process.env.CHROMIUM_PATH});
  t.after(()=>browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(2500);
  const script = `import { createMiniSettings } from "./mini-settings.js";
    let firmware="4x4MINI V010", active_slot="U01", active_name="Live", simulation_revision=11;
    const slots=Array.from({length:30},(_,i)=>({slot:"U"+String(i+1).padStart(2,"0"),name:i===0?"Live":"",available:i===0}));
    window.writes=[];
    const identify=createMiniSettings(async op=>{
      if(op==="presets-json"){
        if(window.delayRead)await new Promise((resolve,reject)=>{window.finishRead=ok=>{window.finishRead=null;ok?resolve():reject(Error("Read interrupted"));};});
        return {firmware,active_slot,active_name,slots,simulation_revision};
      }
      if(op==="channel-status"){
        const channels=["InA","InB","InC","InD","Out1","Out2","Out3","Out4"].map(id=>({
          id,name:id==="InA"?"Main":"",muted:false,phase:"normal",
          gain_db:id==="Out1"?null:-20,delay_ms:id.startsWith("In")||id==="Out2"?null:3,
        }));
        return {firmware,preset_name:active_name,channels};
      }
      throw Error(op);
    },async (op,body)=>{
      if(op!=="store"||body.revision!==simulation_revision)throw Error("Stale selection");
      window.writes.push(body);
      active_slot=body.slot;active_name=body.name;simulation_revision++;
      Object.assign(slots.find(row=>row.slot===active_slot),{available:true,name:active_name});
    });
    identify(firmware);
    window.identify=next=>{firmware=next;identify(next);};
  `;
  await page.route("http://mini-live.test/**", async route => {
    const file=new URL(route.request().url()).pathname.slice(1) || "live.html";
    const body=file==="live.js"?script:await fs.readFile(path.join(__dirname,"../web",file));
    await route.fulfill({body,contentType:file.endsWith(".html")?"text/html":file.endsWith(".css")?"text/css":"text/javascript"});
  });
  await page.goto("http://mini-live.test/?lang=en");
  await page.locator("#mini-open").click();
  const name=page.locator("#mini-preset-name"), select=page.locator("#mini-preset-slot"), read=page.locator("#read-mini-settings");
  const save=page.locator("#mini-settings").getByRole("button",{name:"Save preset"});
  await select.selectOption("U02");
  await name.fill("");
  await page.evaluate(()=>{window.delayRead=true;});
  for (const ok of [true,false]) {
    await read.click();
    await page.waitForFunction(()=>typeof window.finishRead==="function");
    assert.equal(await name.count(),1);
    assert.equal(await name.isDisabled(),true);
    assert.equal(await select.isDisabled(),true);
    assert.equal(await save.isDisabled(),true);
    await page.evaluate(()=>document.querySelector("#mini-values form").requestSubmit());
    await page.evaluate(ok=>window.finishRead(ok),ok);
    await page.waitForFunction(()=>document.querySelector("#mini-preset-name")?.matches(":enabled"));
    assert.equal(await select.inputValue(),"U02");
    assert.equal(await name.inputValue(),"");
    assert.deepEqual(await page.evaluate(()=>window.writes),[]);
  }
  assert.equal(await page.locator("#mini-feedback").innerText(),"Read interrupted");
  await page.evaluate(()=>{window.delayRead=false;});
  await save.click();
  await page.getByText("Saved in simulator · U02",{exact:true}).waitFor();
  assert.deepEqual(await page.evaluate(()=>window.writes),[{slot:"U02",revision:11,name:""}]);
  await select.selectOption("U03");
  await name.fill("New draft");
  await page.evaluate(()=>window.identify("4x4MINIPRO V010"));
  await page.locator("#mini-open").click();
  await page.waitForFunction(()=>document.querySelector("#mini-preset-slot")?.value==="U02");
  assert.equal(await name.inputValue(),"");

  await page.locator("#mini-topic").selectOption("channels");
  const channelRows = page.locator("#mini-values tbody tr");
  await channelRows.filter({has:page.getByRole("rowheader", {name:"InA", exact:true})}).waitFor();
  assert.equal(await channelRows.count(), 8);
  const values = id => channelRows.filter({has:page.getByRole("rowheader", {name:id, exact:true})}).locator("td").allTextContents();
  assert.deepEqual(await values("InA"), ["Main","-20","—","0°","Off"]);
  assert.deepEqual(await values("Out1"), ["","Unknown","3","0°","Off"]);
  assert.deepEqual(await values("Out2"), ["","-20","Unknown","0°","Off"]);
});

test("a live Mini on USB saves and loads from the shared preset directory", async t => {
  const browser = await chromium.launch({executablePath:process.env.CHROMIUM_PATH});
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(3000);
  const adapter = `export function createHost() {
    const firmware = "4x4MINIPRO V010", inputs = ["InA"], outputs = ["Out1"];
    const channels = [...inputs,...outputs].map(id => ({id,name:id,muted:false,gain_db:0,delay_ms:0,phase:"normal"}));
    const slots = Array.from({length:30}, (_,i) => ({slot:"U"+String(i+1).padStart(2,"0"),name:i===0?"Existing":"",available:i===0}));
    let active_slot = "U01", active_name = "Existing", version = 2;
    window.commands = [];
    return {
      describe:()=>({connected:true,label:"Mini USB",inputs,outputs,transports:[],transport:"usb",
        reads:["status","mini-links-json","active-preset-slot","presets-json"],
        writes:["preset-store","preset-recall"]}),
      request:(op,{method,body})=>{
        if(op==="status"||op==="meters")return {firmware,channels,preset_name:active_name};
        if(op==="capabilities")return {firmware,write_channels:{"--set-gain":[],"--set-mute":[]}};
        if(op==="presets-json")return {firmware,active_slot,active_name,slots,settings_version:String(version)};
        if(method==="POST"){
          window.commands.push([op,body]);
          const row=slots.find(row=>row.slot===body.value);
          if(op==="preset-store")Object.assign(row,{name:body.arg1,available:true});
          active_name=row.name;
          active_slot=row.slot;
          version++;
          return {ok:true,outcome:"verified"};
        }
        throw Error(op);
      }
    };
  }`;
  await page.route("http://mini-hardware.test/**", async route => {
    const file = new URL(route.request().url()).pathname.slice(1) || "index.html";
    const body = file === "console-adapter.js" ? adapter : await fs.readFile(path.join(__dirname,"../web",file));
    await route.fulfill({body,contentType:file.endsWith(".html")?"text/html":file.endsWith(".css")?"text/css":"text/javascript"});
  });
  page.on("dialog", dialog => dialog.accept());
  await page.goto("http://mini-hardware.test/?host=desktop&lang=en");
  await page.locator("#open-presets").click();
  const panel = page.locator("#presets-panel"), select = panel.getByLabel("Select preset");
  await select.selectOption("U30");
  await panel.getByLabel("New preset name").fill("Backup");
  await panel.getByRole("button",{name:"Save preset"}).click();
  await panel.getByText("Change confirmed").waitFor();
  await select.selectOption("U01");
  await panel.getByRole("button",{name:"Load preset"}).click();
  await panel.getByText("Change confirmed").waitFor();
  assert.deepEqual(await page.evaluate(() => window.commands), [
    ["preset-store",{value:"U30",arg1:"Backup",arg2:"",settings_version:"2"}],
    ["preset-recall",{value:"U01",arg1:"Existing",settings_version:"3"}],
  ]);
});

test("standalone Mini live view enables writes only when the USB API advertises them", async t => {
  const browser = await chromium.launch({executablePath:process.env.CHROMIUM_PATH});
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(3000);
  const firmware = "4x4MINI V010";
  const slots = Array.from({length:30}, (_, i) => ({slot:"U" + String(i + 1).padStart(2, "0"), name:"", available:false}));
  let active_slot = "F00", active_name = "Default Preset", writesAllowed = false;
  const posted = [];
  await page.route("http://mini-usb.test/**", async route => {
    const file = new URL(route.request().url()).pathname.slice(1) || "live.html";
    const op = file.split("/").at(-1);
    if (file.startsWith("cgi-bin/")) {
      if (route.request().method() === "POST") {
        assert.equal(op, "preset-store");
        const body = Object.fromEntries(new URLSearchParams(route.request().postData()));
        posted.push(body);
        const row = slots.find(row => row.slot === body.value);
        Object.assign(row, {name:body.arg1, available:true});
        active_slot = body.value;
        active_name = body.arg1;
        return route.fulfill({json:{ok:true}});
      }
      const data = op === "capabilities" ? {firmware,preset_write:writesAllowed} :
        op === "presets-json" ? {firmware,active_name,active_slot,slots} :
        op === "channel-status" ? {firmware,preset_name:active_name} : {firmware,channels:[]};
      return route.fulfill({json:data});
    }
    const body = file === "live.js" ? `
      import { createMiniSettings } from "./mini-settings.js";
      const prefix = "./cgi-bin/dsp/v1/";
      const show = createMiniSettings(op => fetch(prefix + op).then(r => r.json()), undefined,
        (op, body) => fetch(prefix + "preset-" + op, {method:"POST",body:new URLSearchParams(body)}));
      show("${firmware}");
    ` : await fs.readFile(path.join(__dirname,"../web",file));
    await route.fulfill({body,contentType:file.endsWith(".html")?"text/html":file.endsWith(".css")?"text/css":"text/javascript"});
  });
  await page.goto("http://mini-usb.test/?lang=en");
  await page.locator("#mini-open").click();
  await page.locator("#mini-topic").selectOption("presets");
  await page.locator("#mini-preset-slot").waitFor();
  assert.equal(await page.getByRole("button",{name:"Save preset"}).count(), 0);
  writesAllowed = true;
  await page.locator("#read-mini-settings").click();
  await page.locator("#mini-preset-slot").selectOption("U30");
  await page.locator("#mini-preset-name").fill("Backup");
  page.once("dialog", dialog => dialog.accept());
  await page.getByRole("button",{name:"Save preset"}).click();
  await page.getByText("Change confirmed").waitFor();
  assert.deepEqual(posted,[{value:"U30",arg1:"Backup",arg2:"",occupied:"0"}]);
});

test("the USB meters page opens presets for an attached non-Mini DSP", async t => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(3000);
  const firmware = "FIR408 V0113P";
  const channelIds = ["InA","InB","InC","InD",...Array.from({length:8}, (_, i) => "Out" + (i + 1))];
  const channels = channelIds.map(id => ({id,level_db:-40,clip:false,limiter_active:false}));
  const sample = {firmware,channels,recorded_at:"2026-11-30T00:00:00Z"};
  const slots = Array.from({length:19}, (_, i) => ({slot:"U" + String(i + 1).padStart(2, "0"), name:"", available:false}));
  let probes = 0;
  await page.route("http://fir-usb.test/**", async route => {
    const file = new URL(route.request().url()).pathname.slice(1) || "live.html";
    if (file === "initial-meters.json") return route.fulfill({json:sample});
    if (file.startsWith("cgi-bin/")) {
      const op = file.split("/").at(-1);
      if (op === "capabilities" && ++probes === 1) return route.fulfill({status:503,json:{error:"DSP unavailable"}});
      if (op === "meters") return route.fulfill({json:sample});
      const data = op === "capabilities" ? {firmware,transport:"usb",preset_slots:slots.map(row=>row.slot),preset_write:true} :
        op === "presets-json" ? {firmware,active_name:"Default Preset",slots} :
        {firmware,slot:"F00"};
      return route.fulfill({json:data});
    }
    let body = await fs.readFile(path.join(__dirname,"../web",file));
    if (file === "live.html") body = body.toString().replace("<body>", '<body data-usb-presets="true">');
    await route.fulfill({body,contentType:file.endsWith(".html")?"text/html":file.endsWith(".css")?"text/css":"text/javascript"});
  });
  const failedProbe = page.waitForResponse(response => response.url().endsWith("/capabilities") && response.status() === 503);
  await page.goto("http://fir-usb.test/?lang=en");
  await failedProbe;
  await page.locator("#read-meters").click();
  await page.locator("#live-presets-open").click();
  const dialog = page.locator("#live-presets");
  await dialog.getByText("U19", {exact:true}).waitFor();
  assert.equal(await dialog.locator(".preset-slot").count(), 20);
  assert.equal(await dialog.getByRole("button",{name:"Save preset"}).isVisible(), true);
});
