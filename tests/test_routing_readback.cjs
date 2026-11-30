const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const { chromium } = require("playwright-core");

test("routing shows independently confirmed fields and only writes from a complete row", async t => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(4000);
  await page.route("http://routing.test/**", async route => {
    const file = new URL(route.request().url()).pathname.slice(1);
    if (!file) return route.fulfill({contentType: "text/html", body:
      '<button id="open-routing-workspace"></button><dialog id="routing-workspace"><header><button></button></header></dialog>' +
      '<section id="view-routing"><main></main></section>'});
    return route.fulfill({contentType: "text/javascript", body: await fs.readFile(path.join(__dirname, "../web", file))});
  });
  await page.goto("http://routing.test/?lang=en");
  await page.evaluate(async () => {
    const { createRoutingView } = await import("/settings-routing.js");
    const { createSettingForms } = await import("/settings-forms.js");
    const inputIds = ["InA", "InB"], outputIds = ["Out1", "Out2"];
    const matrix = [
      [{enabled: true, gain_db: null}, {enabled: null, gain_db: -6}],
      [{enabled: true, gain_db: -3}, {enabled: false, gain_db: 0}],
    ];
    window.writes = [];
    const device = {
      inputIds, outputIds, activeView: "routing", writableStatus: () => true, queueTask: task => task(),
      postSetting: async (...args) => {
        window.writes.push(args);
        matrix[1][1].gain_db = null;
      },
    };
    const settings = {
      sameView: () => true, settingSupported: () => true, beginView: () => 1,
      readDeviceStatus: () => new Map(), readStructured: async () => ({
        outputs: matrix.map((points, row) => ({channel: outputIds[row],
          inputs: points.map((point, i) => ({channel: inputIds[i], ...point}))})),
      }),
    };
    createRoutingView(device, settings, createSettingForms(device, settings), document.querySelector("main"))();
  });
  const cells = page.locator(".routing-point");
  await cells.first().waitFor();
  assert.deepEqual(await cells.evaluateAll(nodes => nodes.map(n => [n.dataset.enabled, n.lastChild.textContent])),
    [["true", "—"], ["unknown", "-6.0"], ["true", "-3.0"], ["false", "0.0"]]);
  const panel = id => page.locator(`.routing-detail [data-channel="${id}"]`);
  const checks = panel("Out1").locator('input[type="checkbox"]');
  assert.deepEqual(await checks.evaluateAll(nodes => nodes.map(n => [n.checked, n.indeterminate])),
    [[true, false], [false, true]]);
  assert.ok(await panel("Out1").getByRole("button", {name: "Apply routes"}).isDisabled());
  await cells.nth(2).click();
  const apply = panel("Out2").getByRole("button", {name: "Apply routes"});
  assert.ok(await apply.isEnabled());
  await apply.click();
  await panel("Out2").getByText("Change confirmed", {exact:true}).waitFor();
  assert.ok(await apply.isDisabled());
  assert.ok(await panel("Out2").locator('.routing-gain button[type=submit]').first().isDisabled());
  await panel("Out2").locator("form").first().evaluate(form => form.requestSubmit());
  assert.equal(await page.evaluate(() => window.writes.length), 1);
});
