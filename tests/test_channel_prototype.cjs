const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const test = require("node:test");
const { chromium } = require("playwright-core");
const { swipe } = require("./touch-swipe.js");

async function openChannel(t, options) {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  t.after(() => browser.close());
  const page = await browser.newPage(options);
  page.setDefaultTimeout(2500);
  await page.route("**/*", async route => {
    const url = new URL(route.request().url());
    assert.equal(url.origin, "http://preview.test");
    assert.equal(route.request().method(), "GET");
    const contents = await fs.readFile(path.join(__dirname, "../web", url.pathname)).catch(() => null);
    const types = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml" };
    await route.fulfill({ status: contents ? 200 : 404, contentType: types[path.extname(url.pathname)], body: contents ?? "" });
  });
  await page.goto("http://preview.test/prototypes/output-channel/index.html");
  await page.getByRole("heading", { name: "MAIN_L" }).waitFor();
  return page;
}

test("the output can be muted, renamed and edited in both preview widths", async t => {
  const page = await openChannel(t, { viewport: { width: 1100, height: 760 } });
  const mute = page.getByRole("button", { name: "Stummschaltung" });
  await mute.click();
  assert.equal(await mute.getAttribute("aria-pressed"), "true");
  assert.match(await mute.innerText(), /Stumm/);
  const rename = page.getByRole("button", { name: "Kanal umbenennen" });
  await rename.click();
  const name = page.getByRole("textbox", { name: "Kanalname" });
  await name.fill("SUB_L");
  await name.press("Enter");
  await page.getByRole("heading", { name: "SUB_L" }).waitFor();
  await rename.click();
  await name.fill("CHANGED");
  await name.press("Escape");
  await page.getByRole("heading", { name: "SUB_L" }).waitFor();
  const delay = page.getByRole("spinbutton", { name: "Delay" });
  await delay.fill("5.5");
  await delay.press("Enter");
  await delay.fill("681");
  await delay.press("Tab");
  assert.equal(await delay.inputValue(), "5.5");
  const inverted = page.getByRole("radio", { name: "180°" });
  await inverted.check();
  const slider = page.getByRole("slider", { name: "Gain" });
  await slider.focus();
  await slider.press("ArrowRight");
  assert.equal(await slider.getAttribute("aria-valuetext"), "−15,9 dB");
  const desktopWidth = (await slider.boundingBox()).width;
  await page.getByRole("button", { name: "Handy" }).click();
  assert((await slider.boundingBox()).width < desktopWidth - 100);
  assert.equal(await delay.inputValue(), "5.5");
  assert(await inverted.isChecked());
  await mute.click();
  assert.equal(await mute.getAttribute("aria-pressed"), "false");
});

test("swiping vertically over gain scrolls without changing it, horizontal drags commit on release", async t => {
  const page = await openChannel(t, { viewport: { width: 320, height: 300 }, isMobile: true, hasTouch: true });
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  const slider = page.getByRole("slider", { name: "Gain" });
  await slider.evaluate(el => el.scrollIntoView({ block: "center" }));
  const box = await slider.boundingBox();
  // At -16 dB the handle is 30% along the usable track. Resting a finger
  // slightly off its centre must keep that value, like a physical fader.
  await page.touchscreen.tap(box.x + 13 + (box.width - 26) * .3 + 7, box.y + box.height / 2);
  assert.equal(await slider.getAttribute("aria-valuetext"), "−16,0 dB");
  const start = { x: box.x + box.width * .6, y: box.y + box.height / 2 };
  const before = await page.evaluate(() => scrollY);
  await swipe(page, start, 2, -76);
  await page.waitForFunction(y => scrollY > y + 20, before);
  assert.equal(await slider.getAttribute("aria-valuetext"), "−16,0 dB");
  assert.equal(await page.getByRole("status").innerText(), "");
  await slider.evaluate(el => el.scrollIntoView({ block: "center" }));
  const track = await slider.boundingBox();
  const touch = await page.context().newCDPSession(page);
  const y = track.y + track.height / 2;
  const point = fraction => [{ x: track.x + track.width * fraction, y }];
  await touch.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: point(.5) });
  await touch.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: point(.7) });
  assert.notEqual(await slider.getAttribute("aria-valuetext"), "−16,0 dB");
  assert.equal(await page.getByRole("status").innerText(), "");
  await touch.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  const committed = await slider.getAttribute("aria-valuetext");
  assert((await page.getByRole("status").innerText()).includes(committed));
  await touch.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: point(.5) });
  await touch.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: point(.4) });
  await touch.send("Input.dispatchTouchEvent", { type: "touchCancel", touchPoints: [] });
  assert.equal(await slider.getAttribute("aria-valuetext"), committed);
  await touch.detach();
});
