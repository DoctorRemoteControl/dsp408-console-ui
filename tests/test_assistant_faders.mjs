import assert from "node:assert/strict";
import test from "node:test";
import { createAssistantFaders, createFaderProfileStore } from "../web/assistant-faders.js";
import { createFaderRuntime } from "../web/fader-runtime.js";

const storageKey = "dsp408.ui.faderProfile.v1";
const profile = {
  version: 1, name: "House levels",
  nodes: [
    { id: "trim", type: "fader", min: -6, max: 3, initial: -2 },
    { id: "night", type: "switch", initial: false },
    { id: "factor", type: "scale", input: "trim", factor: 2 },
    { id: "source", type: "if", condition: "night", then: "factor", else: "trim" },
  ],
  bindings: ["Out1", "Out2"].map(channel => ({ channel, source: "source", deviceId: "@selected", parameter: "gain" })),
};

function storageFixture() {
  const data = new Map();
  const storage = { getItem: key => data.get(key) ?? null, setItem: (key, value) => data.set(key, value) };
  const eventTarget = new EventTarget();
  const profiles = createFaderProfileStore({ storage, eventTarget });
  return { storage, eventTarget, profiles, other: () => createFaderProfileStore({ storage, eventTarget: new EventTarget() }) };
}

function fixture(profileOverride = profile) {
  const store = storageFixture();
  const { revision } = store.profiles.save(profileOverride);
  const firmware = "DSP408 V0104";
  const status = { firmware, settings_version: "10", active_slot: "U01", channels: [
    { id: "Out1", gain_db: -12 }, { id: "Out2", gain_db: -20 },
  ] };
  const writes = [];
  const reads = [];
  const fake = { ...store, writes, reads, revision, status };
  const host = { deviceId: "stage", connected: true };
  const device = fake.device = {
    host, firmware, targetIdentity: "connection-1", inputIds: [], outputIds: ["Out1", "Out2"], channels: new Map(),
    canRead: () => true,
    writableStatus: () => Boolean(device.firmware),
    queueTask: callback => Promise.resolve().then(callback),
    operationUrl: operation => operation,
    async request(operation, options) {
      assert.equal(operation, "gain");
      await fake.beforeDispatch?.(options.signal);
      options.validateFaderBinding();
      options.signal.throwIfAborted();
      const { channel, value, settings_version, readback } = Object.fromEntries(options.body);
      assert.equal(settings_version, status.settings_version);
      assert.equal(readback, "1");
      writes.push([channel, Number(value)]);
      status.channels.find(row => row.id === channel).gain_db = Number(value);
      status.settings_version = String(Number(status.settings_version) + 1);
      await fake.afterDispatch?.(options.signal);
      return { ok: true, settings_version: status.settings_version };
    },
  };
  const runtime = createFaderRuntime(device, {
    settingSupported: op => op === "gain",
    isCurrent: () => host.connected,
    readDeviceStatus: async () => { device.firmware = firmware; },
    readStructured: async operation => {
      reads.push(operation);
      await fake.beforeRead?.(operation);
      return structuredClone(operation === "links-json" ? { firmware, inputs: [], outputs: device.outputIds.map(channel => ({
        channel, state: "independent", owner: null, members: [],
      })) } : status);
    },
  });
  const faders = fake.faders = createAssistantFaders({ profiles: store.profiles, runtime });
  fake.read = () => faders.call("dsp_read_fader_profile", {});
  fake.set = async (control_id, value, signal) => {
    const { grant_id } = await fake.read();
    return faders.call("dsp_set_fader", { control_id, value, profile_revision: revision, grant_id: grant_id ?? "revoked" }, { signal });
  };
  return fake;
}

test("reads previously saved profiles and compares revisions against changes from another tab", () => {
  const { profiles, storage, other } = storageFixture();
  assert.equal(profiles.read().profile, null);
  storage.setItem(storageKey, JSON.stringify(profile, null, 2));
  const initial = profiles.read();
  assert.equal(initial.profile.nodes[0].step, 0.1);
  assert.equal(other().read().revision, initial.revision);
  assert.equal(profiles.save(initial.profile, initial.revision).revision, initial.revision);
  const later = other().save({ ...profile, name: "Monitor levels" }, initial.revision);
  assert.notEqual(later.revision, initial.revision);
  assert.throws(() => profiles.save(profile, initial.revision), { code: "fader_profile_changed" });
  assert.equal(profiles.read().profile.name, "Monitor levels");
});

test("notifies same-tab and cross-tab subscribers and reports invalid stored and incoming profiles", () => {
  const { profiles, storage, eventTarget, other } = storageFixture();
  const revisions = [];
  const unsubscribe = profiles.subscribe(() => revisions.push(profiles.read().revision));
  const saved = profiles.save(profile);
  const edited = other().save({ ...profile, name: "Stage levels" });
  eventTarget.dispatchEvent(Object.assign(new Event("storage"), { key: storageKey, storageArea: storage }));
  assert.deepEqual(revisions, [saved.revision, edited.revision]);
  unsubscribe();
  assert.throws(() => profiles.save({ ...profile, api_key: "fixture" }), { code: "unknown-field" });
  storage.setItem(storageKey, "{");
  assert.throws(profiles.read, /saved fader profile/);
});

test("prepares proposals without writes and saves only the pending review for the original profile", async () => {
  const { faders, profiles, other, writes, read } = fixture();
  const next = { ...profile, name: "Updated", bindings: [profile.bindings[1]] };
  const propose = () => faders.call("dsp_propose_fader_profile", { profile_json: JSON.stringify(next) });
  const current = await read();
  assert.equal(current.profile_revision, profiles.read().revision);
  assert.deepEqual(current.controls.map(({ id, value }) => [id, value]), [["trim", -2], ["night", false]]);
  const proposal = await propose();
  assert.equal(proposal.previous_name, "House levels");
  assert.deepEqual(proposal.targets.map(({ channel, current, proposed }) => [channel, current?.default_value,
    current?.offset, proposed?.source, proposed?.offset]), [["Out1", -2, 0, undefined, undefined], ["Out2", -2, 0, "source", 0]]);
  assert.equal((await read()).profile.name, "House levels");
  assert.deepEqual(writes, []);
  other().save({ ...profile, name: "Newer edit" });
  assert.throws(() => faders.apply(proposal), { code: "fader_profile_changed" });
  const revised = await propose();
  assert.equal(faders.apply(revised).profile.name, "Updated");
  assert.equal((await read()).profile.name, "Updated");
  assert.throws(() => faders.apply(revised), { code: "stale" });
  await assert.rejects(() => faders.call("dsp_propose_fader_profile", { profile_json: "{" }), { code: "invalid_arguments" });
  await assert.rejects(() => faders.call("dsp_apply_fader_profile", revised), { code: "unavailable" });
});

test("assistant reports captured absolute gain and preserves relative targets on the same fader", async () => {
  const { faders, read, set, writes } = fixture({ ...profile, nodes: [{ ...profile.nodes[0], min: -60 }],
    bindings: [{ ...profile.bindings[0], source: "trim", mode: "absolute" },
      { ...profile.bindings[1], source: "trim" }] });
  await faders.enable();
  assert.equal((await read()).controls[0].value, -12);
  await set("trim", -13);
  assert.deepEqual(writes, [["Out1", -13], ["Out2", -21]]);
});

test("requires local permission and applies successive virtual positions relative to a read-only baseline", async () => {
  const { faders, reads, writes, read, set } = fixture();
  await assert.rejects(() => set("trim", -3), { code: "fader_permission_required" });
  assert.deepEqual(reads, []);
  assert.equal((await faders.enable()).enabled, true);
  assert.deepEqual(writes, []);
  const first = await set("trim", -3);
  assert.deepEqual(first.entries.map(row => [row.baseline, row.current, row.offset, row.state]),
    [[-12, -13, -1, "confirmed"], [-20, -21, -1, "confirmed"]]);
  const second = await set("night", true);
  assert.deepEqual(second.entries.map(row => [row.baseline, row.current, row.offset, row.state]),
    [[-12, -16, -4, "confirmed"], [-20, -24, -4, "confirmed"]]);
  assert.deepEqual((await read()).controls.map(({ id, value }) => [id, value]), [["trim", -3], ["night", true]]);
  assert.deepEqual(writes, [["Out1", -13], ["Out2", -21], ["Out1", -16], ["Out2", -24]]);
});

test("rejects malformed, stale, and out-of-range commands without changing virtual positions", async () => {
  const { faders, set, writes, read } = fixture();
  await faders.enable();
  for (const [id, value] of [["trim", "-3"], ["trim", -7], ["trim", Infinity], ["night", 1], ["source", 1]]) {
    await assert.rejects(() => set(id, value), { code: "invalid_arguments" });
  }
  const { grant_id } = await read();
  await assert.rejects(() => faders.call("dsp_set_fader", { control_id: "trim", value: -3, profile_revision: "bad", grant_id }),
    { code: "fader_profile_changed" });
  assert.equal((await read()).controls[0].value, -2);
  assert.deepEqual(writes, []);
  assert.equal(faders.status().enabled, true);
});

test("revokes permission on a profile save or device change and publishes only changed status", async () => {
  const { faders, profiles, device, set } = fixture();
  const states = [];
  faders.subscribe(() => states.push(faders.status()));
  device.firmware = undefined;
  await faders.enable();
  assert.equal(faders.status().enabled, true);
  const notifications = states.length;
  faders.sync();
  assert.equal(states.length, notifications);
  device.targetIdentity = "connection-2";
  faders.sync();
  assert.equal(faders.status().enabled, false);
  assert.equal(states.at(-1).enabled, false);
  await assert.rejects(() => set("trim", -3), { code: "fader_permission_required" });
  await faders.enable();
  profiles.save({ ...profile, name: "New profile" });
  assert.equal(states.at(-1).enabled, false);
  await assert.rejects(() => set("trim", -3), { code: "fader_profile_changed" });
});

test("rechecks the working profile in the native write queue before a storage event arrives", async () => {
  const fake = fixture();
  await fake.faders.enable();
  fake.beforeDispatch = () => fake.other().save({ ...profile, name: "Other tab" });
  const result = await fake.set("trim", -3);
  assert.equal(result.suspended, true);
  assert.deepEqual(result.entries.map(row => row.state), ["not-sent", "not-sent"]);
  assert.deepEqual(fake.writes, []);
  assert.equal(fake.faders.status().enabled, false);
});

test("cancels a remote write on session abort and reports a partially sent group", async () => {
  const fake = fixture();
  const session = new AbortController();
  await fake.faders.enable();
  fake.afterDispatch = signal => {
    session.abort();
    assert.equal(signal.aborted, true);
  };
  const result = await fake.set("trim", -3, session.signal);
  assert.equal(result.suspended, true);
  assert.deepEqual(result.entries.map(row => row.state), ["unverified", "not-sent"]);
  assert.deepEqual(fake.writes, [["Out1", -13]]);
  assert.equal(fake.faders.status().enabled, false);
});

test("refreshes the native DSP snapshot and suspends the grant if the preset changes", async () => {
  const { faders, set, writes, status } = fixture();
  await faders.enable();
  status.active_slot = "U02";
  const result = await set("trim", -3);
  assert.equal(result.suspended, true);
  assert.deepEqual(writes, []);
  assert.equal(faders.status().enabled, false);
});

test("refuses to use a changed canonical profile under a reused storage token", async () => {
  const { faders, storage, set, writes } = fixture();
  await faders.enable();
  const proposed = await faders.call("dsp_propose_fader_profile", { profile_json: JSON.stringify(profile) });
  const raw = JSON.parse(storage.getItem(storageKey));
  storage.setItem(storageKey, JSON.stringify(raw, null, 2));
  assert.equal(faders.status().enabled, true);
  raw.profile.nodes[0].max = 4;
  storage.setItem(storageKey, JSON.stringify(raw));
  await assert.rejects(() => set("trim", -3), { code: "fader_profile_changed" });
  assert.equal(faders.status().enabled, false);
  assert.throws(() => faders.apply(proposed), { code: "fader_profile_changed" });
  assert.deepEqual(writes, []);
});

test("reports the initial value for a control whose ID is also an object method", async () => {
  const { faders, profiles, read } = fixture();
  profiles.save({ ...profile, nodes: [...profile.nodes, { id: "toString", type: "switch", initial: false }] });
  await faders.enable();
  assert.equal((await read()).controls.find(control => control.id === "toString").value, false);
});

test("does not grant assistant fader control when the profile has no adjustable controls", async () => {
  const { faders, profiles, reads } = fixture();
  profiles.save({ ...profile, nodes: [{ id: "source", type: "constant", value: -2 }] });
  assert.equal(faders.status().canEnable, false);
  await assert.rejects(faders.enable, { code: "unavailable" });
  assert.deepEqual(reads, []);
});

test("refuses a command for a revoked grant even after the same profile is enabled again", async () => {
  const { faders, read, writes, revision } = fixture();
  assert.equal((await read()).grant_id, null);
  await faders.enable();
  const { grant_id: firstGrant } = await read();
  assert.ok(firstGrant);
  faders.disable();
  assert.equal((await read()).grant_id, null);
  await faders.enable();
  const { grant_id: nextGrant } = await read();
  assert.notEqual(nextGrant, firstGrant);
  const args = { control_id: "trim", value: -3, profile_revision: revision, grant_id: firstGrant };
  await assert.rejects(() => faders.call("dsp_set_fader", args), { code: "fader_permission_required" });
  assert.deepEqual(writes, []);
  assert.equal((await faders.call("dsp_set_fader", { ...args, grant_id: nextGrant })).suspended, false);
});

test("checks a companion job deadline again immediately before native dispatch", async context => {
  const fake = fixture();
  let now = 100;
  context.mock.method(Date, "now", () => now);
  await fake.faders.enable();
  const { grant_id, profile_revision } = await fake.read();
  const args = { control_id: "trim", value: -3, profile_revision, grant_id };
  await assert.rejects(() => fake.faders.call("dsp_set_fader", args, { expiresAt: 100 }), { code: "stale" });
  assert.equal(fake.faders.status().enabled, true);
  fake.beforeDispatch = () => { now = 110; };
  const result = await fake.faders.call("dsp_set_fader", args, { expiresAt: 110 });
  assert.equal(result.suspended, true);
  assert.deepEqual(result.entries.map(row => row.state), ["not-sent", "not-sent"]);
  assert.deepEqual(fake.writes, []);
  assert.equal(fake.faders.status().enabled, false);
});

test("assistant changes only the requested control and reviews PEQ bands separately", async () => {
  const { profiles } = storageFixture();
  const nodes = [1, 2].map(n => ({ id: "band" + n, type: "fader", min: -12, max: 12, initial: 4 }));
  const bindings = nodes.map(({ id }, i) => ({ channel: "InA", parameter: "peq-gain", band: i + 1,
    source: id, deviceId: "@selected", mode: "absolute" }));
  const doc = { version: 1, name: "EQ", nodes, bindings };
  const writes = [];
  const runtime = { describe: () => ({ deviceId: "stage", identity: "here", channels: [{ id: "InA", parameters: ["peq-gain"] }] }),
    capture: targets => targets.map((target, i) => ({ ...target, current: i - 2 })),
    disarm() {}, apply: entries => { writes.push(...entries); return { entries, suspended: false }; } };
  const faders = createAssistantFaders({ profiles, runtime });
  const proposal = await faders.call("dsp_propose_fader_profile", { profile_json: JSON.stringify(doc) });
  assert.deepEqual(proposal.targets.map(target => target.band), [1, 2]);
  faders.apply(proposal);
  await faders.enable();
  const { grant_id, profile_revision, controls } = await faders.call("dsp_read_fader_profile", {});
  assert.deepEqual(controls.map(control => control.value), [-2, -1]);
  await faders.call("dsp_set_fader", { grant_id, profile_revision, control_id: "band2", value: 3 });
  assert.deepEqual(writes, [{ ...bindings[1], offset: 3 }]);
});
