const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const { chromium } = require("playwright-core");

test("audio and action symbols paint distinctly under the desktop hosts' same-origin image policy", async t => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 720 } });
  const names = ["eq", "crossover", "meters", "settings", "assistant", "mute", "usb", "ethernet",
    "surfaces", "button", "indicator", "value", "duplicate", "trash", "menu", "account"];
  const blocked = [];
  await page.exposeFunction("reportBlockedImage", value => blocked.push(value));
  await page.addInitScript(() => document.addEventListener("securitypolicyviolation", event => {
    if (event.effectiveDirective === "img-src") window.reportBlockedImage(event.blockedURI);
  }));
  await page.route("http://controls.test/**", async route => {
    const name = new URL(route.request().url()).pathname.slice(1);
    if (!name) return route.fulfill({
      contentType: "text/html", headers: {"Content-Security-Policy": "default-src 'none'; style-src 'self'; img-src 'self'"},
      body: '<link rel="stylesheet" href="control-icons.css"><link rel="stylesheet" href="test.css">' +
        names.map(name => '<button class="icon-only" data-icon="' + name + '">' + name + '</button>').join(""),
    });
    if (name === "test.css") return route.fulfill({contentType:"text/css",
      body:"body { background: #0e2018; } button { color: #bbe99e; background: #0e2018; border: 0; } .hide-icons [data-icon]::before { visibility: hidden; }"});
    const file = path.join(__dirname, "../web", name);
    return route.fulfill({body: await fs.readFile(file), contentType: name.endsWith(".svg") ? "image/svg+xml" : "text/css"});
  });
  await page.goto("http://controls.test/");
  const distinct = new Set();
  for (const name of names) {
    const control = page.getByRole("button", {name,exact:true});
    assert.ok((await control.boundingBox()).height >= 44);
    const drawn = await control.screenshot();
    await page.locator("body").evaluate(el => el.classList.add("hide-icons"));
    const blank = await control.screenshot();
    await page.locator("body").evaluate(el => el.classList.remove("hide-icons"));
    assert.ok(!drawn.equals(blank), name + " should paint visible pixels");
    distinct.add(drawn.toString("base64"));
  }
  assert.equal(distinct.size, names.length);
  assert.deepEqual(blocked, []);
});
