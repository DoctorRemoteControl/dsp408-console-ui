const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const { chromium } = require("playwright-core");

test("standalone hosts select their device, show its physical channels and use the shared PEQ", async context => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  context.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(4000);
  const cgi = [];
  const adapter = `export function createHost() {
    const inputs=['InA','InB'], outputs=['Out1','Out2','Out3','Out4'], firmware='DSP204 V0104';
    const channels=[...inputs,...outputs].map(id=>({id,name:id,gain_db:0,phase:'normal',delay_ms:0,muted:false,
      level_db:-19,clip:false,limiter_active:false}));
    return {
      describe:async()=>({connected:sessionStorage.on==='1',label:'Test DSP',inputs,outputs,transports:['usb'],
        reads:['status','meters','capabilities','peq-json'],bandCounts:{Out4:7},writes:[]}),
      listTargets:async()=>[{id:'hid-1',label:'Test USB'}],
      connect:async target=>{if(target.id!=='hid-1')throw Error('wrong device');sessionStorage.on='1'},
      disconnect:async()=>{sessionStorage.on='0'},
      request:async(op,{query})=>{
        if(op==='capabilities')return {firmware,write_channels:{'--set-gain':[],'--set-mute':[]}};
        if(op==='status'||op==='meters')return {firmware,channels};
        if(op==='peq-json')return {firmware,channel:query.channel,bands:Array.from({length:7},(_,i)=>({
          band:i+1,frequency_hz:100*(i+1),q:1,gain_db:i===1?5:0,type:'peak',bypass:false}))};
        throw Error('unexpected read: '+op);
      }
    };
  }`;
  await page.route("http://console.test/**", async route => {
    const pathname = new URL(route.request().url()).pathname;
    if (pathname.includes("/cgi-")) { cgi.push(pathname);return route.abort(); }
    const name = pathname === "/" ? "index.html" : pathname.slice(1);
    const body = name === "console-adapter.js" ? adapter : await fs.readFile(path.join(__dirname, "../web", name));
    await route.fulfill({body,contentType:name.endsWith(".html")?"text/html":name.endsWith(".css")?"text/css":"text/javascript"});
  });
  await page.goto("http://console.test/?host=desktop&lang=de");
  await page.locator("#host-connect").click();
  await page.waitForFunction(()=>document.querySelectorAll(".channel-led").length===6);
  await page.locator("#nav-channel").click();
  await page.locator("#channel-select").selectOption("Out4");
  await page.locator(".channel-tools [data-icon=eq]").click();
  await page.locator(".eq-point").first().waitFor();
  assert.equal(await page.locator(".eq-point").count(), 7);
  assert(await page.locator(".eq-editor input").first().isDisabled());
  await page.locator(".eq-editor [data-icon=close]").click();
  assert.equal(await page.locator("#nav-routing").isVisible(), false);
  await page.locator("#host-connection summary").click();
  await page.locator("#host-disconnect").click();
  await page.locator("#host-connect").waitFor();
  assert.equal(await page.locator(".channel-led").count(), 0);
  assert.deepEqual(cgi, []);
});

test("registered hosts preserve draft revisions, show native acknowledgements, and switch processors", async context => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  context.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(6000);
  const adapter = `export function createHost() {
    const firmware='DSP204 V0104', inputs=['InA'], outputs=['Out1'];
    const channels=[...inputs,...outputs].map(id=>({id,name:null,gain_db:0,phase:null,delay_ms:null,muted:null,level_db:null,clip:null,limiter_active:null}));
    window.revision='10';
    return {
      describe:()=>({connected:true,label:sessionStorage.selected||'A',target:{transport:'registered',id:sessionStorage.selected||'A'},
        inputs,outputs,transports:['registered'],reads:['status','meters','capabilities','peq-json'],writes:['preset-recall'],bandCounts:{Out1:2}}),
      listTargets:()=>['A','B'].map(id=>({id,label:id})),
      connect:({id})=>{sessionStorage.selected=id;}, disconnect:()=>{throw Error('unexpected disconnect')},
      manage:()=>location.assign('/registry.html'),
      request:(op,{method,body,query})=>{
        if(op==='capabilities')return {firmware,preset_slots:['F00','U01'],write_channels:{'--set-gain':['Out1'],'--set-mute':['Out1']}};
        if(method==='POST'){
          window.sent=body;
          if(op==='gain')return {ok:true,outcome:'acknowledged'};
          if(op==='mute')return {ok:true,outcome:'verified',readback:{id:'Out1',muted:true}};
          throw Error('unexpected write');
        }
        if(op==='status'||op==='meters') {
          if(op==='status')window.statusVersion=window.revision;
          return {firmware,...(op==="meters"&&window.sampleAt?{recorded_at:window.sampleAt}:{}),channels:channels.map(c=>({...c,muted:c.id==='Out1'&&window.sent?.value==='on'?true:c.muted})),settings_version:window.revision};
        }
        if(op==='peq-json')return {firmware,channel:query.channel,settings_version:window.revision,
          bands:[null,{band:2,frequency_hz:500,q:1,gain_db:3,type:'peak',bypass:false}]};
        throw Error('unexpected read');
      }
    };
  }`;
  await page.route("http://console.test/**", async route => {
    const name = new URL(route.request().url()).pathname.slice(1) || "index.html";
    const body = name === "console-adapter.js" ? adapter : name === "registry.html" ? "<h1>Registry</h1>" :
      await fs.readFile(path.join(__dirname, "../web", name));
    await route.fulfill({body,contentType:name.endsWith(".html")?"text/html":name.endsWith(".css")?"text/css":"text/javascript"});
  });
  await page.goto("http://console.test/?host=desktop&lang=en");
  const out = page.locator('.channel[data-channel="Out1"]');
  await page.waitForFunction(() => window.statusVersion === "10");
  await page.evaluate(()=>{window.sampleAt=new Date(Date.now()-60000).toISOString()});
  await page.waitForFunction(()=>document.querySelector("#live-meter-reading").dateTime===window.sampleAt &&
    document.querySelector("#live-meter-status").dataset.state==="stale");
  await page.evaluate(()=>{delete window.sampleAt});
  const mute = out.getByRole("button", {name:"Mute Out1",exact:true});
  await mute.click();
  await out.getByText("Mute setting confirmed").waitFor();
  const slider = out.locator("input[type=range]");
  await out.locator(".strip-disclosure").click();
  await slider.fill("-8");
  await page.evaluate(()=>{window.revision="11"});
  await page.waitForFunction(()=>window.statusVersion==="11");
  await out.locator(".gain-form button[type=submit]").click();
  await out.getByText("Command accepted · Readback pending").waitFor();
  assert.equal(await page.evaluate(()=>window.sent.settings_version),"10");
  await page.locator("#nav-channel").click();
  await page.locator("#channel-select").selectOption("Out1");
  await page.locator(".channel-tools [data-icon=eq]").click();
  await page.getByText("Known bands only").waitFor();
  assert.equal(await page.locator(".eq-point:visible").count(),1);
  await page.locator(".eq-editor [data-icon=close]").click();
  await page.locator("#open-presets").click();
  await page.getByRole("button",{name:"Read preset list"}).click();
  await page.waitForFunction(()=>document.querySelector("#presets-panel select")?.options.length===2);
  await page.locator("#host-connection summary").click();
  await page.locator("#host-connection").getByLabel("Device",{exact:true}).selectOption("B");
  await page.getByRole("button",{name:"Select device"}).click();
  await page.getByText("Device connection · B",{exact:true}).click();
  await page.getByRole("button",{name:"Manage devices"}).click();
  await page.getByRole("heading",{name:"Registry"}).waitFor();
});
