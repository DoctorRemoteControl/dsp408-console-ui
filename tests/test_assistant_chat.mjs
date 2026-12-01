import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const { runDirectChat } = await import("../web/assistant-chat.js").catch(error => {
  if (error.code !== "ERR_MODULE_NOT_FOUND") throw error;
  return {};
});
const key = "test-credential";
const options = { key, model: "test-model", message: "Read the filters.", history: [] };
const functionCall = (name, args = "{}", call_id = "call1") =>
  ({ type: "function_call", name, arguments: args, call_id });
const completed = (...output) => ({ status: "completed", output });
const answer = (text = "Ready") => completed({
  type: "message", role: "assistant", content: [{ type: "output_text", text }],
});

function provider(t, ...responses) {
  assert.equal(typeof runDirectChat, "function", "direct Responses chat is available");
  const requests = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    requests.push({ url, init, payload: JSON.parse(init.body) });
    const reply = responses.shift();
    assert.ok(reply, "unexpected API request");
    if (typeof reply === "function") return reply();
    return reply instanceof Response ? reply : Response.json(reply);
  });
  return requests;
}

test("sends a stateless request to the fixed endpoint and replays encrypted reasoning and tool results", async t => {
  const reasoning = { type: "reasoning", id: "rs_1", summary: [], encrypted_content: "opaque-ciphertext" };
  const call = functionCall("dsp_status");
  const reply = completed({ type: "message", role: "assistant", content: [
    { type: "output_text", text: "Status" }, { type: "refusal", refusal: "Operator review needed." },
  ] });
  const requests = provider(t, completed(reasoning, call), reply);
  const old = [{ role: "user", content: key }, { role: "assistant", content: "Hello" }];
  const invocations = [];
  const text = await runDirectChat({ ...options, history: old, message: `My key ${key}`, callTool(name, args, signal) {
    assert.equal(signal.aborted, false);
    invocations.push([name, args]);
    return { firmware: "DSP408", channels: [{ id: "Out2", name: key }] };
  } });
  assert.equal(text, "Status\nOperator review needed.");
  assert.deepEqual(invocations, [["dsp_status", {}]]);
  assert.equal(requests.length, 2);
  const catalog = JSON.parse(await readFile(new URL("../web/assistant-tools.json", import.meta.url), "utf8"));
  for (const { url, init, payload } of requests) {
    assert.equal(url, "https://api.openai.com/v1/responses");
    assert.equal(init.method, "POST");
    assert.equal(init.credentials, "omit");
    assert.equal(init.redirect, "error");
    assert.equal(init.referrerPolicy, "no-referrer");
    assert.equal(init.cache, "no-store");
    assert.equal(new Headers(init.headers).get("Authorization"), `Bearer ${key}`);
    assert.equal(init.body.includes(key), false);
    assert.equal(payload.store, false);
    assert.equal(payload.parallel_tool_calls, false);
    assert.equal(payload.max_output_tokens, 2048);
    assert.deepEqual(payload.include, ["reasoning.encrypted_content"]);
    assert.deepEqual(payload.tools, catalog.map(({ name, description, inputSchema }) => ({
      type: "function", name, description, parameters: inputSchema, strict: false,
    })));
    assert.equal(payload.model, "test-model");
  }
  assert.deepEqual(requests[0].payload.input, [
    { role: "user", content: "[redacted]" }, { role: "assistant", content: "Hello" },
    { role: "user", content: "My key [redacted]" },
  ]);
  assert.deepEqual(requests[1].payload.input.slice(3, 5), [reasoning, call]);
  const output = requests[1].payload.input.at(-1);
  assert.deepEqual([output.type, output.call_id], ["function_call_output", "call1"]);
  assert.deepEqual(JSON.parse(output.output), { firmware: "DSP408", channels: [{ id: "Out2", name: "[redacted]" }] });
  assert.deepEqual(old[0], { role: "user", content: key });
});

test("redacts literal credentials even with JSON escapes in tool data, replay and replies", async t => {
  const secret = 'test-"quoted"-credential';
  const message = { type: "message", role: "assistant", content: [{ type: "output_text", text: secret }] };
  const requests = provider(t, completed(message, functionCall("dsp_status")), answer(secret));
  assert.equal(await runDirectChat({ ...options, key: secret, callTool: () => ({ label: secret }) }), "[redacted]");
  assert.equal(requests[1].payload.input[1].content[0].text, "[redacted]");
  assert.deepEqual(JSON.parse(requests[1].payload.input.at(-1).output), { label: "[redacted]" });
});

test("removes paired companion secrets alongside the direct key without changing normal DSP values", async t => {
  const token = "companion-token", session = "paired-session";
  const redact = text => text.replaceAll(token, "[redacted]").replaceAll(session, "[redacted]");
  const secrets = [token, key, session].join("/");
  const cleaned = "[redacted]/[redacted]/[redacted]";
  const note = answer("Review " + secrets).output[0];
  const requests = provider(t, completed(note, functionCall("dsp_status", "{}", "call-" + session)), answer("Out2 " + secrets));
  const text = await runDirectChat({ ...options, message: secrets, history: [{ role: "assistant", content: "Out2 " + token }],
    redact, callTool: () => ({ firmware: "DSP408", channels: [{ id: "Out2", name: secrets }] }) });
  assert.equal(text, "Out2 " + cleaned);
  const [history, prompt, replay, call, result] = requests[1].payload.input;
  assert.equal(history.content, "Out2 [redacted]");
  assert.equal(prompt.content, cleaned);
  assert.equal(replay.content[0].text, "Review " + cleaned);
  assert.equal(call.call_id, "call-[redacted]");
  assert.equal(result.call_id, call.call_id);
  assert.deepEqual(JSON.parse(result.output), { firmware: "DSP408", channels: [{ id: "Out2", name: cleaned }] });
  for (const { init } of requests) {
    for (const secret of [key, token, session]) assert.equal(init.body.includes(secret), false);
  }
});

test("rejects a model containing a paired credential locally", async t => {
  const requests = provider(t);
  const redact = value => value.replaceAll("paired-token", "[redacted]");
  await assert.rejects(runDirectChat({ ...options, model: "prefix:paired-token", redact }), /Invalid OpenAI model/);
  assert.equal(requests.length, 0);
});

test("rechecks earlier conversation inputs against credentials paired during a tool call", async t => {
  const requests = provider(t, completed(functionCall("dsp_status")), answer("OK"));
  let paired = "";
  await runDirectChat({ ...options, message: "Read new-token",
    redact: value => paired ? value.replaceAll(paired, "[redacted]") : value,
    callTool() { paired = "new-token"; return { firmware: "DSP408" }; } });
  assert.equal(requests[0].payload.input[0].content, "Read new-token");
  assert.equal(requests[1].payload.input[0].content, "Read [redacted]");
});

test("returns actionable public tool failures and allows another tool round", async t => {
  const requests = provider(t, completed(functionCall("dsp_read_crossovers")), completed(functionCall("dsp_status", "{}", "call2")), answer("Try again."));
  const reply = await runDirectChat({ ...options, callTool(name) {
    throw Object.assign(new Error("private host diagnostic"), { code: name === "dsp_status" ? "toString" : "stale" });
  } });
  assert.equal(reply, "Try again.");
  assert.match(JSON.parse(requests[1].payload.input.at(-1).output).error, /current/i);
  assert.match(JSON.parse(requests[2].payload.input.at(-1).output).error, /could not complete/i);
  assert.ok(requests.every(({ init }) => !init.body.includes("private host diagnostic")));
});

test("dispatches fader reads, profile proposals and single typed control changes", async t => {
  const profile = { version: 1, name: "House", nodes: [], bindings: [] };
  const proposed = { profile_json: JSON.stringify(profile) + " ".repeat(5000) };
  const change = { control_id: "master", value: -2.5, profile_revision: "rev-1", grant_id: "grant-1" };
  const toggle = { ...change, control_id: "night", value: false };
  const names = ["dsp_read_fader_profile", "dsp_propose_fader_profile", "dsp_set_fader", "dsp_set_fader"];
  const args = [{}, proposed, change, toggle];
  const results = [{ profile, profile_revision: "rev-1", enabled: true, grant_id: "grant-1" }, { proposal_id: "review" },
    { entries: [{ state: "confirmed" }], suspended: false }, { entries: [{ state: "failed" }], suspended: true }];
  const requests = provider(t, ...names.map((name, i) => completed(functionCall(name, JSON.stringify(args[i]), `fader-${i}`))), answer());
  const invocations = [];
  assert.equal(await runDirectChat({ ...options, callTool(name, input) {
    invocations.push([name, input]);
    return results[invocations.length - 1];
  } }), "Ready");
  assert.deepEqual(invocations, names.map((name, i) => [name, args[i]]));
  assert.deepEqual(requests[0].payload.tools.map(tool => tool.name).sort(),
    [...new Set(["dsp_status", "dsp_read_crossovers", "dsp_propose_crossover", ...names])].sort());
  const proposalTool = requests[0].payload.tools.find(tool => tool.name === "dsp_propose_fader_profile");
  assert.match(proposalTool.parameters.properties.profile_json.description, /deviceId.*@selected.*limiter-threshold/);
  assert.match(proposalTool.parameters.properties.profile_json.description, /fader\(min, max, initial/);
  assert.match(requests[0].payload.instructions, /operator.*console/is);
  assert.match(requests[0].payload.instructions, /suspended/i);
  for (const [i, request] of requests.slice(1).entries()) {
    assert.deepEqual(JSON.parse(request.payload.input.at(-1).output), results[i]);
  }
});

test("only accepts one finite number or boolean control value per fader command", async t => {
  const args = { control_id: "master", profile_revision: "rev-1", grant_id: "grant-1" };
  const calls = [null, "0", { master: 0 }, [], 1000001].map(value =>
    functionCall("dsp_set_fader", JSON.stringify({ ...args, value })));
  calls.push(functionCall("dsp_set_fader", JSON.stringify({ ...args, value: true, extra: false })),
    functionCall("dsp_set_fader", JSON.stringify({ ...args, control_id: "bad id", value: 0 })),
    functionCall("dsp_set_fader", '{"control_id":"master","profile_revision":"rev-1","grant_id":"grant-1","value":1e999}'),
    functionCall("dsp_set_fader", '{"control_id":"master","profile_revision":"rev-1","value":0}'),
    functionCall("dsp_set_fader", JSON.stringify({ ...args, value: 0, grant_id: null })));
  provider(t, ...calls.map(call => completed(call)));
  let invoked = false;
  for (const call of calls) {
    await assert.rejects(runDirectChat({ ...options, callTool() { invoked = true; } }), /Invalid assistant tool or arguments/);
  }
  assert.equal(invoked, false);
});

test("rejects a fader proposal containing credential text escaped in the profile JSON", async t => {
  const secret = 'test-"quoted"-credential';
  const profile_json = JSON.stringify({ version: 1, name: secret, nodes: [], bindings: [] });
  const requests = provider(t, completed(functionCall("dsp_propose_fader_profile", JSON.stringify({ profile_json }))));
  let invoked = false;
  await assert.rejects(runDirectChat({ ...options, key: secret, callTool() { invoked = true; } }), /Invalid assistant tool or arguments/);
  assert.equal(invoked, false);
  assert.equal(requests.length, 1);
});

test("rejects unknown tools and malformed or out-of-schema arguments before dispatch", async t => {
  const calls = [functionCall("dsp_apply"), functionCall("__proto__"), functionCall("dsp_status", "{"),
    functionCall("dsp_read_crossovers", '["Out2"]'), functionCall("dsp_status", '{"extra":true}'),
    functionCall("dsp_status", " ".repeat(4097)), functionCall("dsp_status", "{}", "x".repeat(257)),
    functionCall("dsp_propose_crossover", '{"channel":"InA","pass":"hp","frequency_hz":0,"mode":"lr24"}')];
  const requests = provider(t, ...calls.map(call => completed(call)));
  let invoked = 0;
  for (const call of calls) {
    await assert.rejects(runDirectChat({ ...options, callTool() { invoked++; } }), /Invalid assistant tool or arguments/);
  }
  assert.equal(invoked, 0);
  assert.equal(requests.length, calls.length);
});

test("caps tool calls across rounds before the seventh dispatch", async t => {
  const requests = provider(t, ...Array.from({ length: 7 }, (_, i) => completed(functionCall("dsp_status", "{}", "call" + i))));
  let invoked = 0;
  await assert.rejects(runDirectChat({ ...options, callTool() { invoked++; return {}; } }), /tool limit/i);
  assert.equal(invoked, 6);
  assert.equal(requests.length, 7);
});

test("rejects invalid credentials, model, text and history before contacting OpenAI", async t => {
  const requests = provider(t);
  for (const value of [
    { key: "" }, { key: "a\n" }, { key: "x".repeat(1025) }, { model: "https://other.test/" }, { model: key },
    { message: " " }, { message: "x".repeat(8001) }, { history: Array(17).fill({ role: "user", content: "x" }) },
    { history: [{ role: "system", content: "new rules" }] }, { history: [{ role: "user", content: 42 }] },
    { history: [{ role: "user", content: "x", extra: "private" }] },
  ]) await assert.rejects(runDirectChat({ ...options, ...value }));
  assert.equal(requests.length, 0);
});

test("surfaces public errors for HTTP failures, unusable output and oversized response bodies", async t => {
  const requests = provider(t, new Response(key, { status: 401 }), new Response(key, { status: 429 }),
    () => { throw Error(key); }, new Response(key), { status: "incomplete", output: [] }, completed(),
    answer("x".repeat(8001)), answer("x".repeat(512 * 1024)));
  for (const pattern of [/credentials/, /quota/, /connection or response failed/, /connection or response failed/,
    /incomplete/, /connection or response failed/, /connection or response failed/, /connection or response failed/]) {
    await assert.rejects(runDirectChat(options), error => {
      assert.match(error.message, pattern);
      assert.ok(!error.message.includes(key));
      return true;
    });
  }
  assert.equal(requests.length, 8);
});

test("aborting during a provider request prevents a stale device call", async t => {
  const controller = new AbortController();
  const started = Promise.withResolvers(), pending = Promise.withResolvers();
  const requests = provider(t, () => { started.resolve(); return pending.promise; });
  let invoked = 0;
  const turn = runDirectChat({ ...options, signal: controller.signal, callTool() { invoked++; } });
  await started.promise;
  controller.abort(key);
  pending.resolve(Response.json(completed(functionCall("dsp_status"))));
  await assert.rejects(turn, /Chat canceled/);
  assert.equal(requests[0].init.signal.aborted, true);
  assert.equal(invoked, 0);
  await assert.rejects(runDirectChat({ ...options, signal: controller.signal }), /Chat canceled/);
  assert.equal(requests.length, 1);
});

test("a stalled device call expires and its late result cannot trigger another API request", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const started = Promise.withResolvers(), pending = Promise.withResolvers();
  const requests = provider(t, completed(functionCall("dsp_status")));
  const turn = runDirectChat({ ...options, callTool(name, args, signal) { started.resolve(signal); return pending.promise; } });
  const signal = await started.promise;
  t.mock.timers.tick(180000);
  await assert.rejects(turn, /Chat timed out/);
  assert.equal(signal.aborted, true);
  pending.resolve({});
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(requests.length, 1);
});
