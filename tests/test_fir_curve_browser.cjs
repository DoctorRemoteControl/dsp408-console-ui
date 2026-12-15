const test = require("node:test");
const assert = require("node:assert/strict");
const { readFile } = require("node:fs/promises");
const { join } = require("node:path");
const { chromium } = require("playwright-core");
const { selectChannel } = require("./console-navigation.js");

const firmware = "FIR408 V0113P";
const inputs = ["InA", "InB", "InC", "InD"];
const outputs = Array.from({ length: 8 }, (_, index) => "Out" + (index + 1));
const channels = [...inputs, ...outputs].map(id => ({
  id, name: id, gain_db: 0, muted: false, phase: "normal", delay_ms: 0, level_db: -30, clip: false,
}));
const capabilities = { firmware, write_channels: { "--set-gain": [], "--set-mute": [] } };
const taps = [0.5, 0.5, ...Array(510).fill(0)];
const backup = (channel, name) => ({ firmware, channel, name, coefficients: taps });

async function open(t, { host = false, ...options } = {}) {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  t.after(() => browser.close());
  const page = await browser.newPage(options);
  page.setDefaultTimeout(5000);
  const reads = [];
  const writes = [];
  let respond = channel => ({ json: backup(channel, "Stored") });
  await page.route("http://fir-curve.test/**", async route => {
    const request = route.request();
    const url = new URL(request.url());
    const file = url.pathname.slice(1) || "index.html";
    if (file.startsWith("cgi-bin/")) {
      if (request.method() !== "GET") writes.push(request.method());
      const operation = file.split("/").pop();
      if (operation === "fir-backup") {
        const channel = url.searchParams.get("channel");
        reads.push(channel);
        return route.fulfill(respond(channel));
      }
      const snapshot = { firmware, channels, recorded_at: new Date().toISOString() };
      return route.fulfill({ json: operation === "capabilities" ? capabilities :
        operation === "cached-status" ? { state: "ready", status: snapshot,
          recorded_at: snapshot.recorded_at, settings_version: "1" } : snapshot });
    }
    if (file === "console-adapter.js") {
      const body = `export function createHost() {
        window.firReads = [];
        return {
          describe: () => ({ connected: true, deviceId: "connected-dsp", identity: "binding-1",
            label: "FIR test", transports: ["tcp"], inputs: ${JSON.stringify(inputs)}, outputs: ${JSON.stringify(outputs)},
            reads: ["status", "meters", "capabilities", "fir-backup"], readChannels: { "fir-backup": ["InB"] }, writes: [] }),
          disconnect: async () => { await new Promise(resolve => { window.finishDisconnect = resolve; }); },
          request: async (op, { method, query, deviceId, identity }) => {
            if (op === "capabilities") return ${JSON.stringify(capabilities)};
            if (op === "status" || op === "meters") return { firmware: ${JSON.stringify(firmware)},
              channels: ${JSON.stringify(channels)} };
            window.firReads.push({ method, channel: query.channel, deviceId, identity });
            await new Promise(resolve => { window.finishFirRead = resolve; });
            return ${JSON.stringify(backup("InB", "Old DSP"))};
          },
        };
      }`;
      return route.fulfill({ body, contentType: "text/javascript" });
    }
    let body = await readFile(join(__dirname, "../web", file)).catch(() => undefined);
    if (!body) return route.fulfill({ status: 404 });
    if (!host && file === "index.html") {
      body = body.toString().replace("<body>", '<body data-live-console="true" data-live-metering="true">');
    }
    const contentType = file.endsWith(".html") ? "text/html" : file.endsWith(".css") ? "text/css" :
      file.endsWith(".svg") ? "image/svg+xml" : "text/javascript";
    return route.fulfill({ body, contentType });
  });
  await page.goto("http://fir-curve.test/?lang=" + (host ? "de&host=desktop" : "en"));
  await page.locator('#connection[data-state="online"]').waitFor();
  return { page, reads, writes, response: callback => { respond = callback; } };
}

test("C50 shows a read-only curve from the requested DSP channel and reports empty or invalid readings", async t => {
  const { page, reads, writes, response } = await open(t, { viewport: { width: 390, height: 844 } });
  const launch = page.getByRole("button", { name: "View FIR curve" });
  await selectChannel(page, "Out1");
  assert.equal(await launch.count(), 0);
  await selectChannel(page, "Out8");
  assert.deepEqual(reads, []);
  await launch.click();
  const dialog = page.getByRole("dialog", { name: "FIR curve · Out8" });
  const graph = dialog.getByRole("img", { name: "Filter gain (dB) by frequency (Hz)" });
  await graph.waitFor();
  await dialog.getByText("Stored FIR name · “Stored”", { exact: true }).waitFor();
  assert.deepEqual(reads, ["Out8"]);
  const series = await graph.locator("path[data-curve][d]").getAttribute("d");
  const coordinates = [...series.matchAll(/[ML]([.\d]+) ([.\d-]+)/g)];
  assert.ok(coordinates.length > 200);
  // The average of two adjacent samples passes low frequencies and falls toward 20 kHz.
  assert.ok(Number(coordinates.at(-1)[2]) > Number(coordinates[0][2]));
  // This roughly 2 dB roll-off should use a substantial part of the small phone plot.
  assert.ok(Number(coordinates.at(-1)[2]) - Number(coordinates[0][2]) > 50);
  assert.equal(await dialog.locator("form, input, select, textarea").count(), 0);
  assert.equal(await dialog.getByRole("button").count(), 1);
  const box = await dialog.boundingBox();
  assert.ok(box.width < 390 && box.height < 500);
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden" });
  assert.ok(await launch.evaluate(node => node === document.activeElement));

  await selectChannel(page, "InA");
  response(() => ({ status: 409, json: { ok: false, error: "The DSP has no readable FIR coefficients for this channel." } }));
  await launch.click();
  const inputDialog = page.getByRole("dialog", { name: "FIR curve · InA" });
  await inputDialog.getByRole("status").getByText("The DSP has no readable FIR coefficients for this channel.").waitFor();
  assert.equal(await inputDialog.getByRole("img").count(), 0);
  await inputDialog.getByRole("button", { name: "Close" }).click();

  await selectChannel(page, "InB");
  response(() => ({ json: backup("InA", "Wrong channel") }));
  await launch.click();
  const invalid = page.getByRole("dialog", { name: "FIR curve · InB" });
  await invalid.getByRole("status").getByText(/Invalid FIR backup for InB/).waitFor();
  assert.equal(await invalid.getByRole("img").count(), 0);
  await invalid.getByRole("button", { name: "Close" }).click();
  response(channel => ({ json: backup(channel, "") }));
  await launch.click();
  await invalid.getByText("No FIR filename stored").waitFor();
  assert.equal(await invalid.getByRole("img").count(), 1);
  assert.deepEqual(reads, ["Out8", "InA", "InB", "InB"]);
  assert.deepEqual(writes, []);
});

test("host read capability controls the German action and a delayed reply cannot survive disconnect", async t => {
  const { page } = await open(t, { host: true });
  const launch = page.getByRole("button", { name: "FIR-Kurve anzeigen" });
  await selectChannel(page, "InA");
  assert.equal(await launch.count(), 0);
  await selectChannel(page, "InB");
  await launch.click();
  const dialog = page.getByRole("dialog", { name: "FIR-Kurve · InB" });
  await dialog.getByRole("status").waitFor();
  await page.waitForFunction(() => typeof window.finishFirRead === "function");
  assert.deepEqual(await page.evaluate(() => window.firReads), [
    { method: "GET", channel: "InB", deviceId: "connected-dsp", identity: "binding-1" },
  ]);
  // The native modal is inert outside the dialog. Trigger the host's actual
  // disconnect action while its first device's read is still outstanding.
  await page.locator("#host-disconnect").evaluate(node => node.click());
  await page.waitForFunction(() => typeof window.finishDisconnect === "function");
  await page.evaluate(() => window.finishFirRead());
  await dialog.waitFor({ state: "hidden" });
  assert.equal(await page.getByRole("img", { name: "Filterverstärkung (dB) über der Frequenz (Hz)" }).count(), 0);
});
