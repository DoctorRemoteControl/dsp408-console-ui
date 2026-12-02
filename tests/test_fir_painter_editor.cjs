// Optional browser regressions. Requires playwright-core and CHROMIUM_PATH.
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const test = require("node:test");
const { chromium } = require("playwright-core");
const { swipe } = require("./touch-swipe.js");

async function editorPage(context, options = {}, autoOpen = false) {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  context.after(() => browser.close());
  const page = await browser.newPage(options);
  page.setDefaultTimeout(5000);
  await page.route("http://fir.test/**", async route => {
    const name = path.basename(new URL(route.request().url()).pathname);
    if (!name) return route.fulfill({ contentType: "text/html", body: `
      <meta name="viewport" content="width=device-width,initial-scale=1">
      <link rel="stylesheet" href="theme.css"><link rel="stylesheet" href="style.css"><link rel="stylesheet" href="control-icons.css">
      <link rel="stylesheet" href="fir-painter.css">
      <div id="workspace-levels"><div id="level-leds" class="level-leds"><span>In</span><span>Out</span></div></div>
      <button id="open">Open editor</button>
      <script>
        window.files = []; window.channel = "Out8";
        openEditor = async () => {
          try {
            const { openFirPainter } = await import("./fir-painter.js");
            openFirPainter({channel, prepareUpload: channel ? async file => {
              files.push(await file.text());
              return window.accept;
            } : undefined});
          } catch (error) { window.editorError = error.message; }
          console.info("FIR editor initialized");
        };
        document.querySelector("#open").onclick = openEditor;
        if (${autoOpen}) {
          const nativeFullscreen = document.documentElement.requestFullscreen;
          window.fullscreenCalls = 0;
          document.documentElement.requestFullscreen = function (...args) {
            window.fullscreenCalls++;
            return nativeFullscreen.apply(this, args);
          };
          openEditor();
        }
      </script>` });
    try {
      const body = await fs.readFile(path.join(__dirname, "../web", name));
      await route.fulfill({ body, contentType: name.endsWith(".css") ? "text/css" :
        name.endsWith(".svg") ? "image/svg+xml" : "text/javascript" });
    } catch { await route.fulfill({ status: 404, body: "Missing browser module" }); }
  });
  const initialized = page.waitForEvent("console", { predicate: message => message.text() === "FIR editor initialized" });
  await page.goto("http://fir.test/?lang=" + (options.locale ?? "en").slice(0, 2));
  if (!autoOpen) await page.locator("#open").click();
  await initialized;
  assert.equal(await page.evaluate(() => window.editorError), undefined, "FIR editor opens");
  return page;
}

test("painting, numeric editing and keyboard editing share the selected point and retain each channel draft", async context => {
  const page = await editorPage(context);
  const dialog = page.locator("dialog.fir-painter");
  const points = dialog.locator(".fir-painter-point");
  const initial = await points.count();
  const gain = dialog.locator('[name="fir-db"]');
  const calculated = dialog.locator('[data-curve="calculated"]');
  const flat = await calculated.getAttribute("d");
  await dialog.getByRole("button", {name: "Add point"}).click();
  assert.equal(await points.count(), initial + 1);
  await gain.fill("-9");
  await gain.press("Tab");
  await page.waitForFunction(original => document.querySelector('[data-curve="calculated"]').getAttribute("d") !== original, flat);
  const marker = await points.first().boundingBox();
  await page.mouse.move(marker.x + marker.width / 2, marker.y + marker.height / 2);
  await page.mouse.down();
  await page.mouse.move(marker.x + marker.width / 2 + 7, marker.y + marker.height / 2 + 20, {steps: 3});
  await page.mouse.up();
  const dragged = Number(await gain.inputValue());
  assert(dragged < 0);
  await dialog.locator('.fir-painter-point[aria-pressed="true"]').press("ArrowUp");
  const changed = Number(await gain.inputValue());
  assert(changed > dragged);
  await dialog.getByRole("button", {name: "Remove point"}).click();
  assert.equal(await points.count(), initial);
  await gain.fill("-7");
  await gain.press("Tab");
  await dialog.getByRole("button", {name: "Close", exact: true}).click();
  await page.evaluate(() => { window.channel = null; });
  await page.locator("#open").click();
  assert.equal(await gain.inputValue(), "0");
  assert.equal(await dialog.getByRole("button", {name: "Prepare channel transfer"}).count(), 0);
  await dialog.getByRole("button", {name: "Close", exact: true}).click();
  await page.evaluate(() => { window.channel = "Out8"; });
  await page.locator("#open").click();
  assert.equal(await gain.inputValue(), "-7");
  assert.deepEqual(await page.evaluate(() => window.files), []);
});

test("FIR graph background scrolls on a phone while taps and point drags edit the response", async context => {
  const page = await editorPage(context, { viewport: { width: 390, height: 540 }, hasTouch: true, isMobile: true });
  const layout = page.locator(".fir-painter-layout");
  const graph = page.locator(".fir-painter-graph");
  const points = graph.locator(".fir-painter-point");
  const initial = await points.count();
  const { x, y, width, height } = await graph.boundingBox();
  const blank = { x: x + width / 2, y: y + height * .75 };
  assert(await layout.evaluate(node => node.scrollHeight > node.clientHeight + 80));
  await layout.evaluate(node => node.addEventListener("scrollend", () => { window.firScrollEnded = true; }, { once: true }));
  await swipe(page, blank, 0, -100);
  await page.waitForFunction(() => document.querySelector(".fir-painter-layout").scrollTop > 40, null, { timeout: 1500 });
  assert.equal(await points.count(), initial, "scrolling on the graph does not add a point");

  await page.waitForFunction(() => window.firScrollEnded);
  await layout.evaluate(node => { node.scrollTop = 0; });
  await page.touchscreen.tap(blank.x, blank.y);
  assert.equal(await points.count(), initial + 1);
  const marker = graph.locator('.fir-painter-point[aria-pressed="true"]');
  await page.waitForFunction(() => {
    const node = document.querySelector('.fir-painter-point[aria-pressed="true"]');
    const rect = node?.getBoundingClientRect();
    return rect && node.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
  });
  const old = await marker.getAttribute("aria-label");
  const grip = await marker.boundingBox();
  const start = { x: grip.x + grip.width / 2, y: grip.y + grip.height / 2 };
  assert(await marker.evaluate((node, { x, y }) => node.contains(document.elementFromPoint(x, y)), start));
  await swipe(page, start, 20, -40);
  assert.notEqual(await marker.getAttribute("aria-label"), old, "a gesture starting on a point edits it");
  assert.equal(await layout.evaluate(node => node.scrollTop), 0);
});

test("import keeps independent reference bytes and measurement while exporting and preparing only the design", async context => {
  const page = await editorPage(context);
  const dialog = page.locator("dialog.fir-painter");
  await dialog.locator("details summary").click();
  const original = ["0.5", ...Array(511).fill("0")].join("\r\n") + "\r\n";
  const reference = dialog.locator('[name="fir-reference"]');
  await reference.setInputFiles({ name: "original.txt", mimeType: "text/plain", buffer: Buffer.from(original) });
  const originalButton = dialog.getByRole("button", {name: "Export original TXT"});
  await originalButton.waitFor();
  await page.waitForFunction(() => document.querySelector('[data-curve="reference"]').getAttribute("d")?.length > 10);
  const referencePath = await dialog.locator('[data-curve="reference"]').getAttribute("d");
  assert(referencePath?.length > 10);
  await reference.setInputFiles({ name: "broken.txt", mimeType: "text/plain", buffer: Buffer.from("oops") });
  await dialog.getByRole("status").filter({hasText: /broken.txt/}).waitFor();
  assert.equal(await dialog.locator('[data-curve="reference"]').getAttribute("d"), referencePath);
  await dialog.locator('[name="fir-measurement"]').setInputFiles({name:"spl.response.csv", mimeType:"text/csv",
    buffer:Buffer.from("frequency_hz,measured_db,target_db,correction_db,final_fir_gain_db\n40,82,0,-1,0\n1000,91,0,-2,0\n10000,85,0,-3,0\n")});
  await page.waitForFunction(() => document.querySelector('[data-curve="predicted"]')?.getAttribute("d")?.length > 10);
  const predicted = await dialog.locator('[data-curve="predicted"]').getAttribute("d");
  await dialog.locator('[name="fir-db"]').fill("-10");
  await dialog.locator('[name="fir-db"]').press("Tab");
  await page.waitForFunction(old => document.querySelector('[data-curve="predicted"]').getAttribute("d") !== old, predicted);
  async function download(button) {
    const [file] = await Promise.all([page.waitForEvent("download"), button.click()]);
    return fs.readFile(await file.path(), "utf8");
  }
  assert.equal(await download(originalButton), original);
  const designed = await download(dialog.getByRole("button", {name: "Export design TXT"}));
  assert.equal(designed.trim().split(/\s+/).length, 512);
  assert.notEqual(designed, original);
  assert.deepEqual(await page.evaluate(() => window.files), []);
  await page.evaluate(() => { window.accept = false; });
  const prepare = dialog.getByRole("button", {name: "Prepare channel transfer"});
  await prepare.click();
  await dialog.getByRole("status").filter({hasText: /unavailable for transfer/}).waitFor();
  assert(await dialog.isVisible());
  await page.evaluate(() => { window.accept = true; });
  await prepare.click();
  await dialog.waitFor({state:"detached"});
  assert.deepEqual(await page.evaluate(() => window.files), [designed, designed]);
});

test("landscape phones give the graph the screen and keep point and file tools one tap away", async context => {
  const page = await editorPage(context, {viewport:{width:480, height:280}, hasTouch:true, isMobile:true, locale:"de-DE"});
  const dialog = page.locator("dialog.fir-painter");
  const graph = dialog.locator(".fir-painter-graph");
  const controls = dialog.locator(".fir-painter-controls");
  const curve = dialog.getByRole("button", {name:"Kurven", exact:true});
  const tools = dialog.getByRole("button", {name:"Werkzeuge", exact:true});
  const close = dialog.getByRole("button", {name:"Schließen", exact:true});
  for (const viewport of [{width:480,height:280}, {width:667,height:375}]) {
    await page.setViewportSize(viewport);
    const bounds = await graph.boundingBox();
    assert(bounds.width >= viewport.width * .96 && bounds.height >= viewport.height * .67,
      "the editable response fills the available phone screen");
    assert.equal(await controls.isVisible(), false);
    const headerEnd = await close.boundingBox();
    assert(headerEnd.x + headerEnd.width <= viewport.width);
    assert(await dialog.locator("header h2").evaluate(title => title.scrollWidth <= title.clientWidth),
      "the current channel stays readable even on narrow phones");
  }
  assert.equal(await dialog.locator("#level-leds").isVisible(), false);
  const before = await dialog.locator(".fir-painter-point").count();
  const bounds = await graph.boundingBox();
  await page.touchscreen.tap(bounds.x + bounds.width * .5, bounds.y + bounds.height * .75);
  assert.equal(await dialog.locator(".fir-painter-point").count(), before + 1);
  await tools.tap();
  assert.equal(await graph.isVisible(), false);
  const gain = dialog.locator('[name="fir-db"]');
  await gain.fill("-6.5");
  await dialog.locator("summary").tap();
  assert(await dialog.getByRole("button", {name:"Messung laden"}).isVisible());
  assert(await dialog.getByRole("button", {name:"Entwurf als TXT exportieren"}).isVisible());
  assert.match(await dialog.locator(".fir-design-spec").innerText(), /2,67 ms/);
  await dialog.locator('[name="fir-measurement"]').setInputFiles({name:"spl.txt", mimeType:"text/plain",
    buffer:Buffer.from("20 78\n1000 86\n20000 83\n")});
  await dialog.getByText("spl.txt", {exact:true}).waitFor();
  await curve.tap();
  const measuredGraph = dialog.locator(".fir-measured-graph");
  const measuredStart = await measuredGraph.boundingBox();
  assert(measuredStart.y + 30 < 375, "the measurement is visible and touch-scrollable below the filter");
  await measuredGraph.scrollIntoViewIfNeeded();
  await dialog.locator(".fir-painter-graph").scrollIntoViewIfNeeded();
  const active = dialog.locator('.fir-painter-point[aria-pressed="true"]');
  assert.match(await active.getAttribute("aria-label"), /-6,5 dB/);
  await active.press("Enter");
  assert(await gain.isVisible());
  await page.setViewportSize({width:390,height:844});
  await graph.waitFor();
  assert.equal(await tools.isVisible(), false);
  assert.equal(await gain.inputValue(), "-6.5");

  // Real channel LEDs still travel with the editor header.
  await page.evaluate(async () => {
    const { createLevelLeds } = await import("./level-leds.js");
    createLevelLeds(document.querySelector("#level-leds"), ["InA","InB","InC","InD"],
      Array.from({length:8}, (_, i) => "Out" + (i + 1)));
  });
  await page.setViewportSize({width:480,height:280});
  await tools.waitFor();
  await curve.tap();
  const leds = await dialog.locator("#level-leds").boundingBox();
  const closeBounds = await close.boundingBox();
  assert(leds?.width > 100 && leds.x >= 0 && leds.x + leds.width <= 480);
  assert(leds.y >= closeBounds.y + closeBounds.height || leds.x + leds.width <= closeBounds.x);
});

test("a landscape mouse workspace keeps its graph and tools side by side", async context => {
  const page = await editorPage(context, {viewport:{width:667,height:375}});
  const dialog = page.locator("dialog.fir-painter");
  const graph = await dialog.locator(".fir-painter-graph").boundingBox();
  const tools = await dialog.locator(".fir-painter-controls").boundingBox();
  assert(graph.width > 300 && graph.x + graph.width <= tools.x);
  assert.equal(await dialog.getByRole("button", {name:"Tools", exact:true}).count(), 0);
  assert.match(await dialog.locator(".fir-design-spec").innerText(), /2.67 ms/);
});

test("a quiet reference stays on the graph while a late file read preserves the newer reference", async context => {
  const page = await editorPage(context);
  const dialog = page.locator("dialog.fir-painter");
  await dialog.locator("summary").click();
  const reference = dialog.locator('[name="fir-reference"]');
  await reference.evaluate(input => {
    const oldFile = new File([["1", ...Array(511).fill("0")].join("\n")], "old.txt");
    const read = oldFile.arrayBuffer.bind(oldFile);
    oldFile.arrayBuffer = () => new Promise(done => { window.releaseRead = async () => done(await read()); });
    const transfer = new DataTransfer();
    transfer.items.add(oldFile);
    input.files = transfer.files;
    input.dispatchEvent(new Event("change"));
  });
  const quiet = ["0.0001", ...Array(511).fill("0")].join("\n");
  await reference.setInputFiles({name:"quiet.txt", mimeType:"text/plain", buffer:Buffer.from(quiet)});
  await dialog.getByText("quiet.txt", {exact:true}).waitFor();
  await page.evaluate(() => window.releaseRead());
  assert(await dialog.getByText("quiet.txt", {exact:true}).isVisible());
  await page.waitForFunction(() => document.querySelector('[data-curve="reference"]').getAttribute("d")?.length > 10);
  const inside = await dialog.locator('[data-curve="reference"]').evaluate(path => {
    const {y, height} = path.getBBox();
    return y >= 0 && y + height <= path.parentElement.height.baseVal.value + 0.01;
  });
  assert(inside, "an imported −80 dB filter is within the visible plot");
});

test("a direct mobile launch leaves full screen available for a user gesture", async context => {
  const page = await editorPage(context, {viewport:{width:390, height:844}, hasTouch:true, isMobile:true}, true);
  const dialog = page.locator("dialog.fir-painter");
  assert.equal(await page.evaluate(() => window.fullscreenCalls), 0);
  await dialog.getByRole("button", {name:"Full screen", exact:true}).click();
  assert.equal(await page.evaluate(() => window.fullscreenCalls), 1);
  await page.waitForFunction(() => document.fullscreenElement === document.documentElement);
});

test("a channel without a transfer callback explains how to save its design", async context => {
  const page = await editorPage(context);
  await page.evaluate(async () => { (await import("./fir-painter.js")).openFirPainter({channel:"Out1"}); });
  const design = page.locator("dialog[open] .fir-export");
  assert.match(await design.innerText(), /For this channel and connection, save the filter as a TXT file/);
  assert.equal(await design.getByRole("button", {name:"Prepare channel transfer"}).count(), 0);
  await page.evaluate(async () => { (await import("./fir-painter.js")).openFirPainter(); });
  assert.doesNotMatch(await design.innerText(), /For this channel and connection/);
});
