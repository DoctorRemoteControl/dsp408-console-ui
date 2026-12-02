const { navigate } = require("./console-navigation.js");
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const { chromium } = require("playwright-core");

const proposal = {
  proposal_id: "proposal-1", firmware: "DSP408 V0104", channel: "Out2", pass: "hp",
  filters: { hp: { frequency_hz: 261.8235307051557, mode: "bw12" }, lp: { frequency_hz: 2900, mode: "bs18" } },
  original: { frequency_hz: 261.8235307051557, mode: "bw12" }, desired: { frequency_hz: 120, mode: "lr24" },
};
const initialRevision = "00000000000000000000000000000001";
const grantId = "00000000000000000000000000000002";
const faderCommand = { name: "dsp_set_fader", expires_in_ms: 25000,
  arguments: { control_id: "new-fader", value: -2, profile_revision: initialRevision, grant_id: grantId } };
const faderProposal = {
  proposal_id: "fader-proposal-1", profile: { version: 1, name: "Monitor" }, previous_name: "Stage", profile_revision: initialRevision,
  targets: [{ deviceId: "@selected", channel: "Out2", parameter: "gain",
    current: { source: "old-fader", default_value: -3, offset: 0 },
    proposed: { source: "new-fader", default_value: 0, offset: 0, example: { control_id: "new-fader", value: -2, offset: -2 } } }],
};
const faderResult = {
  control_id: "new-fader", value: -2, profile_revision: initialRevision, suspended: true,
  error: "The console could not complete the DSP tool.", error_code: "device_error",
  entries: [
    { source: "new-fader", deviceId: "test-dsp", channel: "Out2", parameter: "gain",
      offset: -2, baseline: -3, requested: -5, current: -5, state: "confirmed" },
    { source: "new-fader", deviceId: "test-dsp", channel: "Out3", parameter: "limiter-threshold",
      offset: -2, baseline: -5, requested: -7, current: -5, state: "not-sent" },
  ],
};
const profileArguments = (profile = faderProposal.profile) => ({ profile_json: JSON.stringify(profile) });

async function openPanel(context, consoleUrl = "https://console.test/?lang=de", config = {}) {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  context.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 375, height: 812 } });
  page.setDefaultTimeout(4000);
  const commands = [], requests = [];
  let rejectPoll = false, expiredResult, sessionKey = false, savedKey = Boolean(config.saved);
  const status = () => ({
    key_source: sessionKey ? "session" : savedKey ? "saved" : config.environment ? "environment" : "none",
    can_remember: config.canRemember !== false, has_saved_key: savedKey,
  });
  const companion = "https://companion.test";
  await page.route("**/*", async route => {
    const request = route.request(), url = new URL(request.url());
    if (url.origin !== new URL(consoleUrl).origin) {
      const headers = { "Access-Control-Allow-Origin": new URL(consoleUrl).origin,
        "Access-Control-Allow-Methods": "POST", "Access-Control-Allow-Headers": "Authorization, Content-Type" };
      if (request.method() === "OPTIONS") return route.fulfill({ status: 204, headers });
      const payload = request.postDataJSON();
      requests.push({ origin: url.origin, endpoint: url.pathname, token: request.headers().authorization, payload });
      if (url.origin === "https://api.openai.com" && url.pathname === "/v1/responses" && config.openai) {
        return route.fulfill({ headers, json: await config.openai(payload) });
      }
      if (url.origin !== companion) return route.abort();
      if (url.pathname === "/v1/attach") return route.fulfill({ headers, json: { session: config.session || "test-session" } });
      if (url.pathname === "/v1/settings") {
        if (config.beforeSettings) await config.beforeSettings(payload);
        if (config.settingsUnavailable) return route.fulfill({ status: 503, headers, json: { error: "Unavailable" } });
        if (payload.action === "set") {
          if (payload.scope === "saved") savedKey = true;
          sessionKey = payload.scope === "session";
        } else if (payload.action === "remove") {
          if (payload.scope === "saved") savedKey = false;
          else sessionKey = false;
        }
        return route.fulfill({ headers, json: status() });
      }
      if (url.pathname === "/v1/detach") sessionKey = false;
      if (url.pathname === "/v1/poll") {
        if (rejectPoll) return route.fulfill({ status: 409, headers, json: { error: "Console session is no longer active." } });
        const job = commands.shift() || {};
        if (config.beforePoll) await config.beforePoll(job);
        return route.fulfill({ headers, json: job });
      }
      if (url.pathname === "/v1/result" && config.beforeResult) await config.beforeResult(payload);
      if (url.pathname === "/v1/result" && payload.id === expiredResult)
        return route.fulfill({ status: 409, headers, json: { error: "Tool request is no longer pending." } });
      if (url.pathname === "/v1/chat") return route.fulfill({ headers, json: { text: "<b>123 Hz</b>" } });
      return route.fulfill({ headers, json: {} });
    }
    // Use the real screen, language and panel; replace the physical DSP and network startup.
    const file = url.pathname.slice(1) || "index.html";
    if (config.fullConsole && file === "console-adapter.js") return route.fulfill({ contentType: "text/javascript", body: `
      export function createHost() {
        const firmware = "DSP408 V0104", channel = "Out2";
        const channels = [{id:channel,name:"Sub",gain_db:0,phase:"normal",muted:false,delay_ms:0,level_db:-20,clip:false}];
        window.deviceWrites = [];
        window.deviceVersion = "7";
        const filters = ${JSON.stringify(proposal.filters)};
        return {
          describe: () => ({connected:true,label:"Studio",identity:"test-device",inputs:[],outputs:[channel],transports:[],
            reads:["status","capabilities","crossovers-json"],writes:["crossover"]}),
          request(op, {method, body}) {
            if (method === "POST") window.deviceWrites.push({op, body});
            if (op === "crossover" && method === "POST") {
              // The 120 Hz request maps to the 119.36 Hz firmware selector.
              filters[body.value] = {frequency_hz:119.36,mode:body.arg2};
              return {ok:true,readback:{channel,...filters}};
            }
            if (op === "status") return {firmware,channels,settings_version:window.deviceVersion};
            if (op === "capabilities") return {firmware,write_channels:{"--set-crossover":[channel],"--set-gain":[],"--set-mute":[]}};
            if (op === "crossovers-json") return {firmware,settings_version:window.deviceVersion,
              outputs:[{channel, ...filters}], output_links:[{channel,state:"independent",owner:null,members:[]}]};
            throw Error("Unknown test operation " + op);
          },
        };
      }
    ` });
    if (!config.fullConsole && file === "app.js") return route.fulfill({ contentType: "text/javascript", body: `
      import { initLanguage } from "./i18n.js";
      initLanguage();
      window.applied = [];
      window.called = [];
      const device = {
        async call(name, args) {
          window.called.push([name, args]);
          if (name === "dsp_propose_crossover") return ${JSON.stringify(proposal)};
          const error = new Error("Private diagnostic fixture");
          error.code = name === "scoped-read" ? "read_only" : "internal-fixture";
          throw error;
        },
        async apply(proposal) {
          window.applied.push(proposal);
          return {channel:"Out2", pass:"hp", firmware:"DSP408 V0104", actual:{frequency_hz:119.8, mode:"lr24"}};
        },
      };
      const { mountAssistant } = await import("./assistant-panel.js");
      ${config.faders ? `
        let enabled = false, revision = 1, listener;
        window.faderCalls = [];
        const currentRevision = () => String(revision).padStart(32, "0");
        window.changeFaderProfile = () => { revision++; listener(); };
        const faders = {
          status: () => ({
            enabled, canEnable: true, profile_name: "Stage", device_id: "test-dsp", profile_revision: currentRevision(),
          }),
          subscribe(onChange) { listener = onChange; },
          async enable() { enabled = true; listener(); },
          disable() { enabled = false; listener(); },
          async call(name, args, { signal, expiresAt } = {}) {
            if (name === "dsp_propose_fader_profile") return {
              ...${JSON.stringify(faderProposal)}, profile: JSON.parse(args.profile_json), profile_revision: currentRevision(),
            };
            if (name === "dsp_set_fader") window.faderCalls.push({ expiresAt });
            if (name === "dsp_set_fader" && enabled && args.profile_revision === currentRevision() &&
                args.grant_id === ${JSON.stringify(grantId)} && args.control_id === "new-fader" && args.value === -2) {
              if (${Boolean(config.waitForFaderAbort)} && !signal?.aborted)
                await new Promise(resolve => signal?.addEventListener("abort", resolve, { once: true }));
              this.disable();
              return ${JSON.stringify(faderResult)};
            }
            throw Object.assign(new Error("Private diagnostic fixture"), { code: "fader_permission_required" });
          },
          async apply(proposal) { window.applied.push(proposal); window.changeFaderProfile(); },
        };
        mountAssistant({ device, faders });
      ` : "mountAssistant({ device });"}
      // The app normally reveals these views via navigation. Exercise both halves of the controller.
      document.getElementById("assistant-settings").open = true;
      for (const id of ["view-diagnostics", "view-assistant"]) {
        const view = document.getElementById(id);
        if (view) view.hidden = false;
      }
      window.ready = true;
    ` });
    const body = await fs.readFile(path.join(__dirname, "../web", file)).catch(() => null);
    if (!body) return route.fulfill({ status: 404, body: "" });
    return route.fulfill({ body, contentType: file.endsWith(".html") ? "text/html" :
      file.endsWith(".css") ? "text/css" : file.endsWith(".json") ? "application/json" : "text/javascript" });
  });
  await page.goto(consoleUrl);
  if (config.fullConsole) await page.locator("#assistant-direct-form:not([hidden])").waitFor({ state: "attached" });
  else await page.waitForFunction(() => window.ready);
  const panel = page.locator("main");
  return { page, panel, requests, commands, companion,
    rejectPoll() { rejectPoll = true; }, expireResult(id) { expiredResult = id; } };
}

async function openMcp(panel) {
  const mcp = panel.locator("#assistant-mcp");
  if (!await mcp.evaluate(details => details.open)) await mcp.locator("summary").click();
}

async function pair(panel, url, token = "fixture-token") {
  await openMcp(panel);
  await panel.getByLabel("Companion-Adresse").fill(url);
  await panel.getByLabel("Kopplungstoken").fill(token);
  await panel.getByRole("button", { name: "Koppeln", exact: true }).click();
  await panel.locator("#assistant-connection").getByText(/Gekoppelt mit/).waitFor();
}

test("fader proposals share the local review slot and display the binding preview before saving", async context => {
  const { page, panel, commands, requests, companion } = await openPanel(context, undefined, { faders: true });
  await pair(panel, companion);
  commands.push({ id: "profile", name: "dsp_propose_fader_profile", arguments: profileArguments() });
  const review = panel.locator("#assistant-review");
  await review.waitFor();
  const preview = review.locator(".assistant-fader-review");
  const text = await preview.innerText();
  for (const binding of ["Out2", "old-fader", "new-fader", "Stage", "Monitor", "0 dB", "-2 dB"]) assert(text.includes(binding));
  await preview.getByText("Profil-JSON", { exact: true }).click();
  assert.deepEqual(JSON.parse(await preview.locator("pre").innerText()), faderProposal.profile);
  assert.deepEqual(await page.evaluate(() => window.applied), []);
  commands.push({ id: "blocked", name: "dsp_propose_crossover", arguments: {} });
  await page.waitForResponse(response => response.url().endsWith("/v1/result") && response.request().postDataJSON().id === "blocked");
  assert.equal(requests.find(({ payload }) => payload.id === "blocked").payload.error, "proposal_pending");
  await review.locator("#assistant-apply").click();
  await review.waitFor({ state: "hidden" });
  assert.deepEqual(await page.evaluate(() => window.applied), [faderProposal]);
  assert.match(await panel.locator("#assistant-readback").innerText(), /Monitor/);
});

test("editing the working profile releases the pending assistant review", async context => {
  const { page, panel, commands, companion } = await openPanel(context, undefined, { faders: true });
  await pair(panel, companion);
  commands.push({ id: "profile", name: "dsp_propose_fader_profile", arguments: profileArguments() });
  const review = panel.locator("#assistant-review");
  await review.waitFor();
  await page.evaluate(() => window.changeFaderProfile());
  await review.waitFor({ state: "hidden" });
  commands.push({ id: "crossover", name: "dsp_propose_crossover", arguments: {} });
  await review.locator("canvas").waitFor();
  assert.deepEqual(await page.evaluate(() => window.applied), []);
});

test("fader reviews never store a known credential even if it is entered after the proposal", async context => {
  const { page, panel, commands, requests, companion } = await openPanel(context, undefined, { faders: true });
  await pair(panel, companion);
  commands.push({ id: "credential", name: "dsp_propose_fader_profile",
    arguments: profileArguments({ ...faderProposal.profile, name: "fixture-token" }) });
  await page.waitForResponse(response => response.url().endsWith("/v1/result") && response.request().postDataJSON().id === "credential");
  assert.equal(requests.find(({ payload }) => payload.id === "credential").payload.error, "invalid_arguments");
  assert(!await panel.locator("#assistant-review").isVisible());

  const key = "fixture-future-key";
  commands.push({ id: "profile", name: "dsp_propose_fader_profile", arguments: profileArguments({ ...faderProposal.profile, name: key }) });
  const review = panel.locator("#assistant-review");
  await review.waitFor();
  await panel.locator("#assistant-direct-key").fill(key);
  await panel.locator("#assistant-direct-save").click();
  if (await review.isVisible()) await review.locator("#assistant-apply").click();
  await review.waitFor({ state: "hidden" });
  assert.deepEqual(await page.evaluate(() => window.applied), []);
});

test("paired fader commands require local permission and expose the partial DSP result", async context => {
  const { page, panel, commands, requests, companion } = await openPanel(context, undefined, { faders: true });
  const status = panel.locator("#assistant-fader-permission");
  const enable = panel.locator("#assistant-fader-enable");
  await pair(panel, companion);
  commands.push({ id: "denied", ...faderCommand });
  await page.waitForResponse(response => response.url().endsWith("/v1/result") && response.request().postDataJSON().id === "denied");
  assert.equal(requests.find(({ payload }) => payload.id === "denied").payload.error, "fader_permission_required");
  await enable.click();
  await status.getByText(/Stage.*test-dsp/).waitFor();
  commands.push({ id: "partial", ...faderCommand });
  const result = panel.locator(".assistant-fader-result");
  await result.waitFor();
  const text = await result.innerText();
  assert.match(text, /Out2.*-5 dB.*Bestätigt/is);
  assert.match(text, /Out3.*-7 dB.*Nicht gesendet/is);
  assert.match(text, /unterbrochen/i);
  await enable.click();
  await panel.locator("#assistant-fader-disable").click();
  await enable.waitFor();
  await enable.click();
  await panel.locator("#assistant-disconnect").click();
  await pair(panel, companion);
  await enable.waitFor();
  assert(!(await status.innerText()).includes("Stage"));
});

test("paired fader jobs that are expired or missing a deadline never reach the DSP", async context => {
  const { page, panel, commands, requests, companion } = await openPanel(context, undefined, {
    faders: true,
    beforePoll: ({ id }) => id === "transit" && new Promise(resolve => setTimeout(resolve, 100)),
  });
  await pair(panel, companion);
  await panel.locator("#assistant-fader-enable").click();
  commands.push(
    { id: "expired", ...faderCommand, expires_in_ms: 0 },
    { id: "missing", ...faderCommand, expires_in_ms: undefined },
    { id: "transit", ...faderCommand, expires_in_ms: 30 },
  );
  await page.waitForResponse(response => response.url().endsWith("/v1/result") && response.request().postDataJSON().id === "transit");
  assert.deepEqual(await page.evaluate(() => window.faderCalls), []);
  assert.deepEqual(requests.filter(({ payload }) => ["expired", "missing", "transit"].includes(payload.id)).map(({ payload }) => payload.error),
    ["stale", "stale", "stale"]);
  assert(await panel.locator("#assistant-disconnect").isVisible());
  assert(await panel.locator("#assistant-fader-disable").isVisible());
});

test("an expiring paired fader job shows confirmed work and the companion stays connected", async context => {
  const { page, panel, commands, requests, companion } = await openPanel(context, undefined, { faders: true, waitForFaderAbort: true });
  await pair(panel, companion);
  await panel.locator("#assistant-fader-enable").click();
  const now = Date.now();
  commands.push({ id: "slow", ...faderCommand, expires_in_ms: 700 });
  const result = panel.locator(".assistant-fader-result");
  await result.getByText(/Bestätigt.*Nicht gesendet/s).waitFor();
  const [{ expiresAt }] = await page.evaluate(() => window.faderCalls);
  assert(expiresAt > now && expiresAt < now + 1500);
  assert(!requests.some(({ payload }) => payload.id === "slow"));
  commands.push({ id: "after", name: "dsp_propose_crossover", arguments: {} });
  await panel.locator("#assistant-review canvas").waitFor();
  assert(await panel.locator("#assistant-disconnect").isVisible());
});

test("submitting a companion key clears an already staged profile containing that key", async context => {
  const { page, panel, commands, companion } = await openPanel(context, undefined, { faders: true });
  await pair(panel, companion);
  const key = "fixture-future-companion-key";
  commands.push({ id: "profile", name: "dsp_propose_fader_profile", arguments: profileArguments({ ...faderProposal.profile, name: key }) });
  const review = panel.locator("#assistant-review");
  await review.waitFor();
  await panel.locator("#assistant-key").fill(key);
  await panel.locator("#assistant-key-save").click();
  await panel.locator("#assistant-chat").waitFor();
  if (await review.isVisible()) await review.locator("#assistant-apply").click();
  await review.waitFor({ state: "hidden" });
  assert.deepEqual(await page.evaluate(() => window.applied), []);
});

test("pairing alone shares no API key; only the local apply button submits the reviewed values", async context => {
  const { page, panel, commands, requests, companion } = await openPanel(context);
  assert.deepEqual(requests, []);
  const inputs = panel.locator('input[type="password"]');
  assert.equal(await inputs.count(), 3);
  assert(await panel.locator("#view-assistant input[type=password]").isVisible());
  await pair(panel, companion);
  commands.push({ id: "r1", name: "dsp_propose_crossover", arguments: { channel: "Out2", pass: "hp", frequency_hz: 120, mode: "lr24" } });
  const review = panel.getByRole("region", { name: "Änderung prüfen" });
  await review.waitFor();
  assert.match(await review.locator("#assistant-original").textContent(), /261,82 Hz.*BW12/i);
  await review.getByText(/120 Hz.*LR24/i).waitFor();
  assert.match(await review.innerText(), /Out2.*Hochpass/);
  assert.equal(await page.evaluate(() => window.applied.length), 0);
  const chart = review.getByRole("img", { name: /IIR-Frequenzgang.*Entwurf/ });
  assert.equal(await chart.count(), 1, "review overlays the confirmed and proposed crossover responses");
  const curves = await chart.evaluate(async canvas => {
    const { createCrossoverPlot } = await import("./settings-crossover-plot.js");
    const getImage = (pair, draft) => {
      const reference = document.createElement("div");
      canvas.closest("figure").parentNode.append(reference);
      createCrossoverPlot(reference, { canDrag: () => false })({ pair, draft });
      const png = reference.querySelector("canvas").toDataURL();
      reference.remove();
      return png;
    };
    const baseline = { hp: { frequency_hz: 261.8235307051557, mode: "bw12" }, lp: { frequency_hz: 2900, mode: "bs18" } };
    const draft = { ...baseline, hp: { frequency_hz: 120, mode: "lr24" } };
    const actual = canvas.toDataURL();
    return {
      correct: actual === getImage(baseline, draft),
      visibleChange: actual !== getImage(baseline),
      preservedLowPass: actual !== getImage(baseline, { ...draft, lp: { frequency_hz: 2900, mode: "bypass" } }),
      fits: canvas.getBoundingClientRect().right <= document.documentElement.clientWidth,
    };
  });
  assert.deepEqual(curves, { correct: true, visibleChange: true, preservedLowPass: true, fits: true });
  assert.equal(await review.locator(".crossover-plot-point").count(), 0);
  await review.getByRole("button", { name: "Übernehmen", exact: true }).click();
  await panel.getByText(/119,8 Hz.*LR24/i).waitFor();
  assert.deepEqual(await page.evaluate(() => window.applied), [proposal]);
  assert.equal(await panel.locator("canvas").count(), 0);
  commands.push({ id: "draft-to-discard", name: "dsp_propose_crossover", arguments: {} });
  await chart.waitFor();
  await review.getByRole("button", { name: "Verwerfen", exact: true }).click();
  assert.equal(await panel.locator("canvas").count(), 0);
  assert.deepEqual(await page.evaluate(() => window.applied), [proposal]);

  await panel.locator("#assistant-key").fill("fixture-chat-key");
  await panel.locator("#assistant-key-save").click();
  await panel.locator("#assistant-key-replace").waitFor();
  assert.equal(await panel.locator("#assistant-key").inputValue(), "");
  assert.equal(await panel.getByLabel("Modell", { exact: true }).inputValue(), "gpt-5.4-mini");
  await panel.getByLabel("Modell", { exact: true }).fill("chosen-model");
  await panel.getByLabel("Nachricht", { exact: true }).fill("Wie steht die Weiche?");
  await panel.getByRole("button", { name: "Senden", exact: true }).click();
  await panel.getByText("<b>123 Hz</b>", { exact: true }).waitFor();
  const result = requests.find(item => item.endpoint === "/v1/result");
  assert.deepEqual(result.payload, { session: "test-session", id: "r1", result: proposal });
  assert.deepEqual(requests.find(item => item.endpoint === "/v1/chat").payload,
    { session: "test-session", model: "chosen-model", message: "Wie steht die Weiche?" });
  assert(requests.every(item => item.token === "Bearer fixture-token" && item.origin === companion));
  assert.deepEqual(requests.filter(item => item.endpoint === "/v1/settings").map(item => item.payload), [
    { session: "test-session", action: "status" },
    { session: "test-session", action: "set", scope: "session", key: "fixture-chat-key" },
  ]);
  assert(requests.filter(item => item.endpoint !== "/v1/settings").every(item => !JSON.stringify(item).includes("fixture-chat-key")));
  assert.equal(await panel.getByLabel("Companion-Adresse").isDisabled(), true);
  const detached = page.waitForResponse(response => response.url().endsWith("/v1/detach"));
  await panel.getByRole("button", { name: "Verbindung trennen" }).click();
  await detached;
  await panel.getByRole("button", { name: "Koppeln", exact: true }).waitFor();
  assert.deepEqual(await inputs.evaluateAll(nodes => nodes.map(node => node.value)), ["", "", ""]);
  assert(!await panel.getByText("<b>123 Hz</b>", { exact: true }).isVisible());
  assert(!await page.evaluate(() => [...Object.values(localStorage), ...Object.values(sessionStorage)].some(value => value.includes("fixture-"))));
  assert(requests.some(item => item.endpoint === "/v1/detach" && item.payload.session === "test-session"));
});

test("credential entry requires a trusted console and pairing rejects insecure or credential-bearing destinations", async context => {
  const { panel, requests } = await openPanel(context);
  await openMcp(panel);
  for (const url of ["http://192.168.0.1:17840", "https://user@companion.test", "https://companion.test/?key=secret"]) {
    await panel.getByLabel("Companion-Adresse").fill(url);
    await panel.getByLabel("Kopplungstoken").fill("fixture-token");
    await panel.getByRole("button", { name: "Koppeln", exact: true }).click();
    await panel.getByText(/HTTPS-Adresse.*127\.0\.0\.1/).waitFor();
  }
  assert.deepEqual(requests, []);
  const insecure = await openPanel(context, "http://lan-console.test/?lang=en");
  await openMcp(insecure.panel);
  assert(await insecure.panel.getByLabel("Pairing token").isDisabled());
  assert(await insecure.panel.locator("#assistant-key").isDisabled());
  assert(await insecure.panel.locator("#assistant-direct-key").isDisabled());
  assert(await insecure.panel.getByRole("button", { name: "Pair", exact: true }).isDisabled());
  assert.match(await insecure.panel.innerText(), /HTTPS/);
});

test("a failed tool returns an error and losing the companion lease clears pending approval and credentials", async context => {
  const { page, panel, commands, requests, companion, rejectPoll } = await openPanel(context);
  await pair(panel, companion);
  await panel.locator("#assistant-key").fill("fixture-chat-key");
  commands.push({ id: "r2", name: "bogus", arguments: {} },
    { id: "r3", name: "dsp_propose_crossover", arguments: {} });
  await panel.getByRole("region", { name: "Änderung prüfen" }).waitFor();
  const report = requests.find(item => item.endpoint === "/v1/result" && item.payload.id === "r2");
  assert.equal(report.payload.error, "device_error");
  rejectPoll();
  await panel.getByRole("button", { name: "Koppeln", exact: true }).waitFor();
  assert(!await panel.getByRole("region", { name: "Änderung prüfen" }).isVisible());
  assert.deepEqual(await panel.locator('input[type="password"]').evaluateAll(nodes => nodes.map(node => node.value)), ["", "", ""]);
  assert.equal(await page.evaluate(() => window.applied.length), 0);
});

test("a tool timeout retires its proposal while the console remains paired for later reads", async context => {
  const { page, panel, commands, requests, companion, expireResult } = await openPanel(context);
  expireResult("late");
  await pair(panel, companion);
  commands.push({ id: "late", name: "dsp_propose_crossover", arguments: {} },
    { id: "next", name: "another-tool", arguments: {} });
  await page.waitForFunction(() => window.called.some(([name]) => name === "another-tool"));
  assert(await panel.getByRole("button", { name: "Verbindung trennen" }).isVisible());
  assert(!await panel.getByRole("region", { name: "Änderung prüfen" }).isVisible());
  assert(requests.some(item => item.endpoint === "/v1/result" && item.payload.id === "late"));
});

test("only public tool error codes leave the panel, including refusal to replace an open review", async context => {
  const { panel, commands, requests, companion, page } = await openPanel(context);
  await pair(panel, companion);
  commands.push({ id: "local-error", name: "scoped-read", arguments: {} },
    { id: "first-proposal", name: "dsp_propose_crossover", arguments: {} },
    { id: "second-proposal", name: "dsp_propose_crossover", arguments: {} });
  await page.waitForResponse(response => response.url().endsWith("/v1/result") &&
    response.request().postDataJSON()?.id === "second-proposal");
  const failures = requests.filter(r => r.endpoint === "/v1/result" && r.payload.error).map(r => r.payload.error);
  assert.deepEqual(failures, ["read_only", "proposal_pending"]);
  assert(!JSON.stringify(requests).includes("Private diagnostic fixture"));
  assert.equal(await page.evaluate(() => window.called.filter(([name]) => name === "dsp_propose_crossover").length), 1);
});

test("an explicit saved key survives re-pairing and removal restores the companion environment key", async context => {
  const { page, panel, requests, companion } = await openPanel(context, undefined, { environment: true });
  const key = panel.locator("#assistant-key"), replace = panel.locator("#assistant-key-replace");
  const remove = panel.locator("#assistant-key-remove"), remember = panel.locator("#assistant-remember");
  await pair(panel, companion);
  await panel.locator("#assistant-key-status").getByText(/Umgebungsvariable/).waitFor();
  assert.equal(await remove.isVisible(), false);
  await replace.click();
  assert.equal(await remember.isChecked(), false);
  await key.fill("fixture-cancelled");
  await panel.locator("#assistant-key-cancel").click();
  assert.equal(await key.inputValue(), "");
  assert.equal(requests.filter(item => item.payload.action === "set").length, 0);
  await replace.click();
  await key.fill("fixture-saved");
  await remember.check();
  await panel.locator("#assistant-key-save").click();
  await panel.locator("#assistant-key-status").getByText(/gespeichert/i).waitFor();
  assert.equal(await key.inputValue(), "");
  await panel.locator("#assistant-disconnect").click();
  await pair(panel, companion);
  await panel.locator("#assistant-key-status").getByText(/gespeichert/i).waitFor();
  assert.equal(await key.isVisible(), false);
  await remove.click();
  await panel.locator("#assistant-key-status").getByText(/Umgebungsvariable/).waitFor();
  assert.equal(await remove.isVisible(), false);
  assert(await panel.locator("#assistant-message").isVisible());
  assert.deepEqual(requests.filter(item => item.payload.action === "remove").map(item => item.payload), [
    { session: "test-session", action: "remove", scope: "saved" },
  ]);
  assert(!await page.evaluate(() => document.body.textContent.includes("fixture-saved")));
});

test("with no OS key store a user can set and remove a session key and still use MCP", async context => {
  const { panel, requests, companion } = await openPanel(context, undefined, { canRemember: false });
  const setup = panel.locator("#assistant-setup"), chat = panel.locator("#assistant-compose");
  await setup.waitFor();
  assert.equal(await chat.isVisible(), false);
  await pair(panel, companion);
  await panel.locator("#assistant-key").waitFor();
  assert(await setup.isVisible());
  assert(await panel.locator("#assistant-direct-key").isVisible());
  assert.equal(await panel.locator("#assistant-remember").isVisible(), false);
  await panel.locator("#assistant-key").fill("fixture-session");
  await panel.locator("#assistant-key-save").click();
  await chat.waitFor();
  await panel.locator("#assistant-key-remove").click();
  await panel.locator("#assistant-key").waitFor();
  assert.equal(await chat.isVisible(), false);
  assert(await panel.locator("#assistant-disconnect").isVisible());
  assert.deepEqual(requests.find(item => item.payload.action === "remove").payload,
    { session: "test-session", action: "remove", scope: "session" });
});

test("key updates cannot be submitted twice or re-enable a detached console", async context => {
  let finish, submitted;
  const received = new Promise(resolve => { submitted = resolve; });
  const pending = new Promise(resolve => { finish = resolve; });
  const { panel, requests, companion, page } = await openPanel(context, undefined, {
    async beforeSettings(payload) {
      if (payload.action === "set") { submitted(); await pending; }
    },
  });
  await pair(panel, companion);
  await panel.locator("#assistant-key").fill("fixture-pending");
  await panel.locator("#assistant-key-save").click();
  await received;
  assert(await panel.locator("#assistant-key-save").isDisabled());
  await panel.locator("#assistant-key-form").dispatchEvent("submit");
  await panel.locator("#assistant-disconnect").click();
  assert.equal(await panel.locator("#assistant-key").inputValue(), "");
  finish();
  await page.locator("#assistant-pair").waitFor();
  assert.equal(requests.filter(item => item.payload.action === "set").length, 1);
  assert.equal(await panel.locator("#assistant-chat").isVisible(), false);
  assert(await panel.locator("#assistant-key").isEnabled());
});

test("pairing reads credential availability before enabling the OpenAI conversation", async context => {
  const { page, companion, requests } = await openPanel(context);
  const attached = page.waitForResponse(response => response.url().endsWith("/v1/attach"));
  await page.evaluate(url => {
    document.querySelector("#assistant-address").value = url;
    document.querySelector("#assistant-token").value = "fixture-token";
    document.querySelector("#assistant-pairing").requestSubmit();
  }, companion);
  await attached;
  await page.waitForResponse(response => response.url().endsWith("/v1/poll"));
  assert.deepEqual(requests.find(item => item.endpoint === "/v1/settings")?.payload,
    { session: "test-session", action: "status" });
});

test("a blank model points the user to device settings and preserves the message draft", async context => {
  const { panel, companion, requests } = await openPanel(context, undefined, { environment: true });
  await pair(panel, companion);
  await panel.locator("#assistant-message").fill("Entwurf");
  await panel.locator("#assistant-model").fill("");
  assert(await panel.locator("#assistant-setup").isVisible());
  assert.match(await panel.locator("#assistant-chat-hint").innerText(), /Modell/);
  assert(await panel.locator("#assistant-send").isDisabled());
  await panel.locator("#assistant-model").fill("repaired-model");
  assert.equal(await panel.locator("#assistant-message").inputValue(), "Entwurf");
  await panel.locator("#assistant-send").click();
  await panel.getByText("<b>123 Hz</b>", { exact: true }).waitFor();
  assert.deepEqual(requests.find(item => item.endpoint === "/v1/chat").payload,
    { session: "test-session", model: "repaired-model", message: "Entwurf" });
});

test("messages, an unsent draft and a pending MCP review survive real console navigation", async context => {
  const { panel, companion, commands, requests } = await openPanel(context,
    "https://console.test/?host=desktop&lang=de", { fullConsole: true, environment: true });
  await navigate(panel.page(), "#nav-assistant");
  await panel.locator("#assistant-setup").click();
  await pair(panel, companion);
  await panel.locator("#assistant-back").click();
  await panel.locator("#assistant-message").fill("Erste Nachricht");
  await panel.locator("#assistant-send").click();
  await panel.getByText("<b>123 Hz</b>", { exact: true }).waitFor();
  await panel.locator("#assistant-message").fill("Nächste Frage");
  await navigate(panel.page(), "#nav-diagnostics");
  commands.push({ id: "background-review", name: "dsp_propose_crossover",
    arguments: { channel: "Out2", pass: "hp", frequency_hz: 120, mode: "lr24" } });
  const review = panel.locator("#assistant-review");
  await review.locator("canvas").waitFor({ state: "attached" });
  assert.equal(await review.isVisible(), false);
  const tab = panel.locator("#nav-assistant");
  assert.equal(await tab.getAttribute("data-pending"), "");
  assert.equal(await tab.getAttribute("aria-description"), "Änderung prüfen");
  assert.equal(await tab.getAttribute("title"), "Änderung prüfen");
  await panel.locator("#assistant-key-refresh").click();
  await panel.locator("#assistant-key-refresh:enabled").waitFor();
  await panel.locator("#assistant-back").click();
  await navigate(panel.page(), "#nav-common");
  await navigate(panel.page(), "#nav-assistant");
  assert(await review.isVisible());
  assert.match(await review.innerText(), /120 Hz.*LR24/);
  assert.equal(await panel.locator("#assistant-message").inputValue(), "Nächste Frage");
  assert.match(await panel.locator("#assistant-messages").innerText(), /Erste Nachricht[\s\S]*123 Hz/);
  await panel.locator("#assistant-discard").click();
  assert.equal(await review.isVisible(), false);
  assert.equal(await tab.getAttribute("data-pending"), null);
  assert.equal(await tab.getAttribute("aria-description"), null);
  assert.equal(await tab.getAttribute("title"), null);
  assert.equal(requests.filter(request => request.endpoint === "/v1/attach").length, 1);
  assert.equal(requests.filter(request => request.endpoint === "/v1/detach").length, 0);
});

test("a manual status check recovers from failure and updates storage availability in the paired session", async context => {
  const config = { settingsUnavailable: true, canRemember: false };
  const { panel, commands, requests, companion } = await openPanel(context, undefined, config);
  const refresh = panel.locator("#assistant-key-refresh"), key = panel.locator("#assistant-key");
  const remember = panel.locator("#assistant-remember"), review = panel.locator("#assistant-review");
  assert.equal(await refresh.isVisible(), false);
  await pair(panel, companion);
  await panel.locator("#assistant-key-status").getByText(/Schlüsselspeicher/).waitFor();
  commands.push({ id: "keep-review", name: "dsp_propose_crossover", arguments: {} });
  await review.waitFor();
  config.settingsUnavailable = false;
  await refresh.click();
  await key.waitFor();
  assert.equal(await remember.isVisible(), false);
  await key.fill("fixture-draft");
  assert.equal(await refresh.isVisible(), false);
  await key.fill("");
  config.canRemember = true;
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  config.beforeSettings = () => pending;
  await refresh.click();
  assert(await refresh.isDisabled());
  await refresh.dispatchEvent("click");
  release();
  await remember.waitFor();
  assert(await review.isVisible());
  assert.equal(requests.filter(item => item.endpoint === "/v1/attach").length, 1);
  assert.deepEqual(requests.filter(item => item.endpoint === "/v1/settings").map(item => item.payload),
    Array(3).fill({ session: "test-session", action: "status" }));
  await panel.locator("#assistant-disconnect").click();
  assert.equal(await refresh.isVisible(), false);
});

const textReply = text => ({ status: "completed", output: [
  { type: "message", role: "assistant", content: [{ type: "output_text", text }] },
] });
const toolReply = (...names) => ({ status: "completed", output: names.map((name, index) => ({
  type: "function_call", name, call_id: "call_" + index,
  arguments: JSON.stringify(name === "dsp_propose_crossover" ?
    { channel: "Out2", pass: "hp", frequency_hz: 120, mode: "lr24" } : {}),
})) });

test("inline direct chat reads the selected DSP, proposes a crossover and checks for stale settings on apply", async context => {
  const responses = [
    toolReply("dsp_status", "dsp_read_crossovers", "dsp_propose_crossover"), textReply("<b>Erster Vorschlag</b>"),
    toolReply("dsp_propose_crossover"), textReply("Zweiter Vorschlag"),
  ];
  const { panel, page, requests } = await openPanel(context, "https://console.test/?host=desktop&lang=de", {
    fullConsole: true, openai: () => responses.shift(),
  });
  await navigate(panel.page(), "#nav-assistant");
  const field = panel.locator("#assistant-direct-key");
  assert(await field.isVisible(), "the tab offers a key before opening device settings");
  assert.equal(await panel.locator("#assistant-chat-hint").textContent(), "");
  await field.fill("fixture-direct");
  await panel.locator("#assistant-direct-save").click();
  await panel.locator("#assistant-message").waitFor();
  assert.equal(await field.inputValue(), "");
  assert.deepEqual(requests, [], "a key alone does not make any external request");
  const send = panel.locator("#assistant-send"), message = panel.locator("#assistant-message");
  await message.fill("Prüfe den Ausgang fixture-direct");
  await send.click();
  await panel.getByText("<b>Erster Vorschlag</b>", { exact: true }).waitFor();
  assert.equal(await panel.locator("#assistant-messages b").count(), 0);
  assert(!JSON.stringify(requests.map(r => r.payload)).includes("fixture-direct"));
  assert(!await panel.locator("#assistant-messages").evaluate(el => el.textContent.includes("fixture-direct")));
  const results = requests[1].payload.input.filter(x => x.type === "function_call_output").map(x => JSON.parse(x.output));
  assert.deepEqual(results[0].channels, [{ id: "Out2", name: "Sub" }]);
  assert.equal(results[1].channels[0].link, "independent");
  assert.equal(results[2].channel, "Out2");
  const review = panel.locator("#assistant-review");
  assert(await review.isVisible());
  assert.deepEqual(await page.evaluate(() => window.deviceWrites), []);
  await message.fill("Entwurf");
  await navigate(panel.page(), "#nav-common");
  await navigate(panel.page(), "#nav-assistant");
  assert.equal(await message.inputValue(), "Entwurf");
  assert(await review.isVisible());
  await page.evaluate(() => { window.deviceVersion = "8"; });
  await panel.locator("#assistant-apply").click();
  await panel.locator("#assistant-readback").getByText(/geändert/i).waitFor();
  assert.deepEqual(await page.evaluate(() => window.deviceWrites), []);
  await send.click();
  await panel.getByText("Zweiter Vorschlag", { exact: true }).waitFor();
  const history = requests[2].payload.input;
  assert(history.some(x => x.role === "assistant" && x.content === "<b>Erster Vorschlag</b>"));
  assert(!history.some(x => x.type === "function_call_output"));
  assert(requests.every(r => r.origin === "https://api.openai.com" && r.token === "Bearer fixture-direct"));
  await panel.locator("#assistant-apply").click();
  await review.waitFor({ state: "hidden" });
  assert.match(await panel.locator("#assistant-readback").innerText(), /119,36 Hz.*LR24/);
  assert.deepEqual(await page.evaluate(() => window.deviceWrites), [{ op: "crossover",
    body: { channel: "Out2", value: "hp", arg1: "120", arg2: "lr24", settings_version: "8", readback: "1" } }]);
  assert(!await page.evaluate(() => [...Object.values(localStorage), ...Object.values(sessionStorage)]
    .some(value => value.includes("fixture-direct"))));
});

test("local key controls replace, cancel and remove a credential without contacting a companion", async context => {
  const { panel, page, requests } = await openPanel(context, undefined, { openai: () => textReply("Hallo") });
  const key = panel.locator("#assistant-key"), save = panel.locator("#assistant-key-save");
  await key.fill("fixture-first");
  await save.click();
  await panel.locator("#assistant-key-replace").click();
  await key.fill("fixture-cancel");
  await panel.locator("#assistant-key-cancel").click();
  assert.equal(await key.inputValue(), "");
  await panel.locator("#assistant-key-replace").click();
  await key.fill("fixture-second");
  await save.click();
  assert.deepEqual(requests, []);
  await panel.locator("#assistant-message").fill("Hallo?");
  await panel.locator("#assistant-send").click();
  await panel.getByText("Hallo", {exact:true}).waitFor();
  assert.equal(requests[0].token, "Bearer fixture-second");
  await panel.locator("#assistant-key-remove").click();
  assert.equal(await panel.locator("#assistant-chat").isVisible(), false);
  assert.equal(await panel.locator("#assistant-messages").innerText(), "");
  await key.fill("fixture-reload");
  await save.click();
  await panel.locator("#assistant-chat").waitFor();
  await page.reload();
  await panel.locator("#assistant-direct-key").waitFor();
  assert.equal(await panel.locator("#assistant-chat").isVisible(), false);
  assert.equal(requests.length, 1);
});

test("a local chat keeps its draft, history and proposal when MCP pairs and its lease ends", async context => {
  const responses = [toolReply("dsp_propose_crossover"), textReply("Lokal geprüft"), textReply("Nach dem Trennen")];
  const { panel, page, commands, companion, rejectPoll, requests } = await openPanel(context, undefined,
    { environment: true, openai: () => responses.shift() });
  await panel.locator("#assistant-direct-key").fill("fixture-private");
  await panel.locator("#assistant-direct-save").click();
  await panel.locator("#assistant-message").fill("Erste Frage");
  await panel.locator("#assistant-send").click();
  await panel.getByText("Lokal geprüft", { exact: true }).waitFor();
  await panel.locator("#assistant-message").fill("Entwurf");
  await pair(panel, companion);
  commands.push({ id: "collision", name: "dsp_propose_crossover", arguments: {} });
  await page.waitForResponse(r => r.url().endsWith("/v1/result") && r.request().postDataJSON().id === "collision");
  assert.equal(requests.find(r => r.endpoint === "/v1/result").payload.error, "proposal_pending");
  rejectPoll();
  await panel.locator("#assistant-pair").waitFor();
  assert(await panel.locator("#assistant-review").isVisible());
  assert.equal(await panel.locator("#assistant-message").inputValue(), "Entwurf");
  await panel.locator("#assistant-send").click();
  await panel.getByText("Nach dem Trennen", { exact: true }).waitFor();
  const openai = requests.filter(r => r.origin === "https://api.openai.com");
  assert(openai.at(-1).payload.input.some(x => x.role === "assistant" && x.content === "Lokal geprüft"));
  assert(!JSON.stringify(requests.filter(r => r.origin === companion)).includes("fixture-private"));
  await page.evaluate(() => window.dispatchEvent(new Event("pagehide")));
  assert.equal(await panel.locator("#assistant-messages").innerText(), "");
  assert.equal(await panel.locator("#assistant-review").isVisible(), false);
  assert(await panel.locator("#assistant-direct-key").isVisible());
});

test("device disconnect cancels an in-flight direct chat, ignores its late answer, and permits no second send", async context => {
  let release;
  const wait = new Promise(resolve => { release = resolve; });
  const { panel, page, requests } = await openPanel(context, "https://console.test/?host=desktop&lang=de",
    { fullConsole: true, async openai() { await wait; return textReply("Verspätet"); } });
  await navigate(panel.page(), "#nav-assistant");
  await panel.locator("#assistant-direct-key").fill("fixture-pending");
  await panel.locator("#assistant-direct-save").click();
  const query = page.waitForRequest(r => new URL(r.url()).origin === "https://api.openai.com" && r.method() === "POST");
  await panel.locator("#assistant-message").fill("Erste Frage");
  await panel.locator("#assistant-send").click();
  await query;
  assert(await panel.locator("#assistant-send").isDisabled());
  await panel.locator("#assistant-message").fill("Weitere Frage");
  await panel.locator("#assistant-compose").dispatchEvent("submit");
  await page.locator("#host-connection").dispatchEvent("disconnecting", { cancelable: true });
  await panel.locator("#assistant-direct-key").waitFor();
  release();
  await page.waitForFunction(() => document.querySelector("#assistant-messages").childElementCount === 0);
  assert.equal(requests.length, 1);
  assert.equal(await panel.locator("#assistant-message").inputValue(), "");
  assert.equal(await panel.locator("#assistant-chat").isVisible(), false);
});

test("a direct proposal cannot supersede an MCP proposal awaiting delivery; removing a local key keeps the MCP review", async context => {
  const arrived = Promise.withResolvers(), accepted = Promise.withResolvers();
  const responses = [toolReply("dsp_propose_crossover"), textReply("Erst den offenen Vorschlag prüfen.")];
  const { panel, page, commands, companion, requests } = await openPanel(context, undefined, {
    beforeResult() { arrived.resolve(); return accepted.promise; },
    openai: () => responses.shift(),
  });
  await panel.locator("#assistant-direct-key").fill("fixture-local");
  await panel.locator("#assistant-direct-save").click();
  await pair(panel, companion);
  commands.push({ id: "awaiting-delivery", name: "dsp_propose_crossover", arguments: {} });
  await arrived.promise;
  await panel.locator("#assistant-message").fill("Weitere Idee?");
  await panel.locator("#assistant-send").click();
  await panel.getByText("Erst den offenen Vorschlag prüfen.", {exact:true}).waitFor();
  const output = requests.filter(r => r.origin === "https://api.openai.com")[1].payload.input.at(-1);
  assert.match(JSON.parse(output.output).error, /proposal|review/i);
  assert.equal(await page.evaluate(() => window.called.filter(([name]) => name === "dsp_propose_crossover").length), 1);
  assert.equal(await panel.locator("#assistant-review").isVisible(), false);
  accepted.resolve();
  await panel.locator("#assistant-review").waitFor();
  await panel.locator("#assistant-key-remove").click();
  assert(await panel.locator("#assistant-review").isVisible());
  await panel.locator("#assistant-disconnect").click();
  assert.equal(await panel.locator("#assistant-review").isVisible(), false);
  assert.deepEqual(await page.evaluate(() => window.applied), []);
});

test("a direct turn redacts MCP credentials in chat, tool replay and history through detach and re-pair", async context => {
  const waiting = Promise.withResolvers(), toolResponse = Promise.withResolvers();
  const secrets = ["fixture-token", "test-session", "rotated-token", "rotated-session", "fixture-personal"];
  let rounds = 0;
  const config = {
    async openai() {
      if (++rounds === 1) { waiting.resolve(); return toolResponse.promise; }
      return textReply(rounds === 2 ? "Antwort " + secrets.join(" ") : "Verlauf geprüft.");
    },
  };
  const { panel, requests, companion } = await openPanel(context, undefined, config);
  await panel.locator("#assistant-direct-key").fill("fixture-personal");
  await panel.locator("#assistant-direct-save").click();
  await pair(panel, companion);
  const message = panel.locator("#assistant-message"), send = panel.locator("#assistant-send");
  await message.fill("Frage fixture-token test-session fixture-personal");
  await send.click();
  await waiting.promise;
  await panel.locator("#assistant-disconnect").click();
  config.session = "rotated-session";
  await pair(panel, companion, "rotated-token");
  await panel.locator("#assistant-disconnect").click();
  const tool = toolReply("dsp_status");
  tool.output.unshift(...textReply("Werkzeug " + secrets.join(" ")).output);
  toolResponse.resolve(tool);
  await panel.locator("#assistant-messages p").filter({hasText:"Antwort"}).waitFor();
  await message.fill("Noch eine Frage");
  await send.click();
  await panel.getByText("Verlauf geprüft.", {exact:true}).waitFor();

  const transcript = await panel.locator("#assistant-messages").innerText();
  const outgoing = requests.filter(r => r.origin === "https://api.openai.com").map(r => r.payload);
  assert.equal(outgoing.length, 3);
  assert.match(transcript, /Frage \[redacted\] \[redacted\] \[redacted\]/);
  assert(outgoing[2].input.some(x => x.role === "assistant" && x.content.startsWith("Antwort [redacted]")));
  for (const secret of secrets) {
    assert(!transcript.includes(secret), "credential appeared in the local transcript");
    assert(!JSON.stringify(outgoing).includes(secret), "credential left the console in a direct request body");
  }
});
