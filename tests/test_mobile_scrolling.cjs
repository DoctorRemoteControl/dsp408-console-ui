const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const test = require("node:test");
const { chromium } = require("playwright-core");
const { selectChannel } = require("./console-navigation.js");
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
        if (method === 'POST') {
          (window.unexpectedWrites ??= []).push({op, body});
          throw Error('A scroll gesture must not send a write');
        }
        if (op === 'meters' && window.meterFrame) {
          const { samples, fresh } = window.meterFrame;
          return { firmware, channels: channels.map(row => ({ ...row, ...samples[row.id] })), meter_fresh: fresh, settings_version: '1' };
        }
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

test("the sidebar becomes one modal channel menu and keeps the selected workspace on resize", async context => {
  const page = await openMobileConsole(context, {width: 1100, height: 760});
  const nav = page.locator("#workspace-nav");
  const heading = page.locator("#workspace-heading");
  const menu = page.locator("#navigation-menu");
  const drawer = page.locator("#navigation-drawer");
  await nav.waitFor();
  const originalNav = await nav.elementHandle();
  const rail = await nav.boundingBox();
  const content = await page.locator("#workspace-content").boundingBox();
  assert.ok(rail.x + rail.width <= content.x + 1);
  assert.equal(await menu.isVisible(), false);
  await nav.getByRole("button", {name: "Outputs", exact: true}).click();
  await nav.getByRole("button", {name: "Out1 · Loudspeaker Out1", exact: true}).click();
  assert.equal(await heading.innerText(), "Out1 · Loudspeaker Out1");

  const outputBank = nav.getByRole("button", {name: "Outputs", exact: true});
  await outputBank.click();
  assert.equal(await outputBank.getAttribute("aria-expanded"), "false");
  assert.ok(await nav.locator("#output-tabs").isHidden());
  assert.equal(await heading.innerText(), "Out1 · Loudspeaker Out1");
  await outputBank.click();
  assert.equal(await outputBank.getAttribute("aria-expanded"), "true");
  assert.ok(await nav.locator('[data-channel-tab="Out1"][aria-current="page"]').isVisible());

  await page.setViewportSize({width: 360, height: 640});
  await menu.waitFor();
  assert.equal(await nav.isVisible(), false);
  await menu.click();
  await page.locator("#navigation-drawer:modal").waitFor();
  assert.equal(await menu.getAttribute("aria-expanded"), "true");
  assert.ok(await nav.evaluate((el, original) => el === original, originalNav));
  const inputBank = drawer.getByRole("button", {name: "Inputs", exact: true});
  const inputChannel = drawer.getByRole("button", {name: "InB · Loudspeaker InB", exact: true});
  await inputBank.click();
  await inputChannel.waitFor();
  await inputBank.click();
  assert.equal(await inputBank.getAttribute("aria-expanded"), "false");
  assert.ok(await inputChannel.isHidden());
  assert.equal(await heading.innerText(), "Out1 · Loudspeaker Out1");
  await inputBank.click();
  assert.equal(await inputBank.getAttribute("aria-expanded"), "true");
  await inputChannel.waitFor();
  await page.keyboard.press("Escape");
  assert.equal(await drawer.isVisible(), false);
  await page.locator('#navigation-menu[aria-expanded="false"]').waitFor();
  assert.ok(await menu.evaluate(el => el === document.activeElement));
  assert.equal(await heading.innerText(), "Out1 · Loudspeaker Out1");

  await menu.click();
  await drawer.getByRole("button", {name: "Inputs", exact: true}).click();
  await drawer.getByRole("button", {name: "InB · Loudspeaker InB", exact: true}).click();
  await drawer.waitFor({state: "hidden"});
  assert.ok(await heading.evaluate(el => document.activeElement === el));
  assert.equal(await heading.innerText(), "InB · Loudspeaker InB");
  assert.equal(await page.locator("#workspace-content").evaluate(el => el.scrollWidth <= el.clientWidth), true);
  await menu.click();
  await page.setViewportSize({width: 1100, height: 760});
  await page.locator("#sidebar-slot #workspace-nav").waitFor();
  assert.equal(await drawer.isVisible(), false);
  assert.ok(await nav.evaluate((el, original) => el === original, originalNav));
  assert.equal(await nav.locator('[data-channel-tab="InB"]').getAttribute("aria-current"), "page");
});

test("channel navigation shows confirmed gain and shares fresh, silent and unavailable meter readings", async context => {
  const page = await openMobileConsole(context, {width: 800, height: 760});
  await page.locator("#nav-outputs").click();
  const out = page.getByRole("button", {name: "Out1 · Loudspeaker Out1", exact: true});
  await out.getByText("0.0 dB", {exact: true}).waitFor();
  await page.evaluate(() => { window.meterFrame = {fresh: true, samples: {
    Out1: {editor_level_db: -30, level_db: -12}, Out2: {level_db: -90}, Out3: {level_db: null}
  }}; });
  const row = id => page.locator('[data-channel-tab="' + id + '"]');
  await page.waitForFunction(() => document.querySelector('[data-channel-tab="Out1"]').ariaDescription?.includes("-30.0 dB"));
  assert.equal(await out.locator(".channel-tab-meter").evaluate(node => node.style.getPropertyValue("--level")), "30%");
  assert.equal(await row("Out2").locator(".channel-tab-meter[data-current]").count(), 1);
  assert.equal(await row("Out3").locator(".channel-tab-meter[data-current]").count(), 0);
  assert.ok(await out.evaluate(node => node.scrollWidth <= node.clientWidth));
  await page.evaluate(() => { window.meterFrame.fresh = false; });
  await page.waitForFunction(() => !document.querySelector('[data-channel-tab="Out1"] .channel-tab-meter[data-current]'));
  assert.match(await out.getAttribute("aria-description"), /No current level/);
  assert.equal(await out.locator(".channel-tab-gain").textContent(), "0.0 dB");
  await page.setViewportSize({width: 360, height: 640});
  await page.locator("#navigation-menu").click();
  await page.locator("#nav-inputs").click();
  await row("InA").getByText("0.0 dB", {exact: true}).waitFor();
  assert.ok(await row("InA").evaluate(node => node.scrollWidth <= node.clientWidth));
});

test("mobile navigation and mixer cards scroll the page and soundcheck scrolls across channel meters", async context => {
  const page = await openMobileConsole(context, { width: 320, height: 385 });
  const tabs = page.locator("#navigation-menu");
  await tabs.scrollIntoViewIfNeeded();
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

test("the full-screen matrix paints above the console and restores it on close", async context => {
  const page = await openMobileConsole(context, { width: 360, height: 780 });
  await page.locator("#nav-routing").tap();
  await page.locator(".routing-point").first().waitFor();
  // Sample a fixed patch of the underlying console, away from changing meter LEDs.
  await page.evaluate(() => {
    const marker = document.createElement("div");
    marker.id = "background-marker";
    marker.style.cssText = "position:fixed;inset:0 auto auto 0;width:12px;height:12px;background:magenta;z-index:9999;pointer-events:none";
    document.body.append(marker);
  });
  const sample = () => page.screenshot({clip:{x:1, y:1, width:8, height:8}});
  const consolePatch = await sample();
  await page.locator("#open-routing-workspace").tap();
  await page.waitForFunction(() => document.fullscreenElement && document.querySelector("#routing-workspace:modal"));
  const matrixPatch = await sample();
  assert.notDeepEqual(matrixPatch, consolePatch);
  await page.locator("#background-marker").evaluate(el => { el.style.background = "cyan"; });
  assert.deepEqual(await sample(), matrixPatch);
  await page.locator("#routing-workspace header button").tap();
  await page.waitForFunction(() => !document.fullscreenElement && !document.querySelector("#routing-workspace:modal"));
  assert.notDeepEqual(await sample(), matrixPatch);
});

test("a swipe on a matrix crosspoint scrolls the full-screen routing workspace", async context => {
  const page = await openMobileConsole(context, { width: 580, height: 240 });
  await page.locator("#nav-routing").tap();
  await page.locator(".routing-point").first().waitFor();
  await page.locator("#open-routing-workspace").tap();
  const outer = page.locator(".routing-workspace #routing-controls");
  const point = outer.locator('td[data-output="Out3"][data-input="InB"] button.routing-point');
  await point.scrollIntoViewIfNeeded();
  const before = await outer.evaluate(node => node.scrollTop);
  assert(await outer.evaluate(node => node.scrollHeight > node.clientHeight + 20));
  await outer.evaluate(node => node.addEventListener("scrollend", () => { window.matrixScrollEnded = true; }, { once: true }));
  await swipeOn(page, point, -82);
  await page.waitForFunction(start => window.matrixScrollEnded &&
    document.querySelector(".routing-workspace #routing-controls").scrollTop > start + 15, before);
  assert.equal(await page.evaluate(() => window.unexpectedWrites?.length ?? 0), 0);
});

test("an output with gain-only rights scrolls on the fader and writes once on horizontal release", async context => {
  const page = await openMobileConsole(context, {width: 360, height: 380}, true);
  await selectChannel(page, "Out2");
  const strip = page.locator(".output-strip");
  await strip.getByRole("heading", {name:"Loudspeaker Out2"}).waitFor();
  assert.equal(await strip.locator("form").count(), 1);
  assert.equal(await strip.getByRole("button", {name:"Mute"}).count(), 0);
  assert.equal(await strip.getByRole("button", {name:"Rename channel"}).count(), 0);
  const lane = strip.locator(".strip-fader-lane");
  const center = () => lane.evaluate(el => el.scrollIntoView({block:"center"}));
  await center();
  const before = await page.evaluate(() => scrollY);
  await page.evaluate(() => document.addEventListener("scrollend", () => { window.gainScrollEnd = scrollY; }));
  await swipeOn(page, lane, -70);
  await page.waitForFunction(y => window.gainScrollEnd > y + 20, before);
  assert.equal(await page.evaluate(() => window.gainWrites?.length ?? 0), 0);
  await center();
  const box = await lane.boundingBox();
  const touch = await page.context().newCDPSession(page);
  const points = fraction => [{x:box.x + box.width * fraction, y:box.y + box.height / 2}];
  await touch.send("Input.dispatchTouchEvent", {type:"touchStart", touchPoints:points(.4)});
  await touch.send("Input.dispatchTouchEvent", {type:"touchMove", touchPoints:points(.6)});
  assert.equal(await page.evaluate(() => window.gainWrites?.length ?? 0), 0);
  assert(await strip.locator(".strip-drag-value").isVisible());
  await touch.send("Input.dispatchTouchEvent", {type:"touchEnd", touchPoints:[]});
  await strip.getByText("Change confirmed").waitFor();
  const writes = await page.evaluate(() => window.gainWrites);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].channel, "Out2");
  assert.equal(writes[0].settings_version, "1");
  assert.equal(await strip.getByRole("slider").getAttribute("aria-valuetext"), Number(writes[0].value).toFixed(1) + " dB");
  await touch.detach();
});
