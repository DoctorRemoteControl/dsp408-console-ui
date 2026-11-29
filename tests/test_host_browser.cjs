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
