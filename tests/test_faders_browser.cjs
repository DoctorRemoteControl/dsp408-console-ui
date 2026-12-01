const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const test = require("node:test");
const { chromium } = require("playwright-core");

const profile = {
  version: 1,
  name: "House",
  nodes: [
    { id: "master", type: "fader", min: -12, max: 0, initial: 0 },
    { id: "protect", type: "scale", input: "master", factor: 0.5 },
  ],
  bindings: [
    { source: "master", deviceId: "rack", channel: "Out1", parameter: "gain" },
    { source: "protect", deviceId: "rack", channel: "Out1", parameter: "limiter-threshold" },
  ],
};

async function openConsole(context, connected, { exposeAssistant = false, openai, unversionedMeters = false } = {}) {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  context.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  const adapter = `export function createHost() {
    const firmware = 'FIR408 V0113P';
    const reads = ['status','channel-status','meters','capabilities','limiters-json','links-json'];
    const identity = 'binding-1';
    let version = 21, gain = -6, threshold = -12;
    window.writes = [];
    const channel = id => ({id, name:id, gain_db:id==='Out1' ? gain : 0, muted:false, phase:'normal',
      delay_ms:0, level_db:-22, clip:false, limiter_active:false});
    return {
      describe: () => ({ connected: ${connected}, label: 'Rack', transports: ['registered'], transport: 'tcp',
        deviceId: 'rack', identity, inputs: ['InA'], outputs: ['Out1'], reads, writes: ['gain', 'limiter'],
        target: {id:'rack', transport:'registered'} }),
      listTargets: () => [{id:'rack', label:'Rack'}],
      async request(operation, {method, body, deviceId, identity: binding, faderBinding, signal}) {
        if (deviceId !== 'rack' || binding !== identity) throw Error('Wrong DSP');
        const snapshot = { firmware, settings_version: String(version) };
        if (method === 'POST') {
          if (body.channel !== 'Out1' || body.settings_version !== String(version)) throw Error('Stale DSP settings');
          if (window.pauseFaderWrites) {
            if (!faderBinding || !signal) throw Error('Missing fader request metadata');
            signal.throwIfAborted();
            window.faderWriteWaiting = true;
            await new Promise((resolve, reject) => signal.addEventListener('abort', () => {
              window.faderWriteCancelled = true;
              reject(signal.reason);
            }, { once: true }));
          }
          window.writes.push({ operation, ...body });
          version++;
          if (operation === 'gain') {
            gain = Number(body.value);
            return {ok:true, outcome:'verified', readback:{id:'Out1', gain_db:gain}};
          }
          if (operation === 'limiter') {
            threshold = Number(body.value);
            return {ok:true, outcome:'verified'};
          }
          throw Error('Unexpected DSP write');
        }
        if (operation === 'capabilities') return {firmware, write_channels:{'--set-gain':['Out1'], '--set-mute':[], '--set-limiter':['Out1']}};
        if (['status', 'channel-status', 'meters'].includes(operation)) {
          if (operation === 'meters' && ${unversionedMeters}) delete snapshot.settings_version;
          return {...snapshot, channels:['InA','Out1'].map(channel), preset_name:'House'};
        }
        if (operation === 'links-json') {
          const independent = channel => ({ channel, state:'independent', owner:null, members:[] });
          return {...snapshot, inputs:[independent('InA')], outputs:[independent('Out1')]};
        }
        if (operation === 'limiters-json') return {...snapshot, outputs:[{channel:'Out1',threshold_db:threshold,
          ratio:15,attack_ms:5,release_ms:150,knee_db:3,writable:true}]};
        throw Error('Unexpected DSP operation: ' + operation);
      },
    };
  }`;
  const origin = openai ? "https://faders.test" : "http://faders.test";
  if (openai) await page.route("https://api.openai.com/v1/responses", async route => {
    const headers = { "Access-Control-Allow-Origin": origin, "Access-Control-Allow-Methods": "POST",
      "Access-Control-Allow-Headers": "Authorization, Content-Type" };
    if (route.request().method() === "OPTIONS") return route.fulfill({ status: 204, headers });
    return route.fulfill({ headers, json: openai(route.request().postDataJSON()) });
  });
  await page.route(origin + "/**", async route => {
    const file = new URL(route.request().url()).pathname.slice(1) || "index.html";
    const body = file === "console-adapter.js" ? adapter : exposeAssistant && file === "assistant-panel.js" ?
      "export function mountAssistant({ faders }) { window.assistantFaders = faders; window.assistantMounted = true; }" :
      await fs.readFile(path.join(__dirname, "../web", file));
    const contentType = { ".html": "text/html", ".css": "text/css", ".json": "application/json" }[path.extname(file)];
    await route.fulfill({ body, contentType: contentType ?? "text/javascript" });
  });
  await page.goto(origin + "/?host=desktop&lang=en");
  return page;
}

async function importProfile(page) {
  await page.locator("details[data-fader-json] summary").click();
  await page.locator("[data-fader-json-input]").fill(JSON.stringify(profile));
  await page.locator("[data-fader-load-json]").click();
  await page.locator('[data-fader-control="master"]').waitFor();
}

test("the shared Faders view saves a JSON profile and verifies mapped gain and threshold on release", async context => {
  const page = await openConsole(context, true);
  await page.locator('#connection[data-state="online"]').waitFor();
  await page.locator("#nav-faders").click();
  await importProfile(page);
  await page.locator("[data-fader-capture]").click();
  await page.locator("[data-fader-enable]").click();
  await page.locator('[data-fader-mode="live"]').waitFor();
  const fader = page.locator('[data-fader-control="master"]');
  await fader.evaluate(node => {
    node.value = "-3";
    node.dispatchEvent(new Event("input", { bubbles: true }));
  });
  assert.deepEqual(await page.evaluate(() => writes), []);
  await fader.dispatchEvent("change");
  await page.waitForFunction(() => window.writes.length === 2);
  assert.deepEqual(await page.evaluate(() => writes.map(({ operation, value }) =>
    [operation, Number(value)]).sort()), [["gain", -9], ["limiter", -13.5]]);
  assert.deepEqual(await page.evaluate(() => writes.map(item => item.settings_version)), ["21", "22"]);
  const limiter = await page.evaluate(() => writes.find(item => item.operation === "limiter"));
  assert.deepEqual([limiter.arg1, limiter.arg2, limiter.arg3, limiter.arg4].map(Number), [15, 5, 150, 3]);
  await page.reload();
  await page.locator("#nav-faders").click();
  await page.locator('[data-fader-control="master"]').waitFor();
  assert.equal(await page.locator('[data-fader-mode="live"]').count(), 0);
  assert.deepEqual(await page.evaluate(() => writes), []);
});

test("the JSON profile editor opens and calculates deltas while no DSP is connected", async context => {
  const page = await openConsole(context, false);
  await page.locator("#open-offline-faders").click();
  await importProfile(page);
  await expectOfflinePreview(page);
  assert.deepEqual(await page.evaluate(() => writes), []);
});

test("leaving Faders aborts a host write waiting to dispatch", async context => {
  const page = await openConsole(context, true);
  await page.locator('#connection[data-state="online"]').waitFor();
  await page.locator("#nav-faders").click();
  await importProfile(page);
  await page.locator("[data-fader-capture]").click();
  await page.locator("[data-fader-enable]").click();
  await page.evaluate(() => { window.pauseFaderWrites = true; });
  const fader = page.locator('[data-fader-control="master"]');
  await fader.evaluate(node => {
    node.value = "-3";
    node.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await fader.dispatchEvent("change");
  await page.waitForFunction(() => window.faderWriteWaiting);
  await page.locator("#nav-overview").click();
  await page.waitForFunction(() => window.faderWriteCancelled);
  assert.deepEqual(await page.evaluate(() => writes), []);
});

test("the assistant shares the edited profile and verifies live controls only while granted", async context => {
  const page = await openConsole(context, true, { exposeAssistant: true });
  await page.waitForFunction(() => window.assistantMounted);
  assert.equal(await page.evaluate(() => Boolean(window.assistantFaders)), true);
  await page.locator('#connection[data-state="online"]').waitFor();
  const result = await page.evaluate(async profile => {
    const faders = window.assistantFaders;
    const proposal = await faders.call("dsp_propose_fader_profile", {profile_json: JSON.stringify(profile)});
    const beforeApprove = await faders.call("dsp_read_fader_profile", {});
    await faders.apply(proposal);
    const saved = await faders.call("dsp_read_fader_profile", {});
    let grantId = "no-grant";
    const run = value => faders.call("dsp_set_fader", {control_id: "master", value,
      profile_revision: saved.profile_revision, grant_id: grantId});
    let refused = false;
    try { await run(-3); } catch { refused = true; }
    const writesBeforeGrant = window.writes.length;
    await faders.enable();
    grantId = (await faders.call("dsp_read_fader_profile", {})).grant_id;
    await run(-3);
    await run(-4);
    return { beforeApprove: beforeApprove.profile, saved: saved.profile.name, refused, writesBeforeGrant,
      writes: window.writes.map(({operation, value}) => [operation, Number(value)]) };
  }, profile);
  assert.equal(result.beforeApprove, null);
  assert.equal(result.saved, profile.name);
  assert.equal(result.refused, true);
  assert.equal(result.writesBeforeGrant, 0);
  assert.deepEqual(result.writes, [["gain", -9], ["limiter", -13.5], ["gain", -10], ["limiter", -14]]);

  await page.locator("#nav-faders").click();
  await page.getByText(profile.name, { exact: true }).last().waitFor();
  await page.locator("details[data-fader-json] summary").click();
  await page.locator("[data-fader-json-input]").fill(JSON.stringify({ ...profile, name: "House edited" }));
  await page.locator("[data-fader-load-json]").click();
  const after = await page.evaluate(() => window.assistantFaders.call("dsp_read_fader_profile", {}));
  assert.equal(after.profile.name, "House edited");
  assert.equal(after.enabled, false);
  assert.equal(await page.evaluate(() => window.writes.length), 4);
});

test("a working-profile update preserves an older JSON draft and asks before replacing the new profile", async context => {
  const page = await openConsole(context, true, { exposeAssistant: true });
  await page.waitForFunction(() => window.assistantFaders);
  await page.locator("#nav-faders").click();
  await importProfile(page);
  const draft = { ...profile, name: "My draft" };
  await page.locator("[data-fader-json-input]").fill(JSON.stringify(draft));
  await page.evaluate(async profile => {
    const faders = window.assistantFaders;
    const review = await faders.call("dsp_propose_fader_profile", { profile_json: JSON.stringify(profile) });
    faders.apply(review);
  }, { ...profile, name: "New working profile" });

  await page.getByText("New working profile", {exact: true}).last().waitFor();
  let confirmed = false;
  page.once("dialog", async dialog => { confirmed = true; await dialog.dismiss(); });
  await page.locator("[data-fader-load-json]").click();
  assert.equal(confirmed, true);
  assert.equal(await page.locator("[data-fader-json-input]").inputValue(), JSON.stringify(draft));
  assert.equal(await page.evaluate(async () => (await assistantFaders.call("dsp_read_fader_profile", {})).profile.name),
    "New working profile");
});

test("OpenAI chat proposes a fader profile and sets a live control after local approval", async context => {
  const call = (name, args, index) => ({ status: "completed", output: [{ type: "function_call", name,
    arguments: JSON.stringify(args), call_id: "call_" + index }] });
  const reply = text => ({ status: "completed", output: [{ type: "message", role: "assistant",
    content: [{ type: "output_text", text }] }] });
  const output = request => JSON.parse(request.input.findLast(item => item.type === "function_call_output").output);
  const results = [];
  let step = 0;
  const page = await openConsole(context, true, { openai(request) {
    switch (++step) {
      case 1: return call("dsp_propose_fader_profile", {profile_json: JSON.stringify(profile)}, step);
      case 2: results.push(output(request)); return reply("Profile ready for review.");
      case 3: return call("dsp_read_fader_profile", {}, step);
      case 4: {
        const { profile_revision, grant_id } = output(request);
        return call("dsp_set_fader", {control_id: "master", value: -3, profile_revision, grant_id}, step);
      }
      case 5: results.push(output(request)); return reply("The DSP confirmed the change.");
      default: return reply("Unexpected request.");
    }
  } });
  await page.locator("#nav-assistant").click();
  await page.locator("#assistant-direct-key").fill("fixture-dsp-fader-key");
  await page.locator("#assistant-direct-save").click();
  const message = page.locator("#assistant-message");
  const send = page.locator("#assistant-send");
  await message.fill("Create the house master fader.");
  await send.click();
  await page.getByText("Profile ready for review.").waitFor();
  assert.equal(results[0].profile.name, "House");
  assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem("dsp408.ui.faderProfile.v1"))), null);
  await page.locator("#assistant-apply").click();
  await page.locator("#assistant-fader-enable").click();
  await page.locator("#assistant-fader-disable").waitFor();
  assert.deepEqual(await page.evaluate(() => window.writes), []);
  await message.fill("Set Master to -3 dB.");
  await send.click();
  await page.getByText("The DSP confirmed the change.").waitFor();
  assert.deepEqual(results[1].entries.map(({state}) => state), ["confirmed", "confirmed"]);
  assert.deepEqual(await page.evaluate(() => writes.map(({operation, value}) => [operation, Number(value)])),
    [["gain", -9], ["limiter", -13.5]]);
});

async function expectOfflinePreview(page) {
  const fader = page.locator('[data-fader-control="master"]');
  await fader.fill("-4");
  await page.locator("table[data-fader-preview]").waitFor();
  const rows = await page.locator("table[data-fader-preview] tbody tr").allTextContents();
  assert.equal(rows.length, 2);
  assert.match(rows[0], /[-−]4/);
  assert.match(rows[1], /[-−]2/);
  assert.equal(await page.locator('[data-fader-mode="live"]').count(), 0);
}

test("the console surface tab shows host metering and sends an explicitly enabled scene", async context => {
  const page = await openConsole(context, true, {unversionedMeters: true});
  await page.locator('#connection[data-state="online"]').waitFor();
  await page.locator("#nav-surfaces").click();
  await page.locator("#view-surfaces").getByRole("button", {name: "Load example", exact: true}).click();
  await page.getByRole("button", {name: "Open control window", exact: true}).click();
  const meter = page.locator('[data-surface-widget="level"] meter');
  await meter.waitFor();
  assert.equal(await meter.evaluate(element => element.value), -22);
  const scene = page.locator('[data-surface-scene="soundcheck"]');
  await scene.click();
  assert.deepEqual(await page.evaluate(() => writes), []);
  await page.locator("[data-surface-tools-toggle]").click();
  await page.locator("[data-surface-capture]").click();
  await page.locator("[data-surface-enable]").click();
  await scene.click();
  await page.waitForFunction(() => window.writes.length === 1);
  assert.deepEqual(await page.evaluate(() => writes.map(({operation, channel, value}) => [operation, channel, value])),
    [["gain", "Out1", "-12"]]);
  await page.locator('[data-surface-widget="gain"] .surface-widget-value', { hasText: /^-12 dB$/ }).waitFor();
});
