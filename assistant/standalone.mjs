// The Python process owns the DSP connection. This worker runs the same tools as the browser.
import { createInterface } from "node:readline";
import { createAssistantDevice } from "../web/assistant-device.js";

const input = createInterface({input: process.stdin, terminal: false})[Symbol.asyncIterator]();
const send = value => process.stdout.write(JSON.stringify(value) + "\n");
async function next() {
  const {value, done} = await input.next();
  return done ? null : JSON.parse(value);
}
async function request(message) {
  send(message);
  const reply = await next();
  if (!reply || reply.error) throw new Error(reply?.error || "DSP host disconnected.");
  return reply.result;
}
const {description, enableApply} = await next();
const read = (operation, query = {}) => request({method: "read", operation, query});
const device = createAssistantDevice({
  status: () => read("status"), capabilities: () => read("capabilities"), read,
  canRead(operation, channel) {
    const channels = description.readChannels?.[operation];
    return description.reads.includes(operation) && (!channel || !channels?.length || channels.includes(channel));
  },
  canWrite: op => !description.readOnly && description.writes.includes(op),
  identity: () => description.identity,
  queue: work => work(),
  async postSetting(operation, channel, [value, frequency, mode], version) {
    if (!enableApply || operation !== "crossover") throw new Error("Standalone writes are disabled.");
    const data = await request({method: "write", operation, body: {
      channel, value, arg1: String(frequency), arg2: mode, settings_version: version, readback: "1",
    }});
    if (data?.ok !== true) throw new Error("The DSP did not confirm the command.");
    return data.outcome === "acknowledged" ? {acknowledgedOnly: true} : data.readback;
  },
});
let pending;
for (let call; (call = await next()) !== null;) {
  try {
    let result;
    if (call.name === "dsp_apply_crossover") {
      if (!enableApply || !pending || call.arguments?.proposal_id !== pending.proposal_id)
        throw new Error("No matching standalone proposal.");
      const selected = pending;
      pending = undefined;
      result = await device.apply(selected);
    } else {
      if (call.name === "dsp_propose_crossover") pending = undefined;
      result = await device.call(call.name, call.arguments);
      if (result.proposal_id) pending = result;
    }
    send({result});
  } catch (error) {
    send({error: error.message});
  }
}
