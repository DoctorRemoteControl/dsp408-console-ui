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

async function openConsole(context, connected, { exposeAssistant = false, openai, unversionedMeters = false,
  sharing = false, lang = "en" } = {}) {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  context.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  const adapter = `export function createHost() {
    const firmware = 'FIR408 V0113P';
    const reads = ['status','channel-status','meters','capabilities','limiters-json','links-json','input-compressors-json'];
    const identity = 'binding-1';
    let version = 21, gain = -6, threshold = -12;
    window.setExternalGain = value => { gain = value; version++; };
    window.writes = [];
    const channel = id => ({id, name:id, gain_db:id==='Out1' ? gain : 0, muted:false, phase:'normal',
      delay_ms:0, level_db:-22, clip:false, limiter_active:false});
    return {
      describe: () => ({ connected: ${connected}, label: 'Rack', transports: ['registered'], transport: 'tcp',
        deviceId: 'rack', identity, inputs: ['InA'], outputs: ['Out1'], reads, writes: ['gain', 'limiter'],
        target: {id:'rack', transport:'registered'} }),
      listTargets: () => [{id:'rack', label:'Rack'}],
      ...(${sharing} ? { getSurfacePublisher: async () => window.surfacePublisher } : {}),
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
        if (operation === 'input-compressors-json') {
          window.compressorReads = (window.compressorReads ?? 0) + 1;
          return {...snapshot, inputs:[{channel:'InA',threshold_db:-28.5,attack_ms:25}]};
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
  await page.goto(origin + "/?host=desktop&lang=" + lang);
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

for (const connected of [true, false]) {
  test(`saved surfaces open with one click on desktop and phone, connected=${connected}`, async t => {
    const page = await openConsole(t, connected);
    // Library data written before shortcuts existed.
    await page.evaluate(() => localStorage.setItem("dsp408.ui.surfaceLibrary.v1", JSON.stringify({
      selected: "house", surfaces: ["House", "Stage"].map(name => ({
        version: 1, id: name.toLowerCase(), name, columns: 2,
        profile: { version: 1, name, nodes: [], bindings: [] }, widgets: [], scenes: [],
      })),
    })));
    await page.reload();
    const desktop = page.locator(connected ? "#sidebar-slot" : "#offline-shortcuts");
    const direct = (root, name) => root.getByRole("button", { name, exact: true });
    const window = page.getByRole("dialog", { name: "Stage", exact: true });
    await direct(desktop, "Stage").click();
    await window.waitFor();
    assert.deepEqual(await page.evaluate(() => globalThis.writes), []);
    await window.getByRole("button", { name: "Close control window" }).click();
    assert.equal(await direct(desktop, "Stage").evaluate(el => el === document.activeElement), true);
    await page.setViewportSize({ width: 390, height: 844 });
    const home = page.locator(connected ? "#home-shortcuts" : "#offline-shortcuts");
    await direct(home, "Stage").click();
    await window.waitFor();
    await window.getByRole("button", { name: "Close control window" }).click();
    if (connected) {
      await page.locator("#navigation-menu").click();
      await direct(page.locator("#navigation-drawer"), "House").click();
      const house = page.getByRole("dialog", { name: "House", exact: true });
      await house.waitFor();
      assert.equal(await page.locator("#navigation-drawer").isVisible(), false);
      await house.getByRole("button", { name: "Close control window" }).click();
    }
    await page.setViewportSize({ width: 1200, height: 850 });
    await page.locator(connected ? "#nav-surfaces" : "#open-offline-surfaces").click();
    const card = page.locator('[data-surface-id="stage"]');
    await card.locator("summary").click();
    await card.getByRole("button", { name: "Unpin surface" }).click();
    assert.equal(await direct(desktop, "Stage").count(), 0);
    await page.reload();
    await direct(desktop, "House").waitFor();
    assert.equal(await direct(desktop, "Stage").count(), 0);
    await page.locator(connected ? "#nav-surfaces" : "#open-offline-surfaces").click();
    await card.locator("summary").click();
    await card.getByRole("button", { name: "Pin surface" }).click();
    await direct(desktop, "Stage").waitFor();
  });
}

test("a surface gain fader sends consecutive releases and displays the confirmed host readback", async context => {
  const page = await openConsole(context, true, {unversionedMeters: true});
  await page.locator('#connection[data-state="online"]').waitFor();
  await page.locator("#nav-surfaces").click();
  await page.locator("#view-surfaces").getByRole("button", {name: "Load example", exact: true}).click();
  await page.getByRole("button", {name: "Open control window", exact: true}).click();
  const meter = page.locator('[data-surface-widget="level"] meter');
  await meter.waitFor();
  assert.equal(await meter.evaluate(element => element.value), -22);
  const fader = page.getByRole("slider", { name: "Master trim" });
  assert.equal(await fader.getAttribute("aria-description"), "Relative adjustment");
  assert.equal(await fader.isDisabled(), true);
  assert.deepEqual(await page.evaluate(() => writes), []);
  await page.getByRole("button", { name: "Enable live", exact: true }).click();
  await page.getByRole("button", { name: "Disable live" }).waitFor();
  assert.deepEqual(await page.evaluate(() => writes), []);
  await fader.fill("-3");
  const gain = page.locator('[data-surface-widget="gain"] .surface-widget-value');
  await gain.getByText("-9 dB", { exact: true }).waitFor();
  await fader.fill("-6");
  await gain.getByText("-12 dB", { exact: true }).waitFor();
  assert.deepEqual(await page.evaluate(() => writes.map(({operation, channel, value}) => [operation, channel, value])),
    [["gain", "Out1", "-9"], ["gain", "Out1", "-12"]]);
  await page.getByRole("button", { name: "Disable live" }).click();
  assert.equal(await fader.isDisabled(), true);
  await page.getByRole("button", { name: "Close control window" }).click();
  await page.locator("#sidebar-shortcuts").getByRole("button", { name: "Soundcheck surface" }).click();
  await page.waitForFunction(() => document.querySelector('[data-surface-widget="trim"] input')?.value === "-6");
  assert.equal(await fader.isDisabled(), true);
  assert.equal(await page.evaluate(() => writes.length), 2);
  await page.getByRole("button", { name: "Enable live", exact: true }).click();
  await fader.fill("-7");
  await gain.getByText("-13 dB", { exact: true }).waitFor();
  assert.equal(await page.evaluate(() => writes.length), 3);
  await page.getByRole("button", { name: "Close control window" }).click();
  await page.evaluate(() => setExternalGain(-20));
  await page.locator("#sidebar-shortcuts").getByRole("button", { name: "Soundcheck surface" }).click();
  await page.getByText("DSP values changed. Fader positions were reset.").waitFor();
  assert.equal(await fader.inputValue(), "0");
  assert.equal(await page.evaluate(() => writes.length), 3);
  await page.getByRole("button", { name: "Enable live", exact: true }).click();
  await fader.fill("-2");
  await gain.getByText("-22 dB", { exact: true }).waitFor();
});

for (const connected of [true, false]) {
  test(`sharing a new surface saves the current layout ${connected ? "from the connected console" : "from the offline tools"}`, async t => {
    const page = await openConsole(t, connected, { sharing: true, lang: connected ? "en" : "de" });
    await page.evaluate(() => {
      window.surfacePublisher = async compiled => {
        const saved = JSON.parse(localStorage.getItem("dsp408.ui.surfaceLibrary.v1")).surfaces[0];
        window.shared = { surface: compiled.surface, saved, widget: compiled.widgets[0].label };
      };
    });
    await page.locator(connected ? "#nav-surfaces" : "#open-offline-surfaces").click();
    await page.getByRole("button", { name: connected ? "New surface" : "Neue Bedienoberfläche" }).click();
    const editor = page.getByRole("dialog");
    await editor.getByRole("button", { name: connected ? "Add fader" : "Fader hinzufügen", exact: true }).click();
    await editor.getByLabel(connected ? "Element label" : "Elementbeschriftung").fill("FOH");
    const toolbar = editor.locator("header").filter({ has: page.getByRole("button", {
      name: connected ? "Save surface" : "Bedienoberfläche speichern", exact: true,
    }) });
    assert.equal(await toolbar.count(), 1);
    await toolbar.getByRole("button", { name: connected ? "Share" : "Freigeben", exact: true }).click();
    const { surface, saved, widget } = await page.evaluate(() => window.shared);
    assert.deepEqual(surface, saved);
    assert.equal(widget, "FOH");
    assert.equal(await editor.isVisible(), true);
    assert.deepEqual(await page.evaluate(() => writes), []);
  });
}

test("sharing requires applied edits and the current browser copy, and permits retry after cancel or failure", async t => {
  const page = await openConsole(t, false, { sharing: true });
  await page.evaluate(() => {
    window.shareAttempts = 0;
    window.surfacePublisher = async () => {
      ++window.shareAttempts;
      if (window.shareAttempts === 1) return false;
      if (window.shareAttempts === 2) throw Error("Permission expired");
    };
  });
  await page.locator("#open-offline-surfaces").click();
  await page.getByRole("button", { name: "New surface" }).click();
  const editor = page.getByRole("dialog");
  const share = editor.getByRole("button", { name: "Share", exact: true });
  const result = editor.locator(".surface-editor-shell > [role=status]");
  const name = editor.getByLabel("Surface name", { exact: true });
  await name.fill(" ");
  await share.click();
  assert.equal(await name.evaluate(field => field.validity.valid), false);
  await name.fill("Stage");
  await name.press("Tab");
  await editor.getByText("Surface JSON", { exact: true }).click();
  const json = editor.getByRole("textbox", { name: "Surface JSON" });
  const savedJson = await json.inputValue();
  await json.fill("{");
  await share.click();
  assert.match(await result.innerText(), /Apply the JSON changes/);
  await json.fill(savedJson);
  await editor.getByRole("button", { name: "Add fader", exact: true }).click();
  const targets = editor.locator(".surface-target-form");
  await targets.getByLabel("Target function").selectOption("Limiter");
  await targets.getByLabel("Target parameter").selectOption("limiter-threshold");
  await share.click();
  assert.match(await result.innerText(), /Add DSP target/);
  await targets.getByRole("button", { name: "Add DSP target" }).click();
  await editor.getByText("Advanced", { exact: true }).click();
  await editor.getByLabel("Node label").fill("Additional control");
  await share.click();
  assert.match(await result.innerText(), /Add node/);
  await editor.getByRole("button", { name: "Add node", exact: true }).click();
  await editor.getByLabel("Binding source").selectOption("node1");
  await share.click();
  assert.match(await result.innerText(), /Add binding/);
  await editor.getByRole("button", { name: "Add binding", exact: true }).click();
  await editor.getByText("Scenes", { exact: true }).click();
  const sceneName = editor.getByLabel("Scene name", { exact: true });
  await sceneName.fill("Quiet");
  await share.click();
  assert.match(await result.innerText(), /Add scene/);
  assert.equal(await page.evaluate(() => window.shareAttempts), 0);
  await editor.getByRole("button", { name: "Add scene", exact: true }).click();

  await share.click();
  assert.doesNotMatch(await result.innerText(), /Surface shared/);
  assert.equal(await share.isEnabled(), true);
  await share.click();
  assert.equal(await result.innerText(), "Permission expired");
  await share.click();
  await result.getByText("Surface shared", { exact: true }).waitFor();
  await page.evaluate(() => {
    const key = "dsp408.ui.surfaceLibrary.v1";
    const library = JSON.parse(localStorage.getItem(key));
    library.surfaces[0].name = "Another tab";
    localStorage.setItem(key, JSON.stringify(library));
  });
  await share.click();
  assert.match(await result.innerText(), /changed in another tab/);
  assert.equal(await page.evaluate(() => window.shareAttempts), 3);
});

test("sharing keeps a visible pending DSP target across a fader rename until it is applied", async t => {
  const page = await openConsole(t, false, { sharing: true });
  await page.evaluate(() => {
    window.publications = [];
    window.surfacePublisher = async ({ surface }) => window.publications.push(surface);
  });
  await page.locator("#open-offline-surfaces").click();
  await page.getByRole("button", { name: "New surface" }).click();
  const editor = page.getByRole("dialog");
  const addFader = editor.getByRole("button", { name: "Add fader", exact: true });
  const share = editor.getByRole("button", { name: "Share", exact: true });
  const label = editor.getByLabel("Element label");
  const targets = editor.locator(".surface-target-form");
  const parameter = targets.getByLabel("Target parameter");
  const addTarget = targets.getByRole("button", { name: "Add DSP target" });
  const result = editor.locator(".surface-editor-shell > [role=status]");

  await addFader.click();
  await targets.getByLabel("Target function").selectOption("Limiter");
  await parameter.selectOption("limiter-threshold");
  await label.fill("Limit");
  await label.press("Tab");
  assert.equal(await parameter.inputValue(), "limiter-threshold");
  await share.click();
  assert.match(await result.innerText(), /Add DSP target/);
  assert.deepEqual(await page.evaluate(() => window.publications), []);
  await addTarget.click();
  await share.click();
  const [first] = await page.evaluate(() => window.publications);
  assert.deepEqual(first.profile.bindings.map(({ channel, parameter }) => [channel, parameter]),
    [["Out1", "limiter-threshold"]]);

  await addFader.click();
  await targets.getByLabel("Target function").selectOption("Limiter");
  await parameter.selectOption("limiter-threshold");
  await addTarget.click();
  const combine = editor.getByRole("button", { name: "Add offsets" });
  await combine.waitFor();
  await label.fill("Second");
  await label.press("Tab");
  await share.click();
  assert.match(await result.innerText(), /Add offsets/);
  await editor.getByRole("button", { name: "Edit Limit", exact: true }).click();
  await share.click();
  assert.equal(await page.evaluate(() => window.publications.length), 2);
});

test("hosts without a surface publisher retain the local editor", async t => {
  for (const sharing of [false, true]) {
    const page = await openConsole(t, false, { sharing });
    await page.locator("#open-offline-surfaces").click();
    await page.getByRole("button", { name: "New surface" }).click();
    const editor = page.getByRole("dialog");
    assert.equal(await editor.getByRole("button", { name: "Share", exact: true }).count(), 0);
    await editor.getByRole("button", { name: "Save surface" }).click();
    await editor.getByText("Surface saved in this browser", { exact: true }).waitFor();
  }
});

test("two read-only input compressor tiles show the current threshold and attack from one DSP read", async t => {
  const page = await openConsole(t, true);
  await page.locator('#connection[data-state="online"]').waitFor();
  await page.locator("#nav-surfaces").click();
  const surface = { version: 1, id: "compressor", name: "Compressor readings", scenes: [],
    profile: { version: 1, name: "Readings", nodes: [], bindings: [] },
    widgets: ["threshold", "attack"].map(id =>
      ({ id, type: "value", channel: "InA", parameter: "compressor-" + id, label: id })) };
  await page.locator("#view-surfaces input[type=file]").setInputFiles({
    name: "readings.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(surface)),
  });
  await page.getByRole("button", { name: "Open control window", exact: true }).click();
  await page.locator('[data-surface-widget="threshold"]').getByText("-28.5 dB").waitFor();
  await page.locator('[data-surface-widget="attack"]').getByText("25 ms").waitFor();
  assert.equal(await page.evaluate(() => window.compressorReads), 1);
  assert.deepEqual(await page.evaluate(() => writes), []);
});
