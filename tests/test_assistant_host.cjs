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
