import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const { createAssistantDevice } = await import("../web/assistant-device.js").catch(error => {
  if (error.code !== "ERR_MODULE_NOT_FOUND") throw error;
  return {};
});

const args = { channel: "Out1", pass: "hp", frequency_hz: 120, mode: "lr24" };
const original = { frequency_hz: 80, mode: "bw12" };
const quantized = { frequency_hz: 119.36, mode: "lr24" };
const independent = { channel: "Out1", state: "independent", owner: null, members: [] };

function fixture() {
  assert.equal(typeof createAssistantDevice, "function", "shared tool device is available");
  const state = {
    firmware: "FIR408 V0113P", identity: "selected-device", version: "21", fir: "iir",
    channel: { id: "Out1", name: "Sub", address: "private" },
    link: structuredClone(independent), writeChannels: ["Out1"], writes: [], readable: true,
    writable: true, pair: { channel: "Out1", hp: { ...original }, lp: { frequency_hz: 2000, mode: "bw24" } },
    actual: quantized,
  };
  let tail = Promise.resolve();
  let sequence = 0;
  const driver = {
    status: async () => ({ firmware: state.firmware, channels: [state.channel], token: "private" }),
    capabilities: async () => ({ firmware: state.capFirmware ?? state.firmware, write_channels: { "--set-crossover": state.writeChannels } }),
    identity: () => state.identity,
    canRead: op => !(op === "crossovers-json" && !state.readable || op === "fir-mode-json" && state.blockFir),
    canWrite: () => state.writable,
    queue(callback) {
      const run = tail.then(callback);
      tail = run.catch(() => {});
      return run;
    },
    async read(op, query) {
      if (op === "crossovers-json") return structuredClone({ firmware: state.readFirmware ?? state.firmware, settings_version: state.version,
        outputs: [state.pair], output_links: state.separateLinks ? undefined : [state.link] });
      if (op === "links-json") return { firmware: state.firmware, outputs: [state.link] };
      if (op === "fir-mode-json") return { firmware: state.firmware, channel: query.channel, mode: state.fir, settings_version: "42" };
      throw Error("Unexpected host operation " + op);
    },
    async postSetting(op, channel, values, version) {
      state.writes.push({ op, channel, values, version });
      const [pass] = values;
      state.pair[pass] = { ...state.actual };
      state.version = "22";
      return state.acked ? { acknowledgedOnly: true } : structuredClone(state.pair);
    },
    createId: () => "test-proposal-" + ++sequence,
  };
  return { state, device: createAssistantDevice(driver) };
}

test("the shared assistant catalog exposes only the intended reads, proposals and fader command", async () => {
  const content = await readFile(new URL("../web/assistant-tools.json", import.meta.url), "utf8").catch(() => "");
  assert.ok(content, "shared JSON tool catalog exists");
  const tools = JSON.parse(content);
  assert.deepEqual(tools.map(tool => tool.name).sort(), ["dsp_propose_crossover", "dsp_propose_fader_profile",
    "dsp_read_crossovers", "dsp_read_fader_profile", "dsp_set_fader", "dsp_status"]);
  for (const {inputSchema} of tools) {
    assert.equal(inputSchema.type, "object");
    assert.equal(inputSchema.additionalProperties, false);
    assert.deepEqual(inputSchema.required.slice().sort(), Object.keys(inputSchema.properties).sort());
  }
  const { properties } = tools.find(tool => tool.name === "dsp_propose_crossover").inputSchema;
  assert.deepEqual(properties.pass.enum, ["hp", "lp"]);
  assert.equal(properties.frequency_hz.minimum, 19.686266);
  assert.equal(properties.frequency_hz.maximum, 20160);
  assert.ok(properties.mode.enum.includes("bw42") && !properties.mode.enum.includes("lr42"));
  const fader = tools.find(tool => tool.name === "dsp_set_fader").inputSchema;
  assert.deepEqual(fader.properties.value.anyOf.map(option => option.type), ["number", "boolean"]);
  assert.deepEqual(fader.required.slice().sort(), ["control_id", "grant_id", "profile_revision", "value"]);
});

test("reads compact current channel names and IIR filters with the active signal path", async () => {
  const { device, state } = fixture();
  state.fir = "fir";
  assert.deepEqual(await device.call("dsp_status", {}), { firmware: state.firmware, channels: [{ id: "Out1", name: "Sub" }] });
  const snapshot = await device.call("dsp_read_crossovers", {});
  assert.equal(snapshot.firmware, state.firmware);
  assert.deepEqual(snapshot.channels[0], { channel: "Out1", hp: original, lp: state.pair.lp, link: "independent", signal_path: "fir" });
  assert.deepEqual(state.writes, []);
});

test("the local proposal keeps reviewed values, writes once through the host and reads the quantized value", async () => {
  const { device, state } = fixture();
  state.separateLinks = true;
  const proposal = await device.call("dsp_propose_crossover", args);
  assert.ok(proposal.proposal_id);
  assert.deepEqual(proposal.original, original);
  assert.deepEqual(proposal.filters, { hp: original, lp: { frequency_hz: 2000, mode: "bw24" } });
  assert.deepEqual(proposal.desired, { frequency_hz: 120, mode: "lr24" });
  assert.equal(state.writes.length, 0);
  const [first, second] = await Promise.allSettled([device.apply(proposal), device.apply(proposal)]);
  assert.deepEqual(first.value, { firmware: state.firmware, channel: "Out1", pass: "hp", actual: quantized });
  assert.equal(second.status, "rejected");
  assert.deepEqual(state.writes, [{ op: "crossover", channel: "Out1", version: "21", values: ["hp", 120, "lr24"] }]);
});

test("an echoed off-grid cutoff is not the verified DSP selector", async () => {
  const { device, state } = fixture();
  state.actual = { frequency_hz: args.frequency_hz, mode: args.mode };
  const proposal = await device.call("dsp_propose_crossover", args);
  await assert.rejects(device.apply(proposal), error => {
    assert.deepEqual(error.actual, state.actual);
    return true;
  });
  assert.equal(state.writes.length, 1);
});

test("missing and intentionally blank channel names remain distinguishable", async () => {
  const { device, state } = fixture();
  for (const name of [null, ""]) {
    state.channel.name = name;
    assert.deepEqual((await device.call("dsp_status", {})).channels, [{ id: "Out1", name }]);
  }
});

test("accepts only the latest exact proposal from this device", async () => {
  const { device, state } = fixture();
  const old = await device.call("dsp_propose_crossover", args);
  const current = await device.call("dsp_propose_crossover", args);
  await assert.rejects(device.apply(old));
  await assert.rejects(fixture().device.apply(current));
  current.desired.frequency_hz = 500;
  await assert.rejects(device.apply(current));
  assert.equal(state.writes.length, 0);
});

test("the unchanged filter displayed in the review stays bound to the checked proposal", async () => {
  const { device, state } = fixture();
  const proposal = await device.call("dsp_propose_crossover", { ...args, pass: "lp" });
  assert.deepEqual(proposal.filters, { hp: original, lp: { frequency_hz: 2000, mode: "bw24" } });
  proposal.filters.hp.mode = "bypass";
  await assert.rejects(device.apply(proposal));
  assert.deepEqual(state.writes, []);
});

test("tool boundary rejects malformed or unsupported calls before any device write", async () => {
  const { device, state } = fixture();
  for (const bad of [{ channel: "Out9" }, { mode: "lr42" }, { frequency_hz: 19 }, { frequency_hz: 20161 },
    { pass: "HP" }, { frequency_hz: null }, { frequency_hz: "120" }, { force: true }]) {
    await assert.rejects(device.call("dsp_propose_crossover", { ...args, ...bad }));
  }
  await assert.rejects(device.call("dsp_status", { extra: 0 }));
  await assert.rejects(device.call("dsp_apply", {}));
  assert.equal(state.writes.length, 0);
});

test("rechecks revision, device identity, permissions, FIR mode, links and both filters before writing", async () => {
  for (const [reason, change] of Object.entries({
    revision: s => { s.version = "23"; }, target: s => { s.identity = "new-session"; },
    firmware: s => { s.firmware = "DSP408 V0104"; }, mismatch: s => { s.capFirmware = "Other"; },
    badRead: s => { s.readFirmware = "Other"; }, readOnly: s => { s.writable = false; },
    unreadable: s => { s.readable = false; }, channel: s => { s.writeChannels = []; },
    pass: s => { s.pair.hp.writable = false; }, fir: s => { s.fir = "fir"; }, missingMode: s => { s.blockFir = true; },
    unknownLink: s => { s.link = { ...independent, members: null }; },
    linked: s => { s.link = { channel: "Out1", state: "linked", owner: "Out1", members: ["Out1", "Out2"] }; },
    current: s => { s.pair.hp.frequency_hz = 200; }, companion: s => { s.pair.lp.mode = "bypass"; },
  })) {
    const { device, state } = fixture();
    const proposal = await device.call("dsp_propose_crossover", args);
    change(state);
    await assert.rejects(device.apply(proposal), reason);
    assert.deepEqual(state.writes, [], reason);
  }
});

test("declines proposals without current crossover support, a revision or valid link", async () => {
  for (const change of [{ firmware: "FIR408 V0115P", writeChannels: [] }, { version: "" },
    { link: null }, { link: { ...independent, owner: "Out1" } }, { writable: false }]) {
    const { device, state } = fixture();
    Object.assign(state, change);
    await assert.rejects(device.call("dsp_propose_crossover", args));
    assert.equal(state.writes.length, 0);
  }
});

test("follows host-advertised crossover capabilities when another DSP firmware implements the same operation", async () => {
  const { device, state } = fixture();
  state.firmware = "DSP408 V0110";
  const proposal = await device.call("dsp_propose_crossover", args);
  assert.equal(proposal.firmware, state.firmware);
});

test("reports confirmed differing DSP values, never turns an acknowledgement into verification", async () => {
  const { device, state } = fixture();
  state.actual = { frequency_hz: 2000, mode: "lr24" };
  const proposal = await device.call("dsp_propose_crossover", args);
  await assert.rejects(device.apply(proposal), e => assert.deepEqual(e.actual, state.actual) === undefined);
  state.acked = true;
  state.actual = quantized;
  await assert.rejects(device.apply(await device.call("dsp_propose_crossover", args)), error => {
    assert.match(error.message, /acknowledged/i);
    assert.deepEqual(error.actual, quantized);
    return true;
  });
  assert.equal(state.writes.length, 2);
});

test("a caller can explain device refusals independently of the UI language", async () => {
  const { device, state } = fixture();
  state.writeChannels = [];
  await assert.rejects(device.call("dsp_propose_crossover", args), { code: "read_only" });
  state.writeChannels = ["Out1"];
  state.fir = "fir";
  await assert.rejects(device.call("dsp_propose_crossover", args), { code: "linked_or_fir" });
  await assert.rejects(device.call("dsp_status", {unknown: true}), { code: "invalid_arguments" });
});
