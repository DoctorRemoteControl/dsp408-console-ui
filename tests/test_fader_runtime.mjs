import assert from "node:assert/strict";
import test from "node:test";
import { createFaderRuntime } from "../web/fader-runtime.js";

const gain = (channel, offset, deviceId = "@selected") => ({ source: "master", deviceId, channel, parameter: "gain", offset });
const threshold = (channel, offset) => ({ ...gain(channel, offset), parameter: "limiter-threshold" });

function fixture({ firmware = "FIR408 V0113P", cached = false } = {}) {
  const reads = [], writes = [];
  const status = {
    firmware, settings_version: "10", active_slot: "U01",
    channels: [{ id: "Out1", name: "Left", gain_db: -21 }, { id: "Out2", name: "Right", gain_db: -6 }],
  };
  const limiters = {
    firmware, settings_version: cached ? "10" : "201",
    outputs: status.channels.map(({ id }) => ({ channel: id, writable: true, threshold_db: -10, ratio: 8,
      attack_ms: 21, release_ms: 485, knee_db: 4 })),
  };
  const links = { firmware, inputs: [], outputs: status.channels.map(({ id }) => ({ channel: id,
    state: "independent", owner: null, members: [] })) };
  const fake = { status, limiters, links, reads, writes, view: true, writable: true };
  const host = { deviceId: "selected-device", connected: true, identity: "instance-1", label: "Stage" };
  const device = fake.device = {
    host: cached ? undefined : host, deviceId: cached ? "router-dsp" : undefined,
    targetIdentity: "instance-1", firmware, inputIds: [], outputIds: status.channels.map(({ id }) => id),
    get channels() { return new Map(status.channels.map(row => [row.id, row])); },
    queueTask: callback => Promise.resolve().then(callback),
    canRead: () => true,
    writableStatus: () => fake.writable,
    cachedSettings: cached,
    operationUrl: op => op,
    async request(op, options) {
      if (!options) return readStructured(op);
      assert.equal(options.faderBinding, true);
      fake.lastWidget = options.widgetId;
      fake.beforeDispatch?.();
      options.validateFaderBinding();
      await fake.paceWrite?.(options.signal);
      options.signal?.throwIfAborted();
      const payload = Object.fromEntries(options.body);
      writes.push({ op, ...payload });
      await fake.onWrite?.(op, payload);
      const change = op === "gain" ? status : limiters;
      assert.equal(payload.settings_version, change.settings_version);
      if (op === "gain") status.channels.find(row => row.id === payload.channel).gain_db = Number(payload.value);
      else limiters.outputs.find(row => row.channel === payload.channel).threshold_db = Number(payload.value);
      change.settings_version = String(Number(change.settings_version) + 1);
      if (cached) status.settings_version = limiters.settings_version = change.settings_version;
      fake.afterWrite?.(op, payload);
      return { ok: true, outcome: "verified" };
    },
  };
  async function readStructured(op) {
    reads.push(op);
    fake.onRead?.(op);
    const data = op === "links-json" ? { ...links, settings_version: cached ? status.settings_version : undefined } :
      op === "limiters-json" ? limiters : op === "cached-status" ?
        { state: "ready", settings_version: status.settings_version, status } : status;
    return structuredClone(data);
  }
  fake.runtime = createFaderRuntime(device, {
    settingSupported: (op, channel) => device.outputIds.includes(channel) && ["gain", "limiter"].includes(op),
    readStructured, isCurrent: () => fake.view,
  });
  return fake;
}

test("describes available bindings without reads and captures current gain without writes", async () => {
  const { runtime, reads, writes } = fixture();
  assert.deepEqual(runtime.describe().channels[0], { id: "Out1", label: "Out1 · Left",
    parameters: ["gain", "limiter-threshold"] });
  assert.deepEqual(reads, []);
  assert.equal((await runtime.capture([gain("Out1", 0)]))[0].baseline, -21);
  assert.deepEqual(writes, []);
  assert.equal(runtime.preview([gain("Out1", -0.22)])[0].requested, -21);
  assert.equal(runtime.preview([gain("Out1", 0.27)])[0].requested, -20.5);
});

test("uses the reviewed revision for each gain and lowers channels before raising them", async () => {
  const { runtime, writes } = fixture();
  const targets = [gain("Out1", 2), gain("Out2", -2)];
  await runtime.capture(targets);
  const result = await runtime.apply(targets);
  assert.deepEqual(writes.map(row => [row.channel, row.value, row.settings_version]),
    [["Out2", "-8", "10"], ["Out1", "-19", "11"]]);
  assert.deepEqual(result.entries.map(row => [row.current, row.state]), [[-19, "confirmed"], [-8, "confirmed"]]);
  assert.equal(result.suspended, false);
  assert.equal((await runtime.apply(targets)).entries[0].state, "unchanged");
  assert.equal(writes.length, 2);
});

test("preflights all changed targets against the selected widget before sending a surface batch", async () => {
  const fake = fixture();
  const { runtime, writes } = fake;
  const targets = [gain("Out1", -2), gain("Out2", -2)];
  await runtime.capture(targets);
  const allowed = [{ channel: "Out1", operation: "gain", min: -35, max: -15 }];
  const denied = await runtime.apply(targets, { widgetId: "master", targetLimits: allowed });
  assert.equal(denied.suspended, false);
  assert.ok(denied.error);
  assert.deepEqual(writes, []);
  const rejected = await runtime.apply(targets, { widgetId: "master", targetLimits: [...allowed,
    {channel: "Out2", operation: "gain", min: -7.9, max: 0}] });
  assert.ok(rejected.error);
  assert.deepEqual(writes, []);
  const accepted = await runtime.apply(targets, { widgetId: "master", targetLimits: [...allowed,
    {channel: "Out2", operation: "gain", min: -15, max: 0}] });
  assert.equal(accepted.error, undefined);
  assert.equal(writes.length, 2);
  assert.equal(fake.lastWidget, "master");
});

test("preserves every limiter companion field across firmware layouts and uses actual threshold steps", async () => {
  for (const [firmware, cached, expected] of [
    ["FIR408 V0113P", true, { arg1: "8", arg2: "21", arg3: "485", arg4: "4" }],
    ["DSP408 V0104", false, { arg1: "21", arg2: "485", arg3: "4" }],
  ]) {
    const { runtime, writes } = fixture({ firmware, cached });
    const targets = [threshold("Out2", -0.74)];
    await runtime.capture(targets);
    assert.equal(runtime.preview(targets)[0].requested, -10.5);
    const result = await runtime.apply(targets);
    assert.equal(result.entries[0].state, "confirmed");
    assert.deepEqual(Object.fromEntries(Object.entries(writes[0]).filter(([key]) => key.startsWith("arg"))), expected);
    assert.equal(writes[0].fader_guard, cached ? "1" : undefined);
  }
});

test("rejects off-device or linked targets and validates all requested ranges before a write", async () => {
  const { runtime, writes, reads, links } = fixture();
  await assert.rejects(runtime.capture([gain("Out1", 0, "other-dsp")]), /Select DSP other-dsp/);
  assert.deepEqual(reads, []);
  links.outputs[0] = { channel: "Out1", state: "linked", owner: "Out1", members: ["Out1", "Out2"] };
  await assert.rejects(runtime.capture([gain("Out1", 0)]), /independent/i);
  links.outputs[0] = { channel: "Out1", state: "independent", owner: null, members: [] };
  const targets = [gain("Out1", -2), gain("Out2", 19)];
  await runtime.capture(targets);
  await assert.rejects(runtime.apply(targets), error => /range/i.test(error.message) && error.target.channel === "Out2");
  assert.deepEqual(writes, []);
});

test("an external snapshot change suspends faders before writing any target", async () => {
  const { runtime, status, writes } = fixture();
  const targets = [gain("Out1", 1), threshold("Out2", 1)];
  await runtime.capture(targets);
  status.active_slot = "U02";
  status.settings_version = "11";
  const result = await runtime.apply(targets);
  assert.equal(result.suspended, true);
  assert.deepEqual(result.entries.map(row => row.state), ["not-sent", "not-sent"]);
  assert.deepEqual(writes, []);
  assert.throws(() => runtime.preview(targets));
});

test("reports confirmed, uncertain and unsent entries when a write loses its reply", async () => {
  const fake = fixture();
  const targets = [gain("Out1", -2), gain("Out2", -2), threshold("Out2", 2)];
  await fake.runtime.capture(targets);
  fake.onWrite = () => { if (fake.writes.length === 2) throw new Error("Transport timeout"); };
  const result = await fake.runtime.apply(targets);
  assert.deepEqual(result.entries.map(row => row.state), ["confirmed", "unverified", "not-sent"]);
  assert.equal(result.suspended, true);
  assert.equal(fake.writes.length, 2);
});

test("an explicit device ID and @selected cannot bind the same physical parameter twice", async () => {
  const { runtime, reads } = fixture();
  await assert.rejects(runtime.capture([gain("Out1", 0), gain("Out1", 0, "selected-device")]), /same parameter/);
  assert.deepEqual(reads, []);
});

test("a limiter field changed by another editor stops the sequence after the confirmed gain write", async () => {
  const fake = fixture();
  const targets = [gain("Out1", -2), threshold("Out2", 2)];
  await fake.runtime.capture(targets);
  fake.afterWrite = () => {
    fake.limiters.outputs[1].release_ms++;
    fake.limiters.settings_version = "202";
  };
  const result = await fake.runtime.apply(targets);
  assert.deepEqual(result.entries.map(row => row.state), ["confirmed", "not-sent"]);
  assert.equal(result.suspended, true);
  assert.equal(fake.writes.length, 1);
});

test("selection changes after dispatch leave the write unverified and stop further operations", async () => {
  const fake = fixture();
  const targets = [gain("Out1", -2), gain("Out2", -2)];
  await fake.runtime.capture(targets);
  fake.afterWrite = () => { fake.device.targetIdentity = "instance-2"; };
  const result = await fake.runtime.apply(targets);
  assert.deepEqual(result.entries.map(row => row.state), ["unverified", "not-sent"]);
  assert.equal(result.suspended, true);
  assert.equal(fake.writes.length, 1);
  assert.deepEqual(fake.reads, ["channel-status", "links-json", "channel-status", "links-json"]);
});

test("an expired view prevents a write delayed by the request queue", async () => {
  const fake = fixture();
  const targets = [gain("Out1", -2)];
  await fake.runtime.capture(targets);
  fake.beforeDispatch = () => { fake.view = false; };
  const result = await fake.runtime.apply(targets);
  assert.equal(result.entries[0].state, "not-sent");
  assert.equal(result.suspended, true);
  assert.deepEqual(fake.writes, []);
});

test("disarming cancels a host write that is waiting to dispatch", async () => {
  const fake = fixture();
  const targets = [gain("Out1", -2)];
  await fake.runtime.capture(targets);
  let markPacing;
  const pacing = new Promise(resolve => { markPacing = resolve; });
  fake.paceWrite = signal => {
    markPacing(signal);
    if (!signal) return;
    return new Promise((resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
  };
  const pending = fake.runtime.apply(targets);
  const signal = await pacing;
  fake.runtime.disarm();
  const result = await pending;
  assert.equal(signal?.aborted, true);
  assert.equal(result.suspended, true);
  assert.equal(result.entries[0].state, "unverified");
  assert.deepEqual(fake.writes, []);

  fake.paceWrite = next => {
    assert.notEqual(next, signal);
    assert.equal(next.aborted, false);
  };
  await fake.runtime.capture(targets);
  assert.equal((await fake.runtime.apply(targets)).entries[0].state, "confirmed");
});

test("a confirmed rejection reports failure and skips remaining writes", async () => {
  const fake = fixture();
  const targets = [gain("Out1", -2), gain("Out2", -2)];
  await fake.runtime.capture(targets);
  fake.onWrite = () => { throw Object.assign(new Error("Access denied"), { httpStatus: 403 }); };
  const result = await fake.runtime.apply(targets);
  assert.deepEqual(result.entries.map(row => row.state), ["failed", "not-sent"]);
  assert.equal(result.suspended, true);
  assert.equal(fake.writes.length, 1);
});

test("a dirty host value after ACK alone does not confirm the requested gain", async () => {
  const fake = fixture();
  const targets = [gain("Out1", -2), gain("Out2", -2)];
  await fake.runtime.capture(targets);
  fake.afterWrite = () => { fake.status.channels[0].evidence = { gain: "acknowledged" }; };
  const result = await fake.runtime.apply(targets);
  assert.deepEqual(result.entries.map(row => row.state), ["unverified", "not-sent"]);
  assert.equal(result.suspended, true);
  assert.equal(fake.writes.length, 1);
});

test("a firmware change on the same connection invalidates the captured baseline", async () => {
  const { runtime, device } = fixture();
  const targets = [gain("Out1", 0)];
  await runtime.capture(targets);
  const { identity } = runtime.describe();
  device.firmware = "DSP408 V0104";
  assert.notEqual(runtime.describe().identity, identity);
  assert.throws(() => runtime.preview(targets), { code: "fader-stale" });
});

test("the router host must advertise a guarded operation before allowing a binding", async () => {
  const { runtime, device, reads } = fixture();
  device.host.nativeWrites = { gain: { optional_form: ["settings_version", "readback"] },
    limiter: { optional_form: ["settings_version", "fader_guard"] } };
  assert.deepEqual(runtime.describe().channels[0].parameters, ["limiter-threshold"]);
  await assert.rejects(runtime.capture([gain("Out1", 0)]), /unavailable/i);
  assert.deepEqual(reads, []);
});
