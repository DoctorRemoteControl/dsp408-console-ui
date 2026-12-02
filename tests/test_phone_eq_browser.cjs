// Optional browser regression. Requires playwright-core and CHROMIUM_PATH.
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const test = require("node:test");
const { chromium } = require("playwright-core");
const { swipe } = require("./touch-swipe.js");

async function openEditor(browser, options, inline = false) {
  const page = await browser.newPage(options);
  await page.route("http://eq.test/**", async route => {
    const filename = new URL(route.request().url()).pathname.slice(1);
    if (filename) {
      await route.fulfill({ body: await fs.readFile(path.join(__dirname, "../web", path.basename(filename))),
        contentType: filename.endsWith(".css") ? "text/css" : "text/javascript" });
      return;
    }
    await route.fulfill({ contentType: "text/html", body: `
      <meta name="viewport" content="width=device-width,initial-scale=1,interactive-widget=resizes-content">
      <link rel="stylesheet" href="theme.css"><link rel="stylesheet" href="style.css"><link rel="stylesheet" href="eq-inline.css"><button id="open">EQ</button>
      <div id="mount"></div>
      <div id="workspace-levels"><div class="level-leds" id="level-leds"></div></div>
      <script type="module">
        import { openEqEditor } from "./settings-eq-editor.js";
        import { filterFields } from "./settings-eq.js";
        import { createLevelLeds } from "./level-leds.js";
        const ids = Array.from({length: 8}, (_, i) => "Out" + (i + 1));
        const leds = createLevelLeds(document.querySelector("#level-leds"), ["InA","InB","InC","InD"], ids);
        leds.rememberClips(new Map([["Out6", {clip: true}]]), new Date());
        const bands = Array.from({length: 9}, (_, index) => ({ frequency_hz: 40 * 2 ** index,
          q: 1, gain_db: index === 2 ? 9 : index === 5 ? -6 : 0, type: "peak", bypass: index === 2 }));
        window.writes = 0; window.cleanups = 0; window.reads = 0;
        document.querySelector("#open").onclick = () => window.disposeEq = openEqEditor(
          {channels: new Map(), queueTask: async task => {
            if (window.pauseTask) await new Promise(resolve => { window.resumeTask = resolve; });
            return task();
          }, postSetting: (op, channel, values, version) => {
            window.writes++;
            window.lastGain = values[3];
            window.lastWrite = { op, channel, values, version };
            const [number, frequency, q, gain, type, bypass] = values;
            bands[Number(number) - 1] = { frequency_hz: Number(frequency), q: Number(q),
              gain_db: Number(gain), type, bypass: bypass === "on" };
          }}, {
            channel: "Out1", count: bands.length, specs: filterFields,
            readBands: () => { window.reads++; return {bands: [...bands], settingsVersion: String(100 + window.writes)}; },
            mount: ${inline} ? document.querySelector("#mount") : undefined,
            canEdit: () => !window.readOnly, isCurrent: () => true,
            onStatusUpdate: callback => { window.syncEqStatus = callback; return () => { window.cleanups++; }; },
          });
      </script>` });
  });
  await page.goto("http://eq.test/?lang=en");
  await page.locator("#open").click();
  await page.locator(".eq-editor-layout").waitFor();
  return page;
}

test("landscape phone gives both PEQ pages the screen and preserves band drafts on rotation", async context => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  context.after(() => browser.close());
  const viewport = { width: 844, height: 390 };
  const page = await openEditor(browser, { viewport, hasTouch: true, isMobile: true });
  const dialog = page.locator(".eq-editor");
  const graph = dialog.locator("canvas");
  const bandButton = dialog.locator('[aria-controls="eq-band-page"]');
  const field = dialog.locator('input[type="number"]').first();
  const bounds = await graph.boundingBox();
  assert(bounds.width > viewport.width * .95);
  assert(bounds.height > viewport.height * .70);
  for (const width of [568, 667, 844, 915]) {
    await page.setViewportSize({width, height: 390});
    const close = await dialog.locator('[data-icon="close"]').boundingBox();
    const lamps = await dialog.locator(".led-bank").last().boundingBox();
    const switcher = await dialog.locator(".eq-page-switch").boundingBox();
    assert(close.x + close.width <= width, "Close stays in view at " + width);
    assert(lamps.x >= 0 && (lamps.x + lamps.width <= switcher.x || lamps.y >= switcher.y + switcher.height),
      "The LED banks and page switcher fit at " + width);
  }
  await page.setViewportSize(viewport);
  const points = await dialog.locator(".eq-point").count();
  await dialog.locator(".eq-phone-mode").selectOption("phase");
  assert.equal(await dialog.locator(".eq-point:visible").count(), 0);
  await dialog.locator(".eq-phone-mode").selectOption("bands");
  assert.equal(await dialog.locator(".eq-band-table tbody tr").count(), points);
  assert.equal(await dialog.locator(".eq-band-table thead th").nth(2).textContent(), "Q");
  await dialog.locator(".eq-band-table tbody button").nth(2).click();
  await dialog.locator(".eq-phone-mode").selectOption("magnitude");
  assert.match(await dialog.locator(".eq-curve-legend").innerText(), /Band 3 · Bypass preview/);
  const heights = await graph.evaluate(canvas => {
    const pixels = canvas.getContext("2d").getImageData(0, 0, canvas.width, canvas.height).data;
    const green = [], amber = [];
    for (let i = 0; i < pixels.length; i += 4) {
      const y = Math.floor(i / 4 / canvas.width);
      if (pixels[i] === 163 && pixels[i + 1] === 255 && pixels[i + 2] === 98) green.push(y);
      if (pixels[i] === 255 && pixels[i + 1] === 210 && pixels[i + 2] === 142) amber.push(y);
    }
    return [green, amber].map(rows => Math.max(...rows) - Math.min(...rows));
  });
  assert(heights.every(height => height > 10), "Both the active cut and bypassed boost draw non-flat traces");
  await bandButton.click();
  assert.equal(await graph.isVisible(), false);
  assert.equal(await dialog.locator(".eq-band-list button").nth(2).getAttribute("aria-pressed"), "true");
  assert((await field.boundingBox()).height >= 50);
  await field.fill("725");
  await page.setViewportSize({width: 390, height: 844});
  await dialog.locator(".eq-view-switch").waitFor();
  assert.equal(await bandButton.isVisible(), false);
  assert.equal(await field.isVisible(), true);
  await page.setViewportSize(viewport);
  await bandButton.waitFor();
  assert.equal(await field.inputValue(), "725");
  assert.equal(await bandButton.getAttribute("aria-pressed"), "true");
});

test("a mouse-operated landscape window keeps both PEQ panels visible", async context => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  context.after(() => browser.close());
  const page = await openEditor(browser, {viewport: {width: 844, height: 390}});
  assert.equal(await page.locator(".eq-page-switch").isVisible(), false);
  assert.equal(await page.locator(".eq-editor-plot").isVisible(), true);
  assert.equal(await page.locator(".eq-editor-controls").isVisible(), true);
});

test("the portrait page scrolls when a swipe starts on the inline PEQ plot", async context => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  context.after(() => browser.close());
  const page = await openEditor(browser, { viewport: { width: 390, height: 640 }, hasTouch: true, isMobile: true }, true);
  const canvas = page.locator(".eq-inline canvas");
  await canvas.waitFor();
  const { x, y, width, height } = await canvas.boundingBox();
  const point = { x: x + width / 2, y: y + height - 12 };
  assert.equal(await page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.tagName, point), "CANVAS");
  assert(await page.evaluate(() => document.scrollingElement.scrollHeight > innerHeight + 80));
  await swipe(page, point, 0, -100);
  await page.waitForFunction(() => window.scrollY > 40, null, { timeout: 1500 });
  assert.equal(await page.evaluate(() => writes), 0);
});

test("a read-only PEQ point also lets a vertical swipe scroll the page", async context => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  context.after(() => browser.close());
  const page = await openEditor(browser, { viewport: { width: 390, height: 640 }, hasTouch: true, isMobile: true }, true);
  await page.evaluate(() => { window.readOnly = true; window.syncEqStatus(); });
  const { x, y, width, height } = await page.locator('.eq-point[data-eq-band="6"]').boundingBox();
  const point = { x: x + width / 2, y: y + height / 2 };
  assert.equal(await page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.dataset.eqBand, point), "6");
  await swipe(page, point, 0, -100);
  await page.waitForFunction(() => window.scrollY > 40, null, { timeout: 1500 });
  assert.equal(await page.evaluate(() => writes), 0);
});

test("desktop EQ shows the selected bypassed filter shape and retains the active response", async context => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  context.after(() => browser.close());
  const page = await openEditor(browser, { viewport: { width: 1100, height: 720 } }, true);
  await page.locator(".eq-band-list button").nth(2).click();
  const heights = await page.locator(".eq-curve canvas").evaluate(canvas => {
    const data = canvas.getContext("2d").getImageData(0, 0, canvas.width, canvas.height).data;
    const green = [], amber = [];
    for (let i = 0; i < data.length; i += 4) {
      const y = Math.floor(i / 4 / canvas.width);
      if (data[i] === 163 && data[i + 1] === 255 && data[i + 2] === 98) green.push(y);
      if (data[i] === 255 && data[i + 1] === 210 && data[i + 2] === 142) amber.push(y);
    }
    return [green, amber].map(rows => Math.max(...rows) - Math.min(...rows));
  });
  assert(heights.every(height => height > 10), "The selected bypassed filter and the active bands each have a visible response");
});

test("dragging a PEQ point previews first and sends one versioned band write on release", async context => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  context.after(() => browser.close());
  const page = await openEditor(browser, { viewport: { width: 1100, height: 720 } }, true);
  const point = page.locator('.eq-point[data-eq-band="6"]');
  const position = await point.boundingBox();
  const x = position.x + position.width / 2, y = position.y + position.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 24, y - 22, { steps: 4 });
  assert.notEqual(await point.evaluate(node => node.getBoundingClientRect().x), position.x);
  assert.equal(await page.evaluate(() => writes), 0);
  await page.mouse.up();
  await page.waitForFunction(() => writes === 1 && reads === 2, null, { timeout: 2000 });
  const write = await page.evaluate(() => lastWrite);
  assert.deepEqual([write.op, write.channel, write.values[0], write.version], ["peq", "Out1", "6", "100"]);
  assert(Number(write.values[1]) > 1280);
  assert(Number(write.values[3]) > -6);
  assert.equal(await page.getByRole("button", { name: "Apply", exact: true }).count(), 0);
});

test("a cancelled touch drag restores the point and a completed drag shows its write feedback on the graph page", async context => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  context.after(() => browser.close());
  const page = await openEditor(browser, { viewport: { width: 844, height: 390 }, hasTouch: true, isMobile: true });
  const point = page.locator('.eq-point[data-eq-band="6"]');
  const device = await page.context().newCDPSession(page);
  const touch = (type, ...touchPoints) => device.send("Input.dispatchTouchEvent", { type, touchPoints });
  const start = await point.evaluate(node => ({ left: node.style.left, top: node.style.top }));
  const bounds = await point.boundingBox();
  const x = bounds.x + bounds.width / 2, y = bounds.y + bounds.height / 2;
  await touch("touchStart", { x, y });
  await touch("touchMove", { x: x + 24, y: y - 25 });
  assert.notDeepEqual(await point.evaluate(node => ({ left: node.style.left, top: node.style.top })), start);
  await touch("touchCancel");
  assert.deepEqual(await point.evaluate(node => ({ left: node.style.left, top: node.style.top })), start);
  assert.equal(await page.evaluate(() => writes), 0);
  await touch("touchStart", { x, y });
  await touch("touchMove", { x: x + 24, y: y - 25 });
  await touch("touchEnd");
  await page.waitForFunction(() => writes === 1 && reads === 2, null, { timeout: 2000 });
  const feedback = page.getByRole("status").filter({ hasText: "Change confirmed" });
  assert.equal(await feedback.isVisible(), true);
});

test("an off-grid PEQ draft shows the device step and moves the graph to that gain", async context => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  context.after(() => browser.close());
  const page = await openEditor(browser, {viewport: {width: 960, height: 680}});
  const gain = page.locator('.eq-editor-form input[type="number"]').nth(2);
  const hint = page.locator('.eq-editor-form output');
  const point = page.locator('.eq-point').first();
  await gain.fill("-3.19");
  assert.equal(await hint.innerText(), "DSP step · -3.1 dB");
  const drafted = await point.evaluate(node => node.style.top);
  await gain.fill("-3.1");
  assert.equal(await hint.isHidden(), true);
  assert.equal(await point.evaluate(node => node.style.top), drafted);
  assert.equal(await page.evaluate(() => writes), 0);
});

test("PEQ submits the device tenth shown for a high precision typed draft", async context => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  context.after(() => browser.close());
  const page = await openEditor(browser, {viewport: {width: 960, height: 680}});
  const gain = page.locator('.eq-editor-form input[type="number"]').nth(2);
  await gain.fill("12.000000000000000001");
  await gain.press("Enter");
  assert.equal(await page.evaluate(() => writes), 0);
  await gain.fill("-0.89999999999999999");
  assert.equal(await page.locator('.eq-editor-form output').innerText(), "DSP step · -0.8 dB");
  await gain.blur();
  await page.waitForFunction(() => writes === 1);
  assert.equal(await page.evaluate(() => lastGain), "-0.8");
});

test("inline and fullscreen share the PEQ draft, selection and meter LEDs through disposal", async context => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  context.after(() => browser.close());
  const page = await openEditor(browser, {viewport: {width: 1120, height: 720}}, true);
  const inline = page.locator("#mount .eq-editor");
  const dialog = page.locator("dialog.eq-editor[open]");
  await inline.locator(".eq-band-list button").nth(2).click();
  await inline.locator('input[type="number"]').first().fill("72500");
  await inline.getByRole("button",{name:"Full screen",exact:true}).click();
  assert.equal(await dialog.locator('input[type="number"]').first().inputValue(),"72500");
  assert.equal(await dialog.locator(".eq-band-list button").nth(2).getAttribute("aria-pressed"),"true");
  await dialog.locator("#level-leds").waitFor();
  await page.keyboard.press("Escape");
  await inline.locator("canvas").waitFor();
  assert.equal(await inline.locator('input[type="number"]').first().inputValue(),"72500");
  await page.locator("#workspace-levels #level-leds").waitFor();
  assert.deepEqual(await page.evaluate(()=>[writes, reads, cleanups]),[0,1,0]);
  await inline.getByRole("button",{name:"Full screen",exact:true}).click();
  await dialog.locator("#level-leds").waitFor();
  await page.evaluate(()=>{disposeEq(); disposeEq();});
  await page.locator("#workspace-levels #level-leds").waitFor();
  assert.equal(await page.locator(".eq-editor").count(),0);
  assert.deepEqual(await page.evaluate(()=>[writes, reads, cleanups]),[0,1,1]);
});

test("disposal before a typed EQ change reaches the queue retires the pending write", async context => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  context.after(() => browser.close());
  const page = await openEditor(browser, {viewport: {width: 920, height: 660}}, true);
  const inline = page.locator("#mount .eq-editor");
  await inline.locator('input[type="number"]').first().fill("725");
  await page.evaluate(() => { window.pauseTask = true; });
  await inline.locator('input[type="number"]').first().press("Enter");
  await page.waitForFunction(() => typeof window.resumeTask === "function");
  await page.evaluate(() => { disposeEq(); resumeTask(); });
  assert.deepEqual(await page.evaluate(() => [writes, reads, cleanups]), [0,1,1]);
  assert.equal(await page.locator(".eq-editor").count(), 0);
});
