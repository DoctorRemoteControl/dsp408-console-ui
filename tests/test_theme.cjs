const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const test = require("node:test");
const { chromium } = require("playwright-core");

const web = path.resolve(__dirname, "../web");

test("console and live meters share the theme for native controls", async t => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.route("http://console.test/**", async route => {
    const file = path.basename(new URL(route.request().url()).pathname);
    if (file === "standalone.html") {
      return route.fulfill({ contentType: "text/html", body: '<!doctype html><link rel="stylesheet" href="theme.css"><body></body>' });
    }
    if (!/\.(html|css)$/.test(file)) return route.abort();
    await route.fulfill({ body: await fs.readFile(path.join(web, file)), contentType: file.endsWith(".css") ? "text/css" : "text/html" });
  });
  for (const entry of ["index.html", "live.html", "standalone.html"]) {
    await page.goto("http://console.test/" + entry);
    const styles = await page.evaluate(() => {
      const fixture = document.createElement("section");
      document.body.append(fixture);
      fixture.innerHTML = '<button>Mute</button><select><option>DSP</option></select><input type="range"><div class="setting-choices"><button aria-pressed="true">0°</button></div>';
      const button = fixture.querySelector("button");
      const select = fixture.querySelector("select");
      const range = fixture.querySelector("input");
      const selected = fixture.querySelector("[aria-pressed]");
      const style = document.documentElement.style;
      style.setProperty("--control-size", "51px");
      style.setProperty("--control-bg", "rgb(11, 12, 13)");
      style.setProperty("--focus-ring", "rgb(21, 22, 23)");
      style.setProperty("--accent", "rgb(31, 32, 33)");
      button.focus();
      return [getComputedStyle(button).minHeight, getComputedStyle(select).minHeight,
        getComputedStyle(range).height, getComputedStyle(button).backgroundColor,
        getComputedStyle(button).outlineColor, getComputedStyle(range).accentColor, getComputedStyle(selected).borderTopColor];
    });
    assert.deepEqual(styles, ["51px", "51px", "51px", "rgb(11, 12, 13)", "rgb(21, 22, 23)",
      "rgb(31, 32, 33)", "rgb(31, 32, 33)"], entry);
  }
});

test("shared production styles keep palette literals in the theme", async () => {
  for (const name of (await fs.readdir(web)).filter(name => name.endsWith(".css") && name !== "theme.css")) {
    const css = await fs.readFile(path.join(web, name), "utf8");
    assert.doesNotMatch(css, /#[\da-f]{3,8}(?=[\s;,)])/i, name);
  }
});
