const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const test = require("node:test");
const { chromium } = require("playwright-core");
const { swipe } = require("./touch-swipe.js");

async function openMobileConsole(context, viewport, editGain = false) {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  context.after(() => browser.close());
  const page = await browser.newPage({ viewport, hasTouch: true, isMobile: true });
  page.setDefaultTimeout(4000);
  const adapter = `export function createHost() {
    const firmware = 'FIR408 V0113P';
    const inputs = ['InA', 'InB', 'InC', 'InD'];
    const outputs = Array.from({ length: 8 }, (_, i) => 'Out' + (i + 1));
    const channels = [...inputs, ...outputs].map(id => ({ id, name: 'Loudspeaker ' + id, gain_db: 0,
      muted: false, delay_ms: 0, phase: 'normal', level_db: -19, clip: false, limiter_active: false }));
    const writes = ['gain', 'route', 'matrix-gain'];
    return {
      describe: () => ({ connected: true, firmware, label: 'Mobile test DSP', inputs, outputs, writes,
        transport: 'tcp', transports: ['tcp'], reads: ['status', 'meters', 'capabilities', 'matrix-json'] }),
      request(op, { method, body }) {
        if (method === 'POST' && op === 'gain' && ${editGain}) {
          const channel = channels.find(row => row.id === body.channel);
          (window.gainWrites ??= []).push(body);
          channel.gain_db = Number(body.value);
          return {ok:true,outcome:'verified',readback:{id:channel.id,gain_db:channel.gain_db}};
        }
        if (method === 'POST') throw Error('A scroll gesture must not send a write');
        if (op === 'status' || op === 'meters') return { firmware, channels, settings_version: '1' };
        if (op === 'capabilities') return { firmware, write_channels: {
          '--set-gain': outputs, '--set-mute': [], '--set-route': outputs, '--set-matrix-gain': outputs } };
        if (op === 'matrix-json') return { firmware, settings_version: '1', outputs: outputs.map(channel => ({ channel,
          inputs: inputs.map(channel => ({ channel, gain_db: 0, enabled: true })) })) };
        throw Error('Unexpected request: ' + op);
      },
    };
  }`;
  await page.route("http://scroll.test/**", async route => {
    const file = new URL(route.request().url()).pathname.slice(1) || "index.html";
    const body = file === "console-adapter.js" ? adapter : await fs.readFile(path.join(__dirname, "../web", file));
    const contentType = file.endsWith(".html") ? "text/html" : file.endsWith(".css") ? "text/css" : "text/javascript";
    await route.fulfill({ body, contentType });
  });
  await page.goto("http://scroll.test/?host=desktop&lang=en");
  await page.locator('#connection[data-state="online"]').waitFor();
  return page;
}

async function swipeOn(page, locator, dy = -100) {
  const { x, y, width, height } = await locator.boundingBox();
  const point = { x: x + width / 2, y: y + height / 2 };
  assert(await locator.evaluate((node, { x, y }) => node.contains(document.elementFromPoint(x, y)), point));
  await swipe(page, point, 0, dy);
}

test("mobile navigation and mixer cards scroll the page and soundcheck scrolls across channel meters", async context => {
  const page = await openMobileConsole(context, { width: 320, height: 385 });
  const tabs = page.locator(".view-tabs");
  await page.evaluate(() => document.addEventListener("scrollend", () => { window.tabScrollEnded = true; }, { once: true }));
  await swipeOn(page, tabs);
  await page.waitForFunction(() => window.tabScrollEnded && window.scrollY > 40);
  const card = page.locator('.mixer-strip[data-channel="Out2"]');
  await card.evaluate(node => window.scrollBy(0, node.getBoundingClientRect().top - window.innerHeight * .65));
  const before = await page.evaluate(() => window.scrollY);
  await page.evaluate(() => document.addEventListener("scrollend", () => { window.cardScrollEnded = true; }, { once: true }));
  await swipeOn(page, card);
  await page.waitForFunction(start => window.cardScrollEnded && window.scrollY > start + 40, before);

  await page.setViewportSize({ width: 300, height: 320 });
  await page.locator("#open-soundcheck").click();
  const meters = page.locator(".soundcheck-banks");
  await meters.locator(".soundcheck-channel").first().waitFor();
  assert(await meters.evaluate(node => node.scrollHeight > node.clientHeight));
  await swipeOn(page, meters);
  await page.waitForFunction(() => document.querySelector(".soundcheck-banks").scrollTop > 15);
});

test("a swipe at the end of the matrix details can continue scrolling the workspace", async context => {
  const page = await openMobileConsole(context, { width: 580, height: 240 });
  await page.locator("#nav-routing").tap();
  await page.locator(".routing-point").first().waitFor();
  await page.locator("#open-routing-workspace").tap();
  const outer = page.locator(".routing-workspace #routing-controls");
  const detail = outer.locator(".routing-detail");
  await detail.evaluate(node => { node.scrollTop = node.scrollHeight; });
  assert(await outer.evaluate(node => node.scrollHeight > node.clientHeight + 20));
  await swipeOn(page, detail, -82);
  await page.waitForFunction(() => document.querySelector(".routing-workspace #routing-controls").scrollTop > 15,
    null, { timeout: 1500 });
});

test("an output with gain-only rights scrolls on the fader and writes once on horizontal release", async context => {
  const page = await openMobileConsole(context, {width: 360, height: 380}, true);
  await page.locator("#nav-outputs").click();
  await page.locator('[data-channel-tab="Out2"]').click();
  const strip = page.locator(".output-strip");
  await strip.getByRole("heading", {name:"Loudspeaker Out2"}).waitFor();
  assert.equal(await strip.locator("form").count(), 1);
  assert.equal(await strip.getByRole("button", {name:"Mute"}).count(), 0);
  assert.equal(await strip.getByRole("button", {name:"Rename channel"}).count(), 0);
  const lane = strip.locator(".output-fader-lane");
  const center = () => lane.evaluate(el => el.scrollIntoView({block:"center"}));
  await center();
  const before = await page.evaluate(() => scrollY);
  await swipeOn(page, lane, -70);
  await page.waitForFunction(y => scrollY > y + 20, before);
  assert.equal(await page.evaluate(() => window.gainWrites?.length ?? 0), 0);
  await center();
  const box = await lane.boundingBox();
  const touch = await page.context().newCDPSession(page);
  const points = fraction => [{x:box.x + box.width * fraction, y:box.y + box.height / 2}];
  await touch.send("Input.dispatchTouchEvent", {type:"touchStart", touchPoints:points(.4)});
  await touch.send("Input.dispatchTouchEvent", {type:"touchMove", touchPoints:points(.6)});
  assert.equal(await page.evaluate(() => window.gainWrites?.length ?? 0), 0);
  assert(await strip.locator(".output-drag-value").isVisible());
  await touch.send("Input.dispatchTouchEvent", {type:"touchEnd", touchPoints:[]});
  await strip.getByText("Change confirmed").waitFor();
  const writes = await page.evaluate(() => window.gainWrites);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].channel, "Out2");
  assert.equal(writes[0].settings_version, "1");
  assert.equal(await strip.getByRole("slider").getAttribute("aria-valuetext"), Number(writes[0].value).toFixed(1) + " dB");
  await touch.detach();
});
