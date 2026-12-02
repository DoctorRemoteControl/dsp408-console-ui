import { configureGainSlider, gainAtPosition, gainPosition } from "../../settings-fields.js";

const main = document.querySelector("main");
const mute = document.querySelector("#mute");
const heading = document.querySelector("#channel-name");
const rename = document.querySelector("#rename");
const nameInput = document.querySelector("#name-input");
const delay = document.querySelector("#delay");
const gain = document.querySelector("#gain");
const readout = document.querySelector("#gain-value");
const fader = document.querySelector(".fader");
const scale = fader.querySelector(".scale");
const status = document.querySelector('[role="status"]');

for (const choice of document.querySelectorAll(".viewport-picker button")) {
  choice.addEventListener("click", () => {
    main.dataset.width = choice.dataset.width;
    for (const other of choice.parentElement.children) other.setAttribute("aria-pressed", other === choice);
  });
}

mute.addEventListener("click", () => {
  const muted = mute.getAttribute("aria-pressed") !== "true";
  mute.setAttribute("aria-pressed", muted);
  mute.textContent = muted ? "Stumm" : "Ton an";
  mute.dataset.icon = muted ? "mute" : "speaker";
});

let channelName = heading.textContent;
rename.addEventListener("click", () => {
  nameInput.value = channelName;
  heading.hidden = rename.hidden = true;
  nameInput.hidden = false;
  nameInput.focus();
  nameInput.select();
});
nameInput.pattern = "[\\x20-\\x7E]*";
nameInput.title = "Bis zu acht druckbare ASCII-Zeichen";

function finishName(accept, focusButton) {
  if (nameInput.hidden) return;
  if (accept && nameInput.validity.valid) channelName = nameInput.value.trim();
  heading.textContent = channelName || "Out 1";
  heading.hidden = rename.hidden = false;
  nameInput.hidden = true;
  if (focusButton) rename.focus();
}

nameInput.addEventListener("blur", () => finishName(true, false));
nameInput.addEventListener("keydown", event => {
  if (event.isComposing || !["Enter", "Escape"].includes(event.key)) return;
  event.preventDefault();
  if (event.key === "Escape") finishName(false, true);
  if (event.key === "Enter" && nameInput.reportValidity()) finishName(true, true);
});

let delayMs = delay.value;
delay.required = true;
delay.addEventListener("blur", () => {
  if (delay.validity.valid) delayMs = delay.value;
  else delay.value = delayMs;
});
delay.addEventListener("keydown", event => {
  if (event.key === "Enter" && delay.reportValidity()) delay.blur();
  if (event.key === "Escape") {
    delay.value = delayMs;
    delay.blur();
  }
});

const formatGain = new Intl.NumberFormat("de-DE", { minimumFractionDigits: 1, maximumFractionDigits: 1 });
configureGainSlider(gain);
let confirmedPosition = gainPosition(-16);
let gesture;

function previewGain(position) {
  gain.value = position;
  const text = formatGain.format(gainAtPosition(Number(gain.value))).replace("-", "−");
  gain.setAttribute("aria-valuetext", text + " dB");
  readout.textContent = text;
  fader.style.setProperty("--position", (100 * gain.value / gain.max) + "%");
}

function commitGain() {
  if (confirmedPosition === Number(gain.value)) return;
  confirmedPosition = Number(gain.value);
  status.textContent = "Gain übernommen · " + gain.getAttribute("aria-valuetext");
}

function positionAt(x) {
  const { track, grabOffset } = gesture;
  return Math.round((x - track.left - grabOffset) / track.width * Number(gain.max));
}

for (const db of [-60, -20, -12, 0, 12]) {
  const tick = document.createElement("span");
  tick.textContent = db > 0 ? "+" + db : String(db).replace("-", "−");
  tick.style.left = (100 * gainPosition(db) / Number(gain.max)) + "%";
  if (db === 0) tick.className = "unity";
  scale.append(tick);
}
previewGain(confirmedPosition);
gain.addEventListener("input", () => previewGain(Number(gain.value)));
gain.addEventListener("change", commitGain);

// Keep the native slider for the keyboard and assistive technology. On touch,
// wait for horizontal intent so a vertical swipe can scroll even on the thumb.
function cancelGesture() {
  gesture = undefined;
  previewGain(confirmedPosition);
}
fader.addEventListener("pointerdown", event => {
  if (!event.isPrimary || event.button !== 0 || gesture) return;
  const track = scale.getBoundingClientRect();
  const thumbX = track.left + track.width * confirmedPosition / Number(gain.max);
  const offset = event.clientX - thumbX;
  const onThumb = Math.abs(offset) <= track.left - gain.getBoundingClientRect().left;
  gesture = { id: event.pointerId, x: event.clientX, y: event.clientY, dragging: false,
    track, onThumb, grabOffset: onThumb ? offset : 0 };
  fader.setPointerCapture(event.pointerId);
  if (event.pointerType === "mouse") gain.focus({ preventScroll: true });
});
fader.addEventListener("pointermove", event => {
  if (gesture?.id !== event.pointerId) return;
  if (!gesture.dragging) {
    const dx = Math.abs(event.clientX - gesture.x);
    const dy = Math.abs(event.clientY - gesture.y);
    if (Math.max(dx, dy) < 6) return;
    if (dy >= dx) return cancelGesture();
    gesture.dragging = true;
  }
  previewGain(positionAt(event.clientX));
});
fader.addEventListener("pointerup", event => {
  if (gesture?.id !== event.pointerId) return;
  if (gesture.dragging || !gesture.onThumb) previewGain(positionAt(event.clientX));
  gesture = undefined;
  commitGain();
});
for (const type of ["pointercancel", "lostpointercapture"]) {
  fader.addEventListener(type, event => {
    if (gesture?.id === event.pointerId) cancelGesture();
  });
}
