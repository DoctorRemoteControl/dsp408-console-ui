import assert from "node:assert/strict";
import test from "node:test";
import { createFaderRuntime } from "../web/fader-runtime.js";

const gain = (channel, offset, deviceId = "@selected") => ({ source: "master", deviceId, channel, parameter: "gain", offset });
const threshold = (channel, offset) => ({ ...gain(channel, offset), parameter: "limiter-threshold" });

function fixture({ firmware = "FIR408 V0113P", cached = false, extended = false } = {}) {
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
  const inputs = extended ? ["InA", "InB"] : [];
  const matrix = { firmware, settings_version: "90", outputs: status.channels.map(({id}) => ({
    channel: id, inputs: inputs.map((channel, i) => ({channel, gain_db: -6 - i, enabled: !i})),
  })) };
  const bands = Object.fromEntries(status.channels.map(({id}) => [id, { firmware, channel: id,
    settings_version: "70", bands: Array.from({length: 9}, (_, i) => ({
      band: i + 1, frequency_hz: 1000, q: 1, gain_db: -2, type: "peak", bypass: false,
    })),
  }]));
  const gates = { firmware, settings_version: "502", inputs: inputs.map(channel => ({ channel,
    threshold_db: -20, attack_ms: 10, release_ms: 100, hold_ms: 56 })) };
  const compressors = { firmware, settings_version: "42", inputs: inputs.map(channel => ({ channel,
    threshold_db: -20, attack_ms: 10, release_ms: 100, ratio: 3, knee_db: 4, frequency_hz: 1000, type: 0 })) };
  const links = { firmware, inputs: inputs.map(channel => ({channel, state:"independent", owner:null, members:[]})), outputs: status.channels.map(({ id }) => ({ channel: id,
    state: "independent", owner: null, members: [] })) };
  if (extended) {
    status.channels.push(...inputs.map(id => ({ id, gain_db: -12 })));
    status.channels.forEach(row => Object.assign(row, { muted: false, phase: "normal", delay_ms: 2 }));
  }
  const banks = { "limiters-json": limiters, "matrix-json": matrix, "gates-json": gates, "input-compressors-json": compressors };
  const fake = { status, limiters, links, reads, writes, matrix, bands, gates, view: true, writable: true };
  const host = { deviceId: "selected-device", connected: true, identity: "instance-1", label: "Stage" };
  const device = fake.device = {
    host: cached ? undefined : host, deviceId: cached ? "router-dsp" : undefined,
    targetIdentity: "instance-1", firmware, inputIds: inputs, outputIds: ["Out1", "Out2"],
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
      const {channel, value, arg1, arg2, arg3, arg4, arg5, arg6} = payload;
      const change = {peq: bands[channel], "matrix-gain": matrix, route: matrix, gate: gates,
        "input-compressor": compressors, limiter: limiters}[op] ?? status;
      assert.equal(payload.settings_version, change.settings_version);
      const scalar = status.channels.find(row => row.id === channel);
      switch (op) {
        case "mute": scalar.muted = value === "on"; break;
        case "phase": scalar.phase = value; break;
        case "delay": scalar.delay_ms = Math.floor(Number(value) * 96) / 96; break;
        case "gain": scalar.gain_db = Number(value); break;
        case "peq": Object.assign(change.bands[Number(value)-1], {
          frequency_hz: Number(arg1), q: Number(arg2), gain_db: Number(arg3), type: arg4, bypass: arg5 === "on" }); break;
        case "route": for (const point of change.outputs.find(row => row.channel === channel).inputs)
          point.enabled = value.split("+").includes(point.channel); break;
        case "matrix-gain": change.outputs.find(row => row.channel === channel).inputs.find(row => row.channel === value).gain_db = Number(arg1); break;
        case "gate": Object.assign(change.inputs.find(row => row.channel === channel), {
          threshold_db:Number(value), attack_ms:Number(arg1), release_ms:Number(arg2), hold_ms:Number(arg3) }); break;
        case "input-compressor": Object.assign(change.inputs.find(row => row.channel === channel), {
          threshold_db:Number(value), ratio:Number(arg1), attack_ms:Number(arg2), release_ms:Number(arg3),
          knee_db:Number(arg4), frequency_hz:Number(arg5), type:Number(arg6) }); break;
        case "limiter": {
          const values = [value, arg1, arg2, arg3, arg4].filter(item => item !== undefined);
          const keys = ["threshold_db", ...(arg4 === undefined ? [] : ["ratio"]), "attack_ms", "release_ms", "knee_db"];
          keys.forEach((key, index) => { limiters.outputs.find(row => row.channel === channel)[key] = Number(values[index]); });
          break;
        }
        default: throw new Error("Unexpected operation " + op);
      }
      change.settings_version = String(Number(change.settings_version) + 1);
      if (cached) status.settings_version = limiters.settings_version = change.settings_version;
      fake.afterWrite?.(op, payload);
      return { ok: true, outcome: "verified" };
    },
  };
  async function readStructured(op, params) {
    reads.push(op);
    fake.onRead?.(op);
    const data = op === "links-json" ? { ...links, settings_version: cached ? status.settings_version : links.settings_version } :
      op === "peq-json" ? bands[params.channel] : banks[op] ?? (op === "cached-status" ?
        { state: "ready", settings_version: status.settings_version, status } : status);
    return structuredClone(data);
  }
  fake.runtime = createFaderRuntime(device, {
    settingSupported: (op, channel) => extended
      ? ["gain","mute","phase","delay","peq","route","matrix-gain","gate","input-compressor","limiter"].includes(op)
      : device.outputIds.includes(channel) && ["gain", "limiter"].includes(op),
    readStructured, isCurrent: () => fake.view,
  });
  return fake;
}

test("describes available bindings without reads and captures current gain without writes", async () => {
  const { runtime, reads, writes } = fixture();
  assert.deepEqual(runtime.describe().channels[0], { id: "Out1", label: "Out1 · Left",
    parameters: ["gain", "limiter-threshold", "limiter-attack", "limiter-release", "limiter-ratio", "limiter-knee"] });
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

const absolute = (channel, parameter, value, selector = {}) =>
  ({...gain(channel, value), parameter, mode: "absolute", ...selector});

test("absolute mute, phase and delay use native fields, bounded values and confirmed scalar readback", async () => {
  const { runtime, writes } = fixture({extended: true});
  const targets = [absolute("Out1", "mute", 1), absolute("Out2", "phase", 1), absolute("Out1", "delay", 4)];
  await runtime.capture(targets);
  assert.throws(() => runtime.preview([absolute("Out1", "mute", 0.1)]), /range|switch/i);
  assert.throws(() => runtime.preview([{...targets[2], mode: "relative"}]), /capture/i);
  const { entries, error } = await runtime.apply(targets);
  assert.equal(error, undefined);
  assert.deepEqual(entries.map(row => row.current), [1, 1, 4]);
  assert.deepEqual(writes.map(row => row.value), ["4", "on", "inverted"]);
  assert.ok(writes.every(row => row.readback === "1" && !("fader_target" in row)));
});

test("PEQ edits preserve other fields and bands and take the latest revision of that channel", async () => {
  const { runtime, writes, bands } = fixture({extended: true});
  const targets = [absolute("Out1","peq-gain",-5,{band:7}), absolute("Out1","peq-bypass",1,{band:7}),
    absolute("Out1","peq-q",2,{band:4}), absolute("Out2","peq-frequency",2000,{band:7})];
  await runtime.capture(targets);
  const { error } = await runtime.apply(targets);
  assert.equal(error, undefined);
  assert.deepEqual(writes.filter(row => row.channel === "Out1").map(row => row.settings_version), ["70","71","72"]);
  assert.equal(bands.Out1.bands[3].q, 2);
  assert.deepEqual(bands.Out1.bands[6], {band:7, frequency_hz:1000, q:1, gain_db:-5, type:"peak", bypass:true});
  assert.equal(bands.Out2.bands[6].bypass, false);
  assert.equal(bands.Out2.bands[6].frequency_hz, 2000);
});

test("matrix and dynamics commands change only the selected leaf and retain other command arguments", async () => {
  const fake = fixture({extended:true});
  const targets = [absolute("Out1","matrix-route",1,{input:"InB"}), absolute("Out1","matrix-gain",-4,{input:"InA"}),
    absolute("InA","gate-release",500), absolute("InB","compressor-attack",30), absolute("Out2","limiter-ratio",5)];
  await fake.runtime.capture(targets);
  const {error} = await fake.runtime.apply(targets);
  assert.equal(error, undefined);
  const fields = op => {
    const {value,arg1,arg2,arg3,arg4,arg5,arg6} = fake.writes.find(row => row.op === op);
    return [value,arg1,arg2,arg3,arg4,arg5,arg6].filter(value => value !== undefined);
  };
  assert.deepEqual(fields("route"), ["InA+InB"]);
  assert.deepEqual(fields("matrix-gain"), ["InA","-4"]);
  assert.deepEqual(fields("gate"), ["-20","10","500","56"]);
  assert.deepEqual(fields("input-compressor"), ["-20","3","30","100","4","1000","0"]);
  assert.deepEqual(fields("limiter"), ["-10","5","21","485","4"]);
});

test("rejects unavailable selectors, malformed companions, out-of-range values and off-target readback", async () => {
  const fake = fixture({extended:true});
  const target = absolute("Out2","peq-bypass",1,{band:3});
  await assert.rejects(fake.runtime.capture([{...target, band:10}]));
  await assert.rejects(fake.runtime.capture([absolute("Out1","matrix-route",1,{input:"InC"})]));
  fake.bands.Out2.bands[2].q = null;
  await assert.rejects(fake.runtime.capture([target]));
  fake.bands.Out2.bands[2].q = 1;
  await fake.runtime.capture([target]);
  fake.afterWrite = () => { fake.bands.Out2.bands[1].gain_db = -6; };
  const result = await fake.runtime.apply([target]);
  assert.equal(result.suspended, true);
  assert.match(result.error,/changed/i);
  assert.equal(fake.writes.length,1);
});

test("C50 native capability and staff permission must address the exact PEQ field and band", async () => {
  const fake = fixture({extended:true});
  fake.device.host.nativeWrites = {peq:{optional_form:["settings_version","fader_guard","fader_target"]}};
  const target = absolute("Out1","peq-gain",-5,{band:7});
  fake.status.cache_phase = "ready";
  fake.bands.Out1.settings_version = fake.status.settings_version;
  fake.onRead = op => { if (op === "links-json") fake.links.settings_version = fake.status.settings_version; };
  // Native reads share one reviewed revision.
  fake.afterWrite = () => { fake.status.settings_version = fake.bands.Out1.settings_version; };
  await fake.runtime.capture([target]);
  const wrong = [{channel:"Out1",operation:"peq-gain-6",min:-6,max:0}];
  assert.ok((await fake.runtime.apply([target], {targetLimits:wrong})).error);
  assert.equal(fake.writes.length,0);
  const ok = [{...wrong[0],operation:"peq-gain-7"}];
  assert.equal((await fake.runtime.apply([target], {targetLimits:ok})).error,undefined);
  assert.equal(fake.writes[0].fader_target,"peq-gain-7");
});

test("a changed companion in a rewritten processor record leaves its write unverified", async () => {
  const fake = fixture({extended: true});
  const target = absolute("Out2","limiter-release",300);
  await fake.runtime.capture([target]);
  fake.afterWrite = () => { fake.limiters.outputs[1].ratio = 2; };
  const result = await fake.runtime.apply([target]);
  assert.equal(result.suspended, true);
  assert.equal(result.entries[0].state, "unverified");
});

test("capture requires the complete reviewed crosspoint row when its gain can be written", async () => {
  const fake = fixture({extended: true});
  fake.matrix.outputs[0].inputs[1].gain_db = null;
  await assert.rejects(fake.runtime.capture([absolute("Out1", "matrix-gain", -10, {input: "InA"})]));
  assert.equal(fake.writes.length, 0);
});

test("describes only observed or advertised scalar reads and excludes a fixed limiter ratio", () => {
  const fake = fixture({firmware:"DSP408 V0104", extended:true});
  fake.device.host.readOnly = true;
  for (const row of fake.status.channels) delete row.delay_ms;
  const display = fake.runtime.describe().displayChannels.find(row => row.id === "Out1").parameters;
  assert.ok(display.includes("mute"));
  assert.ok(!display.includes("limiter-ratio"));
  assert.ok(!display.includes("delay"));
  assert.deepEqual(fake.runtime.describe().channels, []);
});

test("previews the DSP selector for arbitrary frequency, Q and delay before checking a widget range", async () => {
  const fake = fixture({extended:true});
  const targets = [absolute("Out2","peq-frequency",1210,{band:1}), absolute("Out2","peq-q",1.01,{band:2}),
    absolute("InB","delay",0.021)];
  await fake.runtime.capture(targets);
  const preview = fake.runtime.preview(targets);
  assert.deepEqual(preview.map(row => row.requested), [1203.025036, 1, 0.020834]);
  const result = await fake.runtime.apply([targets[2]], {targetLimits:[{channel:"InB",operation:"delay",min:0.021,max:0.03}]});
  assert.ok(result.error);
  assert.equal(fake.writes.length,0);
});

test("a host can restrict surface writes to scalar channels with verified readback", async () => {
  const fake = fixture({extended: true});
  fake.device.host.faderWriteChannels = { mute: ["Out2"] };
  const description = fake.runtime.describe();
  assert.ok(!description.channels.find(row => row.id === "Out1").parameters.includes("mute"));
  assert.ok(description.displayChannels.find(row => row.id === "Out1").parameters.includes("mute"));
  await assert.rejects(fake.runtime.capture([absolute("Out1", "mute", 1)]), /unavailable/i);
  await fake.runtime.capture([absolute("Out2", "mute", 1)]);
});
