const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const { chromium } = require("playwright-core");
const { navigate, selectChannel } = require("./console-navigation.js");

const adapter = `export function createHost() {
  const params = new URLSearchParams(location.search);
  const firmware = params.has("classic") ? "DSP408 V0104" : "FIR408 V0113P";
  const inputs = ["InA","InB"], outputs = ["Out1","Out8"];
  const channels = [...inputs,...outputs].map(id => ({id,name:id,gain_db:0,phase:"normal",delay_ms:0,muted:false,level_db:-40,clip:false}));
  window.sent = [];
  return {
    describe: () => ({connected:!params.has("offline"), label:firmware, transports:["tcp"], inputs,outputs,
      reads:["status","meters","capabilities","fir-file-name"],writes:["fir-upload"]}),
    request: async (op,{method,body,query}) => {
      if (method === "POST") {
        window.sent.push({op,query,text:await body.text()});
        return {ok:true};
      }
      if (op === "capabilities") return {firmware,write_channels:{"--set-gain":[],"--set-mute":[]},
        fir_import_channels:firmware.startsWith("FIR") ? ["Out8"] : []};
      if (op === "status" || op === "meters") return {firmware,channels,settings_version:"17"};
      if (op === "fir-file-name") return {channel:query.channel,name:""};
      throw Error(op);
    }
  };
}`;

async function open(t, query) {
  const browser = await chromium.launch({executablePath:process.env.CHROMIUM_PATH});
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(4000);
  await page.route("http://painter.test/**", async route => {
    const file = new URL(route.request().url()).pathname.slice(1) || "index.html";
    const body = file === "console-adapter.js" ? adapter : await fs.readFile(path.join(__dirname, "../web", file));
    await route.fulfill({body,contentType:file.endsWith(".html")?"text/html":file.endsWith(".css")?"text/css":file.endsWith(".svg")?"image/svg+xml":"text/javascript"});
  });
  await page.goto("http://painter.test/?host=desktop&lang=en&" + query);
  return page;
}

test("the offline painter opens with no DSP and on profiles without a FIR signal path", async t => {
  const page = await open(t, "offline");
  await page.locator("#host-connect").waitFor();
  const tools = page.getByRole("region", {name:"Tools", exact:true});
  const offlinePainter = tools.getByRole("button", {name:"FIR Painter", exact:true});
  await offlinePainter.click();
  await page.locator("dialog.fir-painter[open]").waitFor();
  assert.equal(await page.getByRole("button", {name:"Prepare channel transfer"}).count(),0);
  assert.deepEqual(await page.evaluate(() => window.sent), []);
  await page.goto("http://painter.test/?host=desktop&lang=en&classic");
  await page.locator("#nav-inputs").click();
  await page.locator("#channel-controls .channel-basic-fields").waitFor();
  assert.equal(await page.getByRole("region", {name:"FIR", exact:true}).count(), 0);
  assert.ok(await tools.isHidden());
  assert.equal(await page.getByRole("button", {name:/FIR Painter/i}).count(), 0);
  await page.setViewportSize({width:390,height:844});
  await navigate(page, "#nav-diagnostics");
  await offlinePainter.click();
  await page.getByRole("dialog", {name:"FIR Painter", exact:true}).waitFor();
  assert.equal(await page.getByRole("button", {name:"Prepare channel transfer"}).count(),0);
  await page.goto("http://painter.test/?host=desktop&lang=de&offline#fir-painter");
  await page.getByRole("dialog", {name:"FIR-Painter", exact:true}).waitFor();
  await page.goto("http://painter.test/?host=desktop&lang=de");
  await selectChannel(page, "Out8");
  const fir = page.getByRole("region", {name:"FIR", exact:true});
  await fir.getByRole("button", {name:"Filter zeichnen"}).waitFor();
  await fir.getByRole("button", {name:"Datei importieren"}).click();
  await fir.getByLabel("FIR-Datei", {exact:true}).waitFor();
});

test("a design is staged on the reviewed FIR channel, and only confirmation submits the 512 taps", async t => {
  const page = await open(t, "");
  await page.locator("#nav-outputs").click();
  const fir = page.getByRole("region",{name:"FIR", exact:true});
  const launch = fir.getByRole("button",{name:"Draw filter"});
  const importFile = fir.getByRole("button",{name:"Import file", exact:true});
  await launch.waitFor();
  assert.ok(await importFile.isHidden());
  await launch.click();
  const dlg = page.locator("dialog.fir-painter[open]");
  await dlg.waitFor();
  assert.equal(await dlg.getByRole("button", {name:"Prepare channel transfer"}).count(),0);
  await page.keyboard.press("Escape");
  await page.locator('[data-channel-tab="Out8"]').click();
  const submit = page.locator("#channel-controls form").getByRole("button",{name:"Import FIR file"});
  await importFile.waitFor();
  assert.ok(await submit.isHidden());
  await importFile.click();
  const file = fir.getByLabel("FIR file", {exact:true});
  await file.setInputFiles({name:"short.txt", mimeType:"text/plain", buffer:Buffer.from("1\n0\n")});
  await fir.getByText(/Expected 512 FIR coefficients/).waitFor();
  assert.ok(await submit.isDisabled());
  await file.setInputFiles({name:"impulse.txt", mimeType:"text/plain", buffer:Buffer.from("1\n" + "0\n".repeat(511))});
  await fir.getByText("“impulse.txt” · 512 FIR coefficients").waitFor();
  assert.ok(await submit.isEnabled());
  assert.deepEqual(await page.evaluate(() => window.sent),[]);
  await importFile.click();
  await launch.click();
  await dlg.getByRole("button",{name:"Prepare channel transfer"}).click();
  await dlg.waitFor({state:"hidden"});
  await page.waitForFunction(() => !document.querySelector('.channel-fir-file button[type=submit]').disabled);
  assert.deepEqual(await page.evaluate(() => window.sent),[]);
  page.once("dialog",dialog => dialog.dismiss());
  await submit.click();
  assert.deepEqual(await page.evaluate(() => window.sent),[]);
  page.once("dialog",dialog => dialog.accept());
  await submit.click();
  await page.getByText(/Out8 · 512 FIR coefficients read back and verified/).waitFor();
  const [sent] = await page.evaluate(() => window.sent);
  assert.equal(sent.op,"fir-upload");
  assert.equal(sent.query.channel,"Out8");
  assert.equal(sent.query.settings_version,"17");
  assert.equal(sent.text.trim().split(/\s+/).length,512);
});

test("C50 offers drawing on HTTP and invalidates a prepared upload when the HTTPS snapshot changes", async t => {
  const browser = await chromium.launch({executablePath:process.env.CHROMIUM_PATH});
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(6000);
  const firmware = "FIR408 V0113P", recorded_at = new Date().toISOString();
  const channels = ["InA","InB","InC","InD",...Array.from({length:8},(_,i)=>"Out"+(i+1))]
    .map(id=>({id,name:id,gain_db:0,muted:false,phase:"normal",delay_ms:0,level_db:-30,clip:false,limiter_active:false}));
  const status = {firmware,channels,recorded_at};
  const posts = [];
  let revision = "1";
  await page.route(/https?:\/\/painter-c50\.test:\d+\//, async route => {
    const req = route.request(), url = new URL(req.url());
    const file = url.pathname.slice(1) || "index.html";
    if (file.startsWith("cgi-bin/")) {
      const op = file.split("/").pop();
      if (req.method() === "POST") {
        posts.push({op,text:req.postData(),query:Object.fromEntries(url.searchParams),mime:req.headers()["content-type"]});
        return route.fulfill({json:{ok:true}});
      }
      const payload = op === "cached-status" ? {state:"ready",status,recorded_at,settings_version:revision}
        : op === "capabilities" ? {firmware,write_channels:{"--set-mute":[],"--set-gain":[]},fir_import_channels:["InA","InB","Out8"]}
        : status;
      return route.fulfill({json:payload});
    }
    if (file === "initial-status.json") return route.fulfill({json:status});
    let body = await fs.readFile(path.join(__dirname,"../web",file));
    if (file === "index.html") body = body.toString().replace("<body>",'<body data-live-console="true" data-live-metering="true" data-live-edit-port="8443">');
    return route.fulfill({body,contentType:file.endsWith(".html")?"text/html":file.endsWith(".css")?"text/css":file.endsWith(".svg")?"image/svg+xml":"text/javascript"});
  });
  async function channel(protocol,port) {
    await page.goto(protocol+"://painter-c50.test:"+port+"/?lang=en");
    await page.locator('#connection[data-state="online"]').waitFor();
    await page.locator("#nav-inputs").click();
    await page.getByRole("button",{name:"Draw filter"}).click();
    await page.locator("dialog.fir-painter[open]").waitFor();
  }
  const prepare = page.getByRole("button",{name:"Prepare channel transfer"});
  await channel("http",8080);
  assert.equal(await prepare.count(),0);
  await channel("https",8443);
  await prepare.click();
  const submit = page.locator(".channel-fir-file button[type=submit]");
  await page.locator("dialog.fir-painter[open]").waitFor({state:"hidden"});
  assert.ok(await submit.isEnabled());
  revision = "2";
  await page.getByText("DSP settings changed · Review the current settings and select the FIR file again").waitFor();
  assert.ok(await submit.isDisabled());
  assert.deepEqual(posts,[]);
  await page.getByRole("button",{name:"Draw filter"}).click();
  await prepare.click();
  page.once("dialog", dialog => dialog.accept());
  await submit.click();
  await page.getByText(/InA · 512 FIR coefficients read back and verified/).waitFor();
  assert.equal(posts.length,1);
  assert.deepEqual([posts[0].op, posts[0].query.channel, posts[0].query.settings_version, posts[0].mime],
    ["fir-upload","InA","2","text/plain"]);
  assert.equal(posts[0].text.trim().split(/\s+/).length,512);
});
