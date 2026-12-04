const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const { swipe } = require("./touch-swipe.js");

const { navigate, openNavigation, selectChannel } = require("./console-navigation.js");
async function previewGain(slider, position) {
  await slider.evaluate((field, value) => {
    field.value = value;
    field.dispatchEvent(new Event("input", { bubbles: true }));
  }, position);
}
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
      describe:async()=>({connected:sessionStorage.on==='1',label:'Test DSP',inputs,outputs,transports:['usb','tcp','simulation'],
        transport:sessionStorage.on==='1'?'usb':undefined,
        reads:['status','meters','capabilities'],bandCounts:{InA:7,Out4:7},writes:[]}),
      listTargets:async kind=>kind==='simulation'?[{id:'sim',label:'4x4 Mini'}]:[{id:'hid-1',label:'Test USB'}],
      connect:async target=>{if(target.id!=='hid-1')throw Error('wrong device');sessionStorage.on='1'},
      disconnect:async()=>{sessionStorage.on='0'},
      request:async(op,{query})=>{
        if(op==='capabilities')return {firmware,reads:['status','meters','capabilities','peq-json'],
          readChannels:{'peq-json':['InA','Out4']},write_channels:{'--set-gain':[],'--set-mute':[]}};
        if(op==='status'||op==='meters')return {firmware,channels};
        if(op==='peq-json'){ window.lastPeqChannel=query.channel; return {firmware,channel:query.channel,global_bypass:true,bands:Array.from({length:7},(_,i)=>({
          band:i+1,frequency_hz:100*(i+1),q:1,gain_db:i===1?5:0,type:'peak',bypass:false}))}; }
        throw Error('unexpected read: '+op);
      }
    };
  }`;
  await page.route("http://console.test/**", async route => {
    const pathname = new URL(route.request().url()).pathname;
    if (pathname.includes("/cgi-")) { cgi.push(pathname);return route.abort(); }
    const name = pathname === "/" ? "index.html" : pathname.slice(1);
    const body = name === "console-adapter.js" ? adapter : await fs.readFile(path.join(__dirname, "../web", name));
    await route.fulfill({body,contentType:name.endsWith(".html")?"text/html":name.endsWith(".css")?"text/css":
      name.endsWith(".svg")?"image/svg+xml":"text/javascript"});
  });
  await page.setViewportSize({width:360, height:740});
  await page.goto("http://console.test/?host=desktop&lang=de");
  const connection = page.locator("#host-connection");
  const transport = connection.getByRole("combobox", {name:"Verbindungsart"});
  const transportLabel = connection.getByText("Verbindungsart", {exact:true});
  await connection.getByText("Geräteverbindung", {exact:true}).waitFor();
  assert.equal(await connection.locator("summary span").getAttribute("data-icon"), "device");
  assert.equal(await transportLabel.getAttribute("data-icon"), "usb");
  assert.ok(await connection.evaluate(node => node.scrollWidth <= node.clientWidth));
  const refresh = connection.getByRole("button", {name:"Geräteliste aktualisieren"});
  assert.equal(await refresh.getAttribute("data-icon"), "refresh");
  await transport.selectOption("tcp");
  assert.equal(await transportLabel.getAttribute("data-icon"), "ethernet");
  assert.equal(await refresh.isVisible(), false);
  await transport.selectOption("simulation");
  assert.equal(await transportLabel.getAttribute("data-icon"), "simulator");
  await connection.getByRole("option", {name:"4x4 Mini"}).waitFor({state:"attached"});
  await transport.selectOption("usb");
  const connect = connection.getByRole("button", {name:"Verbinden", exact:true});
  assert.equal(await connect.getAttribute("data-icon"), "connect");
  await connect.click();
  await page.waitForFunction(()=>document.querySelectorAll(".channel-led").length===6);
  await page.locator('#connection[data-state="online"]').waitFor();
  assert.equal(await connection.locator("summary span").getAttribute("data-icon"), "usb");
  assert.equal(await connection.evaluate(node => node.open), false);
  const activeDevice = page.locator(".masthead #active-device-trigger");
  assert.equal(await activeDevice.innerText(), "Test DSP");
  assert.ok(await connection.locator("summary").isHidden());
  assert.equal(await page.locator("#firmware").innerText(), "DSP204 V0104");
  assert.ok(await page.locator("#firmware").isVisible());
  await activeDevice.click();
  assert.ok(await connection.evaluate(node => node.open));
  assert.equal(await page.locator("#host-connect").isVisible(), false);
  await connection.locator("summary").click();
  await page.locator('.mute-state[data-icon="speaker"]:visible').first().waitFor();
  await page.locator("#nav-delay").waitFor();
  assert.deepEqual(await page.locator("#common-tabs button:visible").evaluateAll(items=>items.map(b=>b.id)),
    ["nav-overview","nav-faders","nav-delay"]);
  await openNavigation(page);
  assert.deepEqual(await page.locator(".view-tabs > button:visible").allTextContents(),
    ["Übersicht", "Eingänge", "Ausgänge", "Bedienoberflächen", "Assistent"]);
  await selectChannel(page, "Out4");
  assert.equal(await page.locator("#output-tabs [data-channel-tab]").count(), 4);
  await page.locator("#nav-eq").click();
  assert.equal(await page.locator('[data-channel-tab][aria-current="page"] .channel-tab-name').innerText(), "Out4");
  await page.locator(".eq-point").first().waitFor();
  await page.getByText("Kanal-PEQ im Bypass",{exact:true}).waitFor();
  assert.match(await page.locator(".eq-bypass-state").innerText(), /Ein/);
  assert.equal(await page.locator(".eq-point").count(), 7);
  assert(await page.locator(".eq-editor input").first().isDisabled());
  await selectChannel(page, "InA");
  await page.waitForFunction(() => window.lastPeqChannel === "InA");
  assert.equal(await page.locator("#nav-eq").getAttribute("aria-current"), "page");
  assert.equal(await page.locator("#workspace-heading").innerText(), "InA");
  await selectChannel(page, "InB");
  assert.equal(await page.locator("#input-tabs [data-channel-tab]").count(), 2);
  assert.equal(await page.locator("#nav-eq").isVisible(), false);
  await selectChannel(page, "Out4");
  await page.locator('#nav-eq[aria-current="page"]').waitFor();
  assert.equal(await page.locator('[data-channel-tab="Out4"]').getAttribute("aria-current"), "page");
  await navigate(page, "#nav-common");
  assert.equal(await page.locator("#nav-routing").isVisible(), false);
  await page.locator("#active-device-trigger").click();
  const disconnect = connection.getByRole("button", {name:"Verbindung trennen", exact:true});
  assert.equal(await disconnect.getAttribute("data-icon"), "disconnect");
  await disconnect.click();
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
    let gain = sessionStorage.selected === 'B' ? -7 : 0, muted = false, phase = 'normal', name = 'MAIN_L';
    window.revision='10';
    const advanceRevision = () => { window.revision = String(Number(window.revision) + 1); };
    window.externalMute = () => { muted = true; advanceRevision(); };
    function verified(fields) {
      if (window.guardedWrites) advanceRevision();
      return {ok:true, outcome:'verified', readback:{id:'Out1', ...fields}};
    }
    return {
      describe:()=>({connected:true,label:sessionStorage.selected||'A',target:{transport:'registered',id:sessionStorage.selected||'A'},
        inputs,outputs,transports:['registered'],reads:['status','meters','capabilities','peq-json'],writes:['preset-recall'],bandCounts:{Out1:2}}),
      listTargets:()=>['A','B'].map(id=>({id,label:id})),
      connect:({id})=>{sessionStorage.selected=id;}, disconnect:()=>{throw Error('unexpected disconnect')},
      manage:()=>location.assign('/registry.html'),
      request:(op,{method,body,query})=>{
        if(op==='capabilities')return {firmware,preset_slots:['F00','U01'],write_channels:{'--set-gain':['Out1'],'--set-mute':['Out1'],
          '--set-phase':['Out1'],'--set-name':['Out1'],'--set-peq':['Out1']}};
        if(method==='POST'){
          window.sent=body;
          if(window.guardedWrites){
            window.guardedWrites.push([op,body.settings_version]);
            if(body.settings_version!==window.revision)
              throw Object.assign(Error('DSP settings changed. Review the current values before applying again.'),{httpStatus:409});
          }
          if(op==='gain'){
            if(window.rejectGain)throw Error('Gain unavailable');
            if(!window.verifyGain)return {ok:true,outcome:'acknowledged'};
            const target=Number(body.value);
            gain=window.mismatchGain?-21:target < -20 ? Math.round(target * 2) / 2 : target;
            return verified({gain_db:gain});
          }
          if(op==='mute'){
            muted=body.value==='on';
            return verified({muted});
          }
          if(op==='name'){
            name=body.value;
            return verified({name});
          }
          if(op==='phase'){
            phase=body.value;
            return verified({phase});
          }
          throw Error('unexpected write');
        }
        if(op==='status'||op==='meters') {
          if(op==='status')window.statusVersion=window.revision;
          return {firmware,...(op==="meters"&&window.sampleAt?{recorded_at:window.sampleAt}:{}),
            channels:channels.map(c=>c.id==='Out1'?{...c,gain_db:gain,muted,phase,name}:c),
            ...(op==='status'||!window.guardedWrites?{settings_version:window.revision}:{})};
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
  const connection = page.locator("#host-connection");
  assert.equal(await connection.locator("summary span").getAttribute("data-icon"), "device");
  assert.equal(await connection.getByText("Connection type", {exact:true}).getAttribute("data-icon"), "device");
  const input = page.locator('.channel[data-channel="InA"]');
  await input.locator(".strip-disclosure").click();
  await input.getByText("Gain is read-only on this channel", { exact: true }).waitFor();
  assert.equal(await input.locator('input[type="range"]').isVisible(), false);
  await page.evaluate(()=>{window.sampleAt=new Date(Date.now()-60000).toISOString()});
  await page.waitForFunction(()=>document.querySelector("#live-meter-reading").dateTime===window.sampleAt &&
    document.querySelector("#live-meter-status").dataset.state==="stale");
  await page.evaluate(()=>{delete window.sampleAt});
  const mute = out.getByRole("button", {name:"Mute Out1",exact:true});
  await mute.click();
  await out.getByText("Mute setting confirmed").waitFor();
  assert.equal(await mute.getAttribute("data-icon"), "mute");
  const slider = out.locator("input[type=range]");
  await out.locator(".strip-disclosure").click();
  assert.deepEqual(await slider.evaluate(field => [field.min, field.max, field.step]), ["0", "400", "1"]);
  await slider.scrollIntoViewIfNeeded();
  const range = await slider.boundingBox();
  assert.ok(range);
  const sliderY = range.y + range.height / 2;
  await page.mouse.move(range.x + range.width * 0.82, sliderY);
  await page.mouse.down();
  await page.mouse.move(range.x + range.width * 0.6, sliderY, { steps: 5 });
  assert.notEqual(await slider.inputValue(), "280");
  assert.equal(await page.evaluate(() => window.sent.value), "on");
  const sidebarGain = page.locator('[data-channel-tab="Out1"] .channel-tab-gain');
  assert.equal(await sidebarGain.textContent(), "0.0 dB");
  await page.mouse.up();
  await out.getByText("Command accepted · Readback pending").waitFor();
  await previewGain(slider, "200");
  await page.evaluate(()=>{window.revision="11"});
  await page.waitForFunction(()=>window.statusVersion==="11");
  await slider.press("Enter");
  await page.waitForFunction(() => window.sent.value === "-8");
  assert.equal(await page.evaluate(()=>window.sent.settings_version),"10");
  await out.getByText("Command accepted · Readback pending").waitFor();
  await out.locator(".gain-form input[type=range]:enabled").waitFor();
  await page.evaluate(() => { window.verifyGain = true; });
  await previewGain(slider, "71.4");
  assert.equal(await slider.inputValue(), "71");
  assert.equal(await slider.getAttribute("aria-valuetext"), "-24.5 dB");
  await slider.press("Enter");
  await out.getByText("Gain confirmed · -24.5 dB").waitFor();
  assert.equal(await sidebarGain.textContent(), "-24.5 dB");
  assert.equal(await page.evaluate(() => window.sent.value), "-24.5");
  assert.equal(await slider.inputValue(), "71");
  await slider.press("ArrowRight");
  await out.getByText("Gain confirmed · -24.0 dB").waitFor();
  await page.evaluate(() => { window.mismatchGain = true; });
  await slider.fill("81");
  await out.getByText("Gain differs · Requested -19.9 dB · DSP reports -21.0 dB").waitFor();
  assert.equal(await sidebarGain.textContent(), "-21.0 dB");
  await page.evaluate(() => { window.guardedWrites = []; });
  await selectChannel(page, "Out1");
  const channelSettings = page.locator("#channel-controls .channel-basic-fields");
  await channelSettings.getByRole("heading", {name:"MAIN_L"}).waitFor();
  const rename = channelSettings.getByRole("button", {name:"Rename channel"});
  await rename.click();
  const editor = channelSettings.getByRole("textbox", {name:"Channel name"});
  await editor.fill("TEMP");
  await editor.press("Escape");
  assert.equal(await editor.count(), 0);
  await rename.click();
  await editor.fill("SUB_L");
  await editor.press("Enter");
  await channelSettings.getByRole("heading", {name:"SUB_L"}).waitFor();
  await page.getByRole("heading", {name: "Out1 · SUB_L", exact: true}).waitFor();
  const polarity = channelSettings.getByRole("group", {name:"Polarity", exact:true});
  await channelSettings.getByRole("button", {name:"Mute", exact:true, pressed:true}).click();
  await channelSettings.locator('form[data-op="mute"]').getByText("Change confirmed").waitFor();
  await channelSettings.getByRole("button", {name:"Mute", exact:true, pressed:false}).waitFor();
  assert.equal(await page.evaluate(() => window.sent.value), "off");
  await polarity.getByRole("button", {name:"0°", exact:true, pressed:true}).waitFor();
  await polarity.getByRole("button", {name:"180°", exact:true}).press("Space");
  await polarity.getByRole("button", {name:"180°", exact:true, pressed:true}).waitFor();
  assert.equal(await page.evaluate(() => window.sent.value), "inverted");
  assert.equal(await channelSettings.getByRole("combobox").count(), 0);
  const desktopViewport = page.viewportSize();
  await page.setViewportSize({width:360,height:740});
  assert.ok(await channelSettings.evaluate(node => node.scrollWidth <= node.clientWidth));
  const gainBounds = await channelSettings.getByRole("slider").boundingBox();
  assert(gainBounds.width > (await channelSettings.boundingBox()).width * .80);
  await page.setViewportSize(desktopViewport);
  const channelGain = page.locator('#channel-controls form[data-op="gain"]');
  const channelSlider = channelGain.getByRole("slider");
  assert.deepEqual(await channelSlider.evaluate(field => [field.min, field.max, field.step]), ["0", "400", "1"]);
  await previewGain(channelSlider, "0");
  assert.equal(await channelSlider.getAttribute("aria-valuetext"), "-60.0 dB");
  await previewGain(channelSlider, "1");
  assert.equal(await channelSlider.getAttribute("aria-valuetext"), "-59.5 dB");
  await page.evaluate(() => { window.mismatchGain = false; });
  assert.equal(await channelGain.getByRole("button", { name:"Apply" }).count(), 0);
  await channelSlider.press("Enter");
  await channelGain.getByText("Change confirmed").waitFor();
  assert.equal(await page.evaluate(() => window.sent.value), "-59.5");
  assert.deepEqual(await page.evaluate(() => window.guardedWrites), [
    ["name", "11"], ["mute", "12"], ["phase", "13"], ["gain", "14"],
  ]);
  await page.evaluate(() => window.externalMute());
  await channelSlider.fill("90");
  await channelGain.getByText(/DSP settings changed/).waitFor();
  assert.equal(await channelSlider.getAttribute("aria-valuetext"), "-59.5 dB");
  const updatedMute = channelSettings.getByRole("button", {name:"Mute", exact:true, pressed:true});
  await updatedMute.click();
  await channelSettings.locator('form[data-op="mute"]').getByText("Change confirmed").waitFor();
  assert.deepEqual(await page.evaluate(() => window.guardedWrites.slice(4)), [["gain", "15"], ["mute", "16"]]);
  assert.equal(await page.evaluate(() => window.sent.value), "off");
  await page.evaluate(() => { window.rejectGain = true; });
  await channelSlider.fill("90");
  await channelGain.getByText(/Change could not be confirmed/).waitFor();
  assert.equal(await channelSlider.getAttribute("aria-valuetext"), "-59.5 dB");
  await page.evaluate(() => { window.rejectGain = false; window.mismatchGain = true; });
  await channelSlider.fill("90");
  await channelGain.getByText(/DSP reports/).waitFor();
  assert.equal(await channelSlider.getAttribute("aria-valuetext"), "-21.0 dB");
  await page.locator("#nav-eq").click();
  await page.getByText("Known bands only").waitFor();
  assert.equal(await page.locator(".eq-point:visible").count(),1);
  await page.locator(".eq-editor-controls").getByLabel("Frequency (Hz)", {exact:true}).fill("75000");
  page.once("dialog", dialog => dialog.dismiss());
  await page.locator("#nav-channel").click();
  assert.equal(await page.locator("#nav-eq").getAttribute("aria-current"), "page");
  assert.equal(await page.locator(".eq-band-list .draft").count(), 1);
  await page.setViewportSize({width:360,height:740});
  await openNavigation(page);
  await page.locator("#nav-inputs").click();
  page.once("dialog", dialog => dialog.dismiss());
  await page.locator('[data-channel-tab="InA"]').click();
  assert.ok(await page.locator("#navigation-drawer:modal").isVisible());
  assert.equal(await page.locator("#workspace-heading").innerText(), "Out1 · SUB_L");
  await page.keyboard.press("Escape");
  assert.equal(await page.locator(".eq-band-list .draft").count(), 1);
  await page.setViewportSize(desktopViewport);
  page.once("dialog", dialog => dialog.accept());
  await page.locator("#open-presets").click();
  await page.locator("#view-presets").waitFor();
  assert.equal(await page.locator(".view-tabs button[aria-current]").count(),0);
  assert.equal(await page.locator(".context-tabs:visible,#channel-tools:visible").count(),0);
  await page.getByRole("button",{name:"Read preset list"}).click();
  await page.waitForFunction(()=>document.querySelector("#presets-panel select")?.options.length===2);
  await page.locator("#active-device-trigger").click();
  await page.locator("#host-connection").getByLabel("Device",{exact:true}).selectOption("B");
  await page.getByRole("button",{name:"Select device"}).click();
  await page.waitForFunction(() => document.querySelector('[data-channel-tab="Out1"] .channel-tab-gain')?.textContent === "-7.0 dB");
  await page.getByRole("button", {name: "B", exact: true}).click();
  await page.getByRole("button",{name:"Manage devices"}).click();
  await page.getByRole("heading",{name:"Registry"}).waitFor();
});

test("shared dynamics opens the matching channel processor and honors USB write capabilities", async context => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  context.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 844, height: 390 }, hasTouch: true });
  page.setDefaultTimeout(4000);
  const adapter = `export function createHost() {
    const profile = new URLSearchParams(location.search);
    const classic = profile.has('classic'), editable = !profile.has('read-only');
    const firmware = classic ? 'DSP408 V0104' : 'FIR408 V0113P';
    const inputs = ['InA'], outputs = ['Out1','Out2'];
    const channels = [...inputs, ...outputs].map(id => ({id, name:id === 'InA' ? 'MAIN_L' : id, gain_db:0, delay_ms:0,
      phase:'normal', muted:false, level_db:-19, clip:false, limiter_active:false}));
    const scope = classic ? 'output' : 'input';
    const write = scope + '-compressor';
    const version = '15';
    const thresholds = {Out1:-8.5, Out2:-12, InA:-20};
    window.writes = [];
    const values = channel => ({channel, threshold_db:thresholds[channel], ratio:2, attack_ms:30,
      release_ms:300, hold_ms:75, knee_db:2, frequency_hz:1000, type:0});
    return {
      describe:() => ({connected:true, label:firmware, inputs, outputs, transports:['registered'], transport:'usb',
        target:{transport:'registered', id:'test'}, reads:['gates-json','limiters-json',scope+'-compressors-json'],
        readChannels:{'gates-json':inputs,'limiters-json':outputs,[scope+'-compressors-json']:classic ? outputs : inputs}}),
      listTargets:() => [{id:'test',label:'USB'}],
      request:(op, {method,body}) => {
        if (op==='meters') return {firmware, settings_version:version, meter_fresh:!window.staleSample,
          channels:channels.map(c=>({...c, editor_level_db:-26.5, limiter_active:c.id==='Out2'}))};
        if (op==='status') return {firmware,channels,settings_version:version};
        if (op==='capabilities') return {firmware,write_channels:{'--set-gain':inputs, '--set-mute':inputs, '--set-gate':editable ? inputs : [],
          '--set-limiter':editable ? outputs : [], ['--set-'+write]:editable ? (classic ? outputs : inputs) : []}};
        if (op==='gates-json') return {firmware,inputs:inputs.map(values),settings_version:version};
        if (op==='limiters-json') return {firmware,outputs:outputs.map(values),settings_version:version};
        if (op===scope+'-compressors-json') return {firmware,
          [classic?'outputs':'inputs']:(classic?outputs:inputs).map(values),settings_version:version};
        if (method==='POST' && editable && [write,'limiter','gate'].includes(op)) {
          window.writes.push({op, ...body});
          thresholds[body.channel] = Number(body.value);
          return {ok:true,outcome:'verified'};
        }
        throw Error('Unexpected operation: '+op);
      }
    };
  }`;
  await page.route("http://dynamics.test/**", async route => {
    const name = new URL(route.request().url()).pathname.slice(1) || "index.html";
    const body = name === "console-adapter.js" ? adapter : await fs.readFile(path.join(__dirname, "../web", name));
    await route.fulfill({ body, contentType: name.endsWith(".html") ? "text/html" :
      name.endsWith(".css") ? "text/css" : name.endsWith(".svg") ? "image/svg+xml" : "text/javascript" });
  });

  async function open(query, id) {
    await page.goto("http://dynamics.test/?host=desktop&" + query);
    await page.locator('#connection[data-state="online"]').waitFor();
    await selectChannel(page, id);
  }
  await open("lang=de", "InA");
  assert.ok(await page.locator("#firmware").isHidden());
  assert.equal(await page.locator("#active-device-trigger").innerText(), "FIR408 V0113P");
  const inputStrip = page.locator("#channel-controls .channel-strip");
  await inputStrip.getByRole("heading", { name: "MAIN_L", exact: true }).waitFor();
  await inputStrip.getByRole("slider").waitFor();
  await inputStrip.getByRole("button", { name: "Stummschalten", exact: true }).waitFor();
  await page.locator("#nav-common").click();
  await page.locator("#nav-limiter").click();
  await page.locator("#limiter-controls").getByRole("button", { name: "Out2", exact: true }).click();
  await page.locator('[data-channel-tab="Out2"][aria-current="page"]').waitFor();
  await page.locator('[data-processor="limiter"][aria-pressed="true"]').waitFor();
  await page.locator("#channel-limiter").waitFor();
  await page.locator("#nav-common").click();
  await page.locator('#nav-limiter[aria-current="page"]').waitFor();
  assert.equal(await page.locator("#nav-geq").isVisible(), false);
  await page.locator("#nav-inputs").click();
  const toolbar = page.locator(".processor-tabs");
  const compressor = toolbar.getByRole("button", { name: "Kompressor", exact: true });
  await compressor.click();
  const input = page.locator("#channel-input-compressor");
  await input.waitFor();
  assert.equal(await toolbar.locator('[data-processor="limiter"]').isVisible(), false);
  await input.getByLabel("Schwelle (dB)", { exact: true }).fill("-18");
  await input.getByLabel("Schwelle (dB)", { exact:true }).press("Enter");
  await input.getByText("Änderung bestätigt", { exact: true }).waitFor();
  assert.deepEqual(await page.evaluate(() => window.writes.map(({op,channel,value,settings_version}) =>
    [op, channel, value, settings_version])), [["input-compressor", "InA", "-18", "15"]]);

  await selectChannel(page, "Out2");
  await toolbar.getByRole("button", { name: "Limiter", exact: true }).click();
  const limiter = page.locator("#channel-limiter");
  await limiter.waitFor();
  assert.equal(await toolbar.locator('[data-processor="compressor"]').isVisible(), false);
  await limiter.locator('input[type="number"]:enabled').first().waitFor();
  await limiter.getByText("Limiter greift ein").waitFor();
  await page.evaluate(() => { window.staleSample = true; });
  await limiter.getByText("Limiter greift ein").waitFor({state:"hidden"});
  await page.evaluate(() => { window.staleSample = false; });
  const threshold = limiter.getByRole("slider");
  await threshold.waitFor();
  assert.equal(await threshold.getAttribute("max"), "20");
  assert.equal(await threshold.inputValue(), "-12");
  await selectChannel(page, "Out1");
  await page.waitForFunction(() => document.querySelector("#channel-limiter input[type=range]")?.value === "-8.5");
  assert.equal(await page.locator("#workspace-heading").innerText(), "Out1");
  assert.equal(await toolbar.locator('[data-processor="limiter"]').getAttribute("aria-pressed"), "true");
  await selectChannel(page, "Out2");
  await page.waitForFunction(() => document.querySelector("#channel-limiter input[type=range]")?.value === "-12");
  await threshold.fill("-16.5");
  assert.equal(await page.evaluate(() => window.writes.length), 1);
  await limiter.getByRole("button", { name:"Übernehmen" }).click();
  await limiter.getByText("Änderung bestätigt", {exact:true}).waitFor();
  assert.deepEqual(await page.evaluate(() => {
    const {value,arg1,arg2,arg3,arg4,channel,op}=window.writes.at(-1);
    return [op,channel,value,arg1,arg2,arg3,arg4];
  }), ["limiter","Out2","-16.5","2","30","300","2"]);

  await selectChannel(page, "InA");
  await toolbar.getByRole("button", { name:"Gate", exact:true }).click();
  const gate = page.locator("#channel-gate");
  const gateFader = gate.getByRole("slider");
  await gateFader.waitFor();
  assert.deepEqual(await gateFader.evaluate(f => [f.min, f.max, f.step]), ["-90","0","0.5"]);
  await gate.getByText("Eingangspegel · -26,5 dB").waitFor();
  await page.setViewportSize({width:360,height:720});
  assert.ok(await gate.evaluate(el => el.scrollWidth <= el.clientWidth));
  assert.ok(await gate.evaluate(el => {
    const name = el.querySelector(".strip-identity").getBoundingClientRect();
    const reading = el.querySelector(".processor-reading").getBoundingClientRect();
    return reading.top >= name.bottom;
  }), "The mobile input level has its own row below the channel name");
  const lane = gate.locator(".strip-fader-lane");
  assert.equal(await lane.evaluate(el => getComputedStyle(el).touchAction), "pan-y pinch-zoom");
  await page.setViewportSize({width:360,height:430});
  await lane.evaluate(el => el.scrollIntoView({block:"center"}));
  const box = await lane.boundingBox();
  const top = await page.evaluate(() => scrollY);
  await swipe(page, {x:box.x + box.width / 2, y:box.y + box.height / 2}, 0, 68);
  await page.waitForFunction(y => scrollY < y - 15, top);
  assert.equal(await page.evaluate(() => window.writes.length), 2);
  await gateFader.fill("-43.5");
  await gate.getByText("Änderung bestätigt", {exact:true}).waitFor();
  assert.deepEqual(await page.evaluate(() => {
    const {op,channel,value,arg1,arg2,arg3}=window.writes.at(-1);
    return [op,channel,value,arg1,arg2,arg3];
  }), ["gate","InA","-43.5","30","300","75"]);
  assert.equal(await page.evaluate(() => window.writes.length), 3);
  const exactThreshold = gate.getByRole("spinbutton", {name:"Schwelle (dB)"});
  assert.equal(await exactThreshold.inputValue(), "-43.5");
  await exactThreshold.fill("-42.74");
  assert.equal(await gateFader.inputValue(), "-42.5");
  await exactThreshold.press("Enter");
  await gate.getByText("Änderung bestätigt", {exact:true}).waitFor();
  assert.equal(await page.evaluate(() => window.writes.at(-1).value), "-42.5");
  assert.equal(await exactThreshold.inputValue(), "-42.5");
  await open("lang=en&classic", "Out2");
  await toolbar.getByRole("button", { name:"Limiter", exact:true }).click();
  await limiter.getByRole("slider").waitFor();
  assert.equal(await limiter.getByRole("combobox").count(), 0);
  await limiter.getByRole("slider").fill("-7.5");
  await limiter.getByRole("button", {name:"Apply", exact:true}).click();
  await limiter.getByText("Change confirmed", {exact:true}).waitFor();
  assert.deepEqual(await page.evaluate(() => {
    const {value,arg1,arg2,arg3,arg4} = window.writes[0];
    return [value,arg1,arg2,arg3,arg4 ?? null];
  }), ["-7.5","30","300","2",null]);


  await open("lang=en&classic&read-only", "Out2");
  await toolbar.getByRole("button", { name: "Compressor", exact: true }).click();
  const output = page.locator("#channel-output-compressor");
  await output.getByText("Read-only over this USB connection", { exact: true }).waitFor();
  assert.equal(await output.locator("form").count(), 0);
  assert.deepEqual(await page.evaluate(() => window.writes), []);
});

test("FIR408 crossover compares outputs and switches the selected signal path", async context => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  context.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 844, height: 390 }, hasTouch: true });
  page.setDefaultTimeout(4000);
  const adapter = `export function createHost() {
    const firmware = 'FIR408 V0113P', inputs = ['InA'], outputs = ['Out1', 'Out2'];
    const channels = [...inputs, ...outputs].map(id => ({id, name:id, gain_db:0, phase:'normal', delay_ms:0,
      muted:false, level_db:-19, clip:false, limiter_active:false}));
    const modes = {Out1:'iir', Out2:'fir'};
    let revision = 15, highPass = 100;
    const link = channel => ({channel, state:'independent', owner:null, members:[]});
    const crossover = channel => ({channel, hp:{frequency_hz:channel==='Out1'?highPass:100, mode:'lr24'},
      lp:{frequency_hz:3000, mode:'lr24', writable:false}});
    window.writes = []; window.linkReads = 0;
    return {
      describe:() => ({connected:true, label:firmware, inputs, outputs, transports:['registered'], transport:'usb',
        target:{transport:'registered', id:'test'}, reads:['matrix-json','crossovers-json','links-json','fir-mode-json','fir-json','presets-json','clip']}),
      listTargets:() => [{id:'test',label:'USB'}],
      request:(op, {method,body,query}) => {
        if (method==='POST') {
          if (body.channel!=='Out1'||body.settings_version!==String(revision)) throw Error('Outdated write');
          window.writes.push(body);
          if (op==='fir-mode') modes[body.channel] = body.value;
          else if (op==='crossover' && body.value==='hp') highPass = body.arg1==='220' ? 217.64 : Number(body.arg1);
          else throw Error('Unexpected write');
          revision++;
          return {ok:true,outcome:'verified', ...(op==='crossover' ? {readback:crossover(body.channel)} : {})};
        }
        const snapshot = {firmware, settings_version:String(revision)};
        if (op==='status'||op==='meters') return {...snapshot, channels};
        if (op==='clip') return {text:'Out1 clip 0\\n'};
        if (op==='capabilities') return {firmware, write_channels:{'--set-gain':[], '--set-mute':[],
          '--set-crossover':['Out1'], '--set-fir-mode':['Out1'], '--set-fir-generator':[]}};
        if (op==='links-json') { window.linkReads++; return {...snapshot, inputs:inputs.map(link), outputs:outputs.map(link)}; }
        if (op==='crossovers-json') {
          const rows=outputs.map(link);
          if (location.search.includes('ambiguous')) rows.push({channel:'Out1',state:'linked',owner:'Out1',members:outputs});
          return {...snapshot, outputs:outputs.map(crossover), output_links:rows};
        }
        if (op==='fir-mode-json') {
          if (location.search.includes('missingmode') && query.channel==='Out1') throw Error('Unavailable signal path');
          return {...snapshot, channel:query.channel, mode:modes[query.channel]};
        }
        if (op==='fir-json') return {...snapshot, outputs:outputs.map(channel => ({channel, type:'lowpass',
          window:'hamming', hp_hz:100, lp_hz:3000, taps:512}))};
        throw Error('Unexpected read: '+op);
      }
    };
  }`;
  await page.route("http://crossover.test/**", async route => {
    const name = new URL(route.request().url()).pathname.slice(1) || "index.html";
    const body = name === "console-adapter.js" ? adapter : await fs.readFile(path.join(__dirname, "../web", name));
    await route.fulfill({body, contentType:name.endsWith(".html") ? "text/html" :
      name.endsWith(".css") ? "text/css" : "text/javascript"});
  });
  await page.goto("http://crossover.test/?host=desktop&lang=de");
  await page.locator('#connection[data-state="online"]').waitFor();
  await page.setViewportSize({width:375, height:700});
  await openNavigation(page);
  const navigation = page.locator("#navigation-drawer");
  await navigation.getByRole("button", {name:"Geräteeinstellungen", exact:true}).waitFor();
  assert.ok(await navigation.evaluate(node => node.scrollWidth <= node.clientWidth));
  await page.setViewportSize({width:844, height:390});
  await page.locator("#nav-outputs").click();
  await page.locator("#nav-crossover").click();
  await page.locator(".crossover-row").last().waitFor();
  assert.equal(await page.locator(".crossover-row").count(), 2);
  const output = page.locator("#crossover-editor-Out1");
  const mode = output.getByLabel("FIR/IIR-Modus", { exact: true });
  await mode.waitFor();
  assert.equal(await mode.inputValue(), "iir");
  const frequency = output.getByRole("spinbutton", { name: "Frequenz (Hz)" });
  await frequency.waitFor();
  assert.equal(await frequency.count(), 1);
  const plot = output.getByRole("img", { name: /IIR-Frequenzgang/ });
  await plot.waitFor();
  const confirmedCurve = await plot.evaluate(canvas => canvas.toDataURL());
  const handle = output.getByRole("button", { name: /Hochpass-Grenzfrequenz/ });
  const original = await frequency.inputValue();
  await page.setViewportSize({ width: 375, height: 640 });
  await handle.evaluate(node => node.scrollIntoView({ block: "center" }));
  const touchBox = await handle.boundingBox();
  const touchGrip = { x: touchBox.x + touchBox.width / 2, y: touchBox.y + touchBox.height / 2 };
  assert.equal(await page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.dataset.pass, touchGrip), "hp");
  const initialScroll = await page.evaluate(() => scrollY);
  await page.evaluate(() => document.addEventListener("scrollend", () => { window.cutoffScrollDone = true; }, {once:true}));
  await swipe(page, touchGrip, 2, -100);
  await page.waitForFunction(start => window.cutoffScrollDone && scrollY > start + 35, initialScroll, { timeout: 1500 });
  assert.equal(await frequency.inputValue(), original, "vertical touch scroll preserves the cutoff");
  await handle.evaluate(node => node.scrollIntoView({ block: "center" }));
  const shifted = await handle.boundingBox();
  await swipe(page, { x: shifted.x + shifted.width / 2, y: shifted.y + shifted.height / 2 }, 30, 0);
  assert.ok(Number(await frequency.inputValue()) > Number(original), "horizontal touch still adjusts the cutoff");
  await frequency.fill(original);
  await page.setViewportSize({ width: 844, height: 390 });
  await handle.scrollIntoViewIfNeeded();
  const point = await handle.boundingBox();
  const grip = { x:point.x + point.width * 0.75, y:point.y + point.height / 2 };
  await page.mouse.move(grip.x, grip.y);
  await page.mouse.down();
  await page.mouse.move(grip.x, grip.y + 8, { steps: 3 });
  await page.mouse.up();
  assert.equal(await frequency.inputValue(), original, "vertical motion preserves the confirmed cutoff");
  assert.equal(await output.getByRole("button", { name: "Hochpass übernehmen" }).isDisabled(), true);
  await frequency.fill("1000");  // DSP selector 170
  await handle.press("ArrowRight");
  assert.equal(Number(await frequency.inputValue()), 1023.37);
  await handle.press("ArrowLeft");
  assert.equal(Number(await frequency.inputValue()), 1000);
  await frequency.fill("20158.74");  // selector 300
  await handle.press("ArrowRight");
  assert.equal(Number(await frequency.inputValue()), 20158.74);
  assert.equal(await frequency.evaluate(field => field.checkValidity()), true);
  await frequency.fill("19.686266");  // selector 0
  await handle.press("ArrowLeft");
  assert.equal(Number(await frequency.inputValue()), 19.686266);
  const typed = "999.123456";
  await frequency.fill(typed);
  await handle.scrollIntoViewIfNeeded();
  const resetPoint = await handle.boundingBox();
  const center = { x:resetPoint.x + resetPoint.width / 2, y:resetPoint.y + resetPoint.height / 2 };
  await page.mouse.move(center.x, center.y);
  await page.mouse.down();
  await page.mouse.move(center.x + 24, center.y, { steps: 4 });
  assert.ok(Number(await frequency.inputValue()) > Number(typed));
  await page.mouse.move(center.x, center.y);
  await page.mouse.up();
  assert.equal(await frequency.inputValue(), typed, "returning the handle restores the exact cutoff draft");
  assert.equal(await output.getByRole("button", { name: /Tiefpass-Grenzfrequenz/ }).count(), 0);
  await frequency.fill("220");
  assert.notEqual(await plot.evaluate(canvas => canvas.toDataURL()), confirmedCurve);
  assert.deepEqual(await page.evaluate(() => window.writes), []);
  await output.getByRole("button", { name: "Hochpass übernehmen" }).click();
  await output.getByText("Änderung bestätigt", { exact: true }).waitFor();
  assert.equal(await frequency.inputValue(), "217.64");
  assert.equal(await page.evaluate(() => window.linkReads), 0, "use the link membership reviewed with the filters");
  await handle.waitFor();
  const generatorToggle = output.getByRole("button", { name: "FIR-Generator", exact: true });
  await generatorToggle.click();
  await output.getByRole("heading", { name: "FIR-Generator" }).waitFor();
  assert.equal(await mode.inputValue(), "iir");
  await generatorToggle.click();
  await mode.selectOption("fir");
  assert.equal(await page.evaluate(() => window.writes.length), 1);
  const modeForm = output.locator('form[data-op="fir-mode"]');
  await modeForm.getByRole("button", { name: "Übernehmen" }).click();
  await modeForm.getByText("Änderung bestätigt", { exact: true }).waitFor();
  assert.deepEqual(await page.evaluate(() => window.writes), [
    { channel:"Out1", value:"hp", arg1:"220", arg2:"lr24", settings_version:"15", readback:"1" },
    { channel:"Out1", value:"fir", settings_version:"16" },
  ]);
  assert.equal(await output.locator(".crossover-passes").isVisible(), false);
  assert.equal(await plot.count(), 0);
  await output.getByRole("heading", { name: "FIR-Generator" }).waitFor();
  await output.getByRole("button", { name: "FIR-Generator lesen" }).click();
  await output.getByText("Hamming", { exact: true }).waitFor();
  await output.getByRole("img", { name: /FIR-Grenzfrequenzen/ }).waitFor();
  await page.locator('.crossover-row[aria-controls="crossover-editor-Out2"]').click();
  const second = page.locator("#crossover-editor-Out2");
  await second.getByRole("heading", { name: "FIR-Generator" }).waitFor();
  assert.equal(await second.locator('form[data-op="fir-mode"]').count(), 0);
  await page.locator("#nav-channel").click();
  await page.locator('[data-channel-tab="Out2"][aria-current="page"]').waitFor();
  await page.locator("#nav-crossover").click();
  await second.waitFor();

  await page.goto("http://crossover.test/?host=desktop&lang=en");
  await page.locator('#connection[data-state="online"]').waitFor();
  await page.locator("#nav-outputs").click();
  await page.locator("#nav-crossover").click();
  const first = page.locator("#crossover-editor-Out1");
  await first.getByLabel("Cutoff (Hz)").fill("120");
  await first.getByRole("button", {name:"Apply high-pass"}).click();
  await first.getByText(/The response did not confirm the requested crossover/).waitFor();
  assert.equal(await page.evaluate(() => window.writes.length), 1);

  await page.goto("http://crossover.test/?host=desktop&lang=en&ambiguous");
  await page.locator('#connection[data-state="online"]').waitFor();
  await page.locator("#nav-outputs").click();
  await page.locator("#nav-crossover").click();
  await first.getByText(/Channel link unknown/).waitFor();
  assert.equal(await first.getByRole("button", {name:"Apply high-pass"}).count(), 0);

  await page.goto("http://crossover.test/?host=desktop&lang=en&missingmode");
  await page.locator('#connection[data-state="online"]').waitFor();
  await page.locator("#nav-outputs").click();
  await page.locator("#nav-crossover").click();
  await first.getByText(/Unavailable signal path/).waitFor();
  const editable = first.getByLabel("Cutoff (Hz)");
  if (await editable.isEnabled()) await editable.fill("120");
  assert.equal(await first.getByRole("button", {name:"Apply high-pass"}).isDisabled(), true);
  assert.deepEqual(await page.evaluate(() => window.writes), []);
});

test("a link-only C50 session can return from device settings and keeps the read-only login path", async context => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  context.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(4000);
  const writes = [];
  await page.route("https://router.test:8443/**", handle);
  await page.route("http://router.test:8080/**", handle);
  async function handle(route) {
    const url = new URL(route.request().url());
    if (route.request().method() !== "GET") writes.push(url.pathname);
    const file = url.pathname.slice(1) || "index.html";
    if (file.endsWith(".js") || file.endsWith(".css") || file === "index.html") {
      let body = await fs.readFile(path.join(__dirname, "../web", file), "utf8");
      if (file === "index.html") body = body.replace("<body>", '<body data-live-console="true" data-live-metering="true" data-live-edit-port="8443">');
      return route.fulfill({ body, contentType: file.endsWith(".js") ? "text/javascript" : file.endsWith(".css") ? "text/css" : "text/html" });
    }
    await route.fulfill({ json: { status:null, state:"syncing", recorded_at:null } });
  }
  await page.goto("https://router.test:8443/?lang=de");
  const links = page.locator("#nav-links-only");
  await links.waitFor();
  await page.locator("#view-channel").waitFor();
  await page.locator("#nav-diagnostics").click();
  await page.locator("#view-diagnostics").waitFor();
  await links.click();
  await page.locator("#view-channel").waitFor();
  assert.equal(await page.locator(".view-tabs").isVisible(), false);
  await page.goto("http://router.test:8080/?lang=de");
  await page.locator("#live-edit-login").waitFor();
  await page.waitForFunction(() => document.querySelector("#view-overview").hidden);
  assert.equal(await links.isVisible(), false);
  assert.equal(await page.locator("#channel-tools").isVisible(), false);
  assert.deepEqual(writes, []);
});
