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
      if (url.origin !== companion) return route.abort();
      if (url.pathname === "/v1/attach") return route.fulfill({ headers, json: { session: "test-session" } });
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
        return route.fulfill({ headers, json: commands.shift() || {} });
      }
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
        return {
          describe: () => ({connected:true,label:"Studio",identity:"test-device",inputs:[],outputs:[channel],transports:[],
            reads:["status","capabilities","crossovers-json"],writes:["crossover"]}),
          request(op) {
            if (op === "status") return {firmware,channels,settings_version:"7"};
            if (op === "capabilities") return {firmware,write_channels:{"--set-crossover":[channel],"--set-gain":[],"--set-mute":[]}};
            if (op === "crossovers-json") return {firmware,settings_version:"7",
              outputs:[{channel, ...${JSON.stringify(proposal.filters)}}], output_links:[{channel,state:"independent",owner:null,members:[]}]};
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
      mountAssistant({ device });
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
      file.endsWith(".css") ? "text/css" : "text/javascript" });
  });
  await page.goto(consoleUrl);
  if (config.fullConsole) await page.locator("#assistant-chat-hint").filter({ hasText: /Companion/ }).waitFor({ state: "attached" });
  else await page.waitForFunction(() => window.ready);
  const panel = page.locator("main");
  return { page, panel, requests, commands, companion,
    rejectPoll() { rejectPoll = true; }, expireResult(id) { expiredResult = id; } };
}

async function pair(panel, url) {
  await panel.getByLabel("Companion-Adresse").fill(url);
  await panel.getByLabel("Kopplungstoken").fill("fixture-token");
  await panel.getByRole("button", { name: "Koppeln", exact: true }).click();
  await panel.locator("#assistant-connection").getByText(/Gekoppelt mit/).waitFor();
}

test("pairing alone shares no API key; only the local apply button submits the reviewed values", async context => {
  const { page, panel, commands, requests, companion } = await openPanel(context);
  assert.deepEqual(requests, []);
  const inputs = panel.locator('input[type="password"]');
  assert.equal(await inputs.count(), 2);
  assert.equal(await panel.locator("#view-assistant input[type=password]").count(), 0);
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

  await panel.getByLabel("OpenAI-API-Schlüssel").fill("fixture-chat-key");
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
  assert.deepEqual(await inputs.evaluateAll(nodes => nodes.map(node => node.value)), ["", ""]);
  assert(!await panel.getByText("<b>123 Hz</b>", { exact: true }).isVisible());
  assert(!await page.evaluate(() => [...Object.values(localStorage), ...Object.values(sessionStorage)].some(value => value.includes("fixture-"))));
  assert(requests.some(item => item.endpoint === "/v1/detach" && item.payload.session === "test-session"));
});

test("credential entry requires a trusted console and pairing rejects insecure or credential-bearing destinations", async context => {
  const { panel, requests } = await openPanel(context);
  for (const url of ["http://192.168.0.1:17840", "https://user@companion.test", "https://companion.test/?key=secret"]) {
    await panel.getByLabel("Companion-Adresse").fill(url);
    await panel.getByLabel("Kopplungstoken").fill("fixture-token");
    await panel.getByRole("button", { name: "Koppeln", exact: true }).click();
    await panel.getByText(/HTTPS-Adresse.*127\.0\.0\.1/).waitFor();
  }
  assert.deepEqual(requests, []);
  const insecure = await openPanel(context, "http://lan-console.test/?lang=en");
  assert(await insecure.panel.getByLabel("Pairing token").isDisabled());
  assert(await insecure.panel.getByLabel("OpenAI API key", { exact: true }).isDisabled());
  assert(await insecure.panel.getByRole("button", { name: "Pair", exact: true }).isDisabled());
  assert.match(await insecure.panel.innerText(), /HTTPS/);
});

test("a failed tool returns an error and losing the companion lease clears pending approval and credentials", async context => {
  const { page, panel, commands, requests, companion, rejectPoll } = await openPanel(context);
  await pair(panel, companion);
  await panel.getByLabel("OpenAI-API-Schlüssel").fill("fixture-chat-key");
  commands.push({ id: "r2", name: "bogus", arguments: {} },
    { id: "r3", name: "dsp_propose_crossover", arguments: {} });
  await panel.getByRole("region", { name: "Änderung prüfen" }).waitFor();
  const report = requests.find(item => item.endpoint === "/v1/result" && item.payload.id === "r2");
  assert.equal(report.payload.error, "device_error");
  rejectPoll();
  await panel.getByRole("button", { name: "Koppeln", exact: true }).waitFor();
  assert(!await panel.getByRole("region", { name: "Änderung prüfen" }).isVisible());
  assert.deepEqual(await panel.locator('input[type="password"]').evaluateAll(nodes => nodes.map(node => node.value)), ["", ""]);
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
  assert.match(await panel.locator("#assistant-chat-hint").innerText(), /MCP.*Schlüssel/i);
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
  assert(await panel.locator("#assistant-key").isDisabled());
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
  await panel.locator("#nav-assistant").click();
  await panel.locator("#assistant-setup").click();
  await pair(panel, companion);
  await panel.locator("#assistant-back").click();
  await panel.locator("#assistant-message").fill("Erste Nachricht");
  await panel.locator("#assistant-send").click();
  await panel.getByText("<b>123 Hz</b>", { exact: true }).waitFor();
  await panel.locator("#assistant-message").fill("Nächste Frage");
  await panel.locator("#nav-diagnostics").click();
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
  await panel.locator("#nav-common").click();
  await panel.locator("#nav-assistant").click();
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
