import * as PIXI from "pixi.js";
import { Live2DModel } from "pixi-live2d-display/cubism4";
import "@fontsource-variable/jetbrains-mono"; // bundled JetBrains Mono (OFL)
import { invoke as tauriInvoke } from "@tauri-apps/api/core";
import { register as registerShortcut } from "@tauri-apps/plugin-global-shortcut";
import { listen } from "@tauri-apps/api/event";
import { VV_NAMES, VV_STYLES } from "./voicevox-en.js";
import { getCurrentWindow, cursorPosition, currentMonitor, monitorFromPoint, LogicalSize, PhysicalPosition, PhysicalSize } from "@tauri-apps/api/window";

// In the Tauri window, calls go through Rust (src-tauri/src/lib.rs).
// In a plain browser (vite dev preview) there is no Rust side, so call the HF router directly.
const IN_TAURI = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
async function invoke(cmd, args = {}) {
  if (IN_TAURI) return tauriInvoke(cmd, args);
  if (cmd === "has_saved_token") return false;
  if (cmd === "local_status") return fetch("http://127.0.0.1:8357/health").then((r) => (r.ok ? "ready" : "loading"), () => "starting");
  if (cmd === "chat" && args.provider !== "hf") {
    const r = await fetch("http://127.0.0.1:8357/v1/chat/completions", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ messages: args.messages, max_tokens: 300, temperature: args.temperature ?? 0.8 }),
    }).catch((e) => { throw "Local model isn't running (start the desktop app): " + e; });
    const text = await r.text();
    if (!r.ok) throw `Local model returned ${r.status}: ${text}`;
    return JSON.parse(text).choices[0].message.content;
  }
  if (cmd === "chat") {
    if (!args.token) throw "No Hugging Face token. Paste one in ⚙ Settings (browser preview can't read HF_TOKEN).";
    const r = await fetch("https://router.huggingface.co/v1/chat/completions", {
      method: "POST",
      headers: { Authorization: `Bearer ${args.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model: args.model, messages: args.messages, max_tokens: 300, temperature: args.temperature ?? 0.8 }),
    });
    const text = await r.text();
    if (!r.ok) throw `Hugging Face returned ${r.status}: ${text}`;
    return JSON.parse(text).choices[0].message.content;
  }
  throw `Unknown command ${cmd}`;
}

window.PIXI = PIXI;
Live2DModel.registerTicker(PIXI.Ticker);

// ---------- models ----------
// The bundled rig, plus any VTube Studio model found on disk (Steam Workshop + VTS's own model folder),
// served by the Rust side at http://vmodel.localhost/<folder-id>/<file>.
const BUNDLED = [
  { id: "retrynow-miku", name: "Miku (RetrynowMiku)", base: "/model/", file: "RetrynowMiku.model3.json", vtube: "RetrynowMiku.vtube.json", defaultManual: ["Watermark"] },
];

// Emotion tag (from the LLM) -> face inputs + expressions.
//   smile/brows: VTS-style 0..1 inputs, eye: eye-openness multiplier, tilt: head roll (deg),
//   exp: regex matched against the model's expression (hotkey) names, gesture: one-shot head movement
const EMOTIONS = {
  neutral:   { smile: 0.55, brows: 0.5, eye: 1 },
  happy:     { smile: 1, brows: 0.75, eye: 0.9, gesture: "nod", exp: /^(?!.*fang).*(smile|happy|joy)/i },
  excited:   { smile: 1, brows: 0.95, eye: 1.15, gesture: "bounce", exp: /star|sparkl|excit|heart ?eye/i },
  shy:       { smile: 0.7, brows: 0.6, eye: 0.75, tilt: 8, lookAway: true, exp: /blush|chest|shy/i },
  sad:       { smile: 0.1, brows: 0.15, eye: 0.7, tilt: -4, exp: /tear|gloom|sad/i },
  crying:    { smile: 0, brows: 0.05, eye: 0.6, exp: /cry/i },
  angry:     { smile: 0.15, brows: 0, eye: 0.85, gesture: "shake", exp: /angry|anger|mad\b|gloom|rage/i },
  surprised: { smile: 0.5, brows: 1, eye: 1.3, gesture: "jolt", exp: /wide ?mouth|shock|surpris/i },
  nervous:   { smile: 0.4, brows: 0.35, eye: 1.05, lookAway: true, exp: /sweat|nervous/i },
  smug:      { smile: 1, brows: 0.6, eye: 0.8, tilt: -6, exp: /fang|smug|squin/i },
  thinking:  { smile: 0.5, brows: 0.8, eye: 0.9, tilt: 7, lookUp: true },
};
const EMOTION_NAMES = Object.keys(EMOTIONS);

// Used when a model has no vtube.json: map inputs onto the standard Cubism parameter ids.
const DEFAULT_MAPPING = [
  ["FaceAngleX", "ParamAngleX", -30, 30, -30, 30], ["FaceAngleY", "ParamAngleY", -30, 30, -30, 30],
  ["FaceAngleZ", "ParamAngleZ", -30, 30, -30, 30], ["FaceAngleX", "ParamBodyAngleX", -30, 30, -10, 10],
  ["FaceAngleZ", "ParamBodyAngleZ", -30, 30, -10, 10], ["MouthOpen", "ParamMouthOpenY", 0, 1, 0, 1],
  ["MouthSmile", "ParamMouthForm", 0, 1, -1, 1], ["EyeOpenLeft", "ParamEyeLOpen", 0, 1, 0, 1],
  ["EyeOpenRight", "ParamEyeROpen", 0, 1, 0, 1], ["EyeRightX", "ParamEyeBallX", -1, 1, -1, 1],
  ["EyeRightY", "ParamEyeBallY", -1, 1, -1, 1], ["Brows", "ParamBrowLY", 0, 1, -1, 1], ["Brows", "ParamBrowRY", 0, 1, -1, 1],
].map(([Input, OutputLive2D, InputRangeLower, InputRangeUpper, OutputRangeLower, OutputRangeUpper]) => ({ Input, OutputLive2D, InputRangeLower, InputRangeUpper, OutputRangeLower, OutputRangeUpper }));

// ---------- settings ----------
const store = {
  get: (k, d) => { try { const v = localStorage.getItem(k); return v === null ? d : JSON.parse(v); } catch { return d; } },
  set: (k, v) => localStorage.setItem(k, JSON.stringify(v)),
};
const settings = {
  provider: store.get("provider2", "auto"),
  geminiKey: store.get("geminiKey", ""),
  geminiModel: store.get("geminiModel", ""),
  extraPrompt: store.get("extraPrompt", ""),
  token: store.get("token", ""),
  model: store.get("model", "meta-llama/Llama-3.1-8B-Instruct"),
  engine: store.get("engine", "kokoro"),
  voice: store.get("voice", ""),
  kokoroVoice: store.get("kokoroVoice2", ""), // "" = the Yu Perennia bot's default-voice
  vvUrl: store.get("vvUrl", "http://127.0.0.1:50021"),
  vvSpeaker: store.get("vvSpeaker", 8),
  vvSpeakerName: store.get("vvSpeakerName", "春日部つむぎ"),
  pitch: store.get("pitch", 0.5),
  voicePar: store.get("voicePar", 1), // voice lines synthesized at once (1-5)
  micLang: store.get("micLang", "en"),
  sttEngine: store.get("sttEngine", "gemini"),
  showThinking: store.get("showThinking", true),
  herName: store.get("herName", ""), // "" = Yu Perennia
  overlayIdleSec: store.get("overlayIdleSec", 20), // overlay: hide everything but her after this long untouched (0 = never)
  discordOn: store.get("discordOn", false),
  discordDoing: store.get("discordDoing", true),
  discordId: store.get("discordId", ""),
  volume: store.get("volume", 1), // her voice only, 0..1.5
  pcActions: store.get("pcActions", true), // {open:..} {web:..} {volume:..} etc. when asked
  vision: store.get("vision", "off"), // "off" | "idle" (look when you've been quiet) | "interval"
  visionEverySec: store.get("visionEverySec", 60), // interval mode
  visionMax: store.get("visionMax", 300), // automatic glances sent per day (unchanged screens don't count)
  japanese: store.get("japanese", false), // legacy; bubbleLang replaces it
  bubbleLang: store.get("bubbleLang", store.get("japanese", false) ? "ja" : "auto"),
  voiceLang: store.get("voiceLang", "same"),
  rig: store.get("rig2", "auto:sheep-girl"), // default look: Sheep Girl (Steam Workshop), Miku if she's missing
  mode: store.get("mode", "chat"), // chat | research
};
let history = store.get("history", []);

// ---------- PIXI / model ----------
const canvas = document.getElementById("stage");
const app = new PIXI.Application({ view: canvas, resizeTo: window, backgroundAlpha: 0, antialias: true, preserveDrawingBuffer: true, autoDensity: true, resolution: window.devicePixelRatio || 1 });

let models = [...BUNDLED];
let current = null; // entry from `models`
let model, core, P; // P: parameter id -> index
let mapping = DEFAULT_MAPPING;
let expressions = {}; // name -> [{id, value, blend}]
let animations = []; // hotkey motions: [{name, index}]
const state = {
  t: 0, emotion: "neutral", emotionUntil: 0,
  cur: { smile: 0.55, brows: 0.5, eye: 1, tilt: 0 },
  expWeights: {}, manual: new Set(), touched: [],
  talk: 0, mouthOpen: 0, gesture: null,
  blink: { next: 2, t: -1 },
};

const baseUrl = (m) => m.base;
const joinUrl = (m, rel) => m.base + rel.split("/").map(encodeURIComponent).join("/");
const fetchJson = (url) => fetch(url).then((r) => { if (!r.ok) throw new Error(`${r.status} ${url}`); return r.json(); });
// The character is Yu (persona from the Discord bot); the Live2D rig is just her current look.
let persona = { name: "Yu", full_name: "Yu Perennia" };
const modelName = () => persona.name;

async function refreshModelList() {
  try {
    const found = await invoke("list_models");
    models = [...BUNDLED, ...found];
  } catch (e) { console.warn("list_models failed", e); }
  const sel = document.getElementById("set-rig");
  sel.innerHTML = "";
  for (const m of models) {
    const o = document.createElement("option");
    o.value = m.id; o.textContent = m.name + (m.source ? `  — ${m.source}` : "");
    if (m.id === settings.rig) o.selected = true;
    sel.appendChild(o);
  }
  const ws = models.filter((m) => m.source === "Steam Workshop").length;
  document.getElementById("rig-count").textContent =
    `${models.length} model(s) found` + (ws ? ` — ${ws} from Steam Workshop` : " — none from Steam Workshop yet (Steam may still be downloading)");
  return models;
}

async function loadModel(entry) {
  const loading = document.getElementById("loading");
  loading.textContent = `Loading ${entry.name}…`;
  loading.classList.remove("hidden");
  if (model) { app.stage.removeChild(model); model.destroy(); model = null; }

  // model3.json + vtube.json (VTS: parameter mapping, expression hotkeys, idle animation)
  const json = await fetchJson(joinUrl(entry, entry.file));
  const vts = entry.vtube ? await fetchJson(joinUrl(entry, entry.vtube)).catch(() => null) : null;
  const hotkeys = (vts?.Hotkeys || []).filter((h) => h.File);
  const exprHotkeys = hotkeys.filter((h) => h.Action === "ToggleExpression" && /\.exp3\.json$/i.test(h.File));
  const animHotkeys = hotkeys.filter((h) => h.Action === "TriggerAnimation" && /\.motion3\.json$/i.test(h.File));
  const idle = vts?.FileReferences?.IdleAnimation;

  // Register idle + hotkey animations as motion groups so pixi-live2d-display can play them.
  json.FileReferences.Motions = { ...(json.FileReferences.Motions || {}) };
  if (idle) json.FileReferences.Motions.Idle = [{ File: idle }];
  if (animHotkeys.length) json.FileReferences.Motions.Hotkey = animHotkeys.map((h) => ({ File: h.File }));
  json.url = joinUrl(entry, entry.file);

  model = await Live2DModel.from(json, { autoInteract: false });
  current = entry;
  app.stage.addChild(model);
  core = model.internalModel.coreModel;
  model.internalModel.eyeBlink = undefined; // we blink ourselves (idle motions would otherwise stop it)
  const params = core.getModel().parameters;
  P = {};
  params.ids.forEach((id, i) => (P[id] = i));
  state.defaults = params.defaultValues;
  state.min = params.minimumValues;
  state.max = params.maximumValues;

  mapping = (vts?.ParameterSettings?.length ? vts.ParameterSettings : DEFAULT_MAPPING).filter((m) => m.OutputLive2D in P);

  // Expressions: VTS hotkeys first, then model3 Expressions.
  expressions = {}; state.expWeights = {}; state.touched = [];
  const exprList = exprHotkeys.length
    ? exprHotkeys.map((h) => ({ name: h.Name || h.File.replace(/\.exp3\.json$/i, ""), file: h.File }))
    : (json.FileReferences.Expressions || []).map((e) => ({ name: e.Name, file: e.File }));
  await Promise.all(exprList.map(async ({ name, file }) => {
    try {
      const j = await fetchJson(joinUrl(entry, file));
      expressions[name] = (j.Parameters || [])
        .filter((p) => p.Id in P && !((p.Blend || "Add") === "Add" && p.Value === 0))
        .map((p) => ({ id: p.Id, value: p.Value, blend: p.Blend || "Add" }));
      state.expWeights[name] = 0;
    } catch (e) { console.warn("expression failed", name, e); }
  }));
  animations = animHotkeys.map((h, index) => ({ name: h.Name || h.File.replace(/\.motion3\.json$/i, ""), index }));
  await findHeadDrawables(entry, json);

  state.manual = new Set(store.get("manual_" + entry.id, entry.defaultManual || []).filter((n) => n in expressions));
  const savedView = store.get(viewKey(), null);
  view = savedView || { zoom: 1, dx: 0, dy: 0 };
  layoutModel();
  if (overlay && !savedView) autoFit();
  hookAnimation();
  buildExpressionPanel();
  setMode(settings.mode);
  loading.classList.add("hidden");
}

async function switchModel(id) {
  const entry = models.find((m) => m.id === id)
    || (id === "auto:sheep-girl" && models.find((m) => /sheep girl/i.test(m.name)))
    || models[0];
  try {
    await loadModel(entry);
    settings.rig = entry.id; store.set("rig2", entry.id);
  } catch (e) {
    console.error(e);
    document.getElementById("loading").textContent = `Couldn't load ${entry.name}: ${e}`;
    if (entry.id !== BUNDLED[0].id) setTimeout(() => switchModel(BUNDLED[0].id), 2500);
  }
}

// --- placement: fit, then user zoom/pan (saved per model) ---
let view = { zoom: 1, dx: 0, dy: 0 };
// zoom/pan is saved per model and per layout (window vs overlay)
const viewKey = () => (overlay ? "view_ov3_" : "view_") + (current?.id || "");
const saveView = () => current && store.set(viewKey(), view);
function layoutModel() {
  if (!model) return;
  const w = window.innerWidth, h = window.innerHeight;
  model.scale.set(1);
  const base = Math.min(w / model.width, (h * (overlay ? 0.96 : 1.0)) / model.height);
  const s = base * (overlay ? 1 : 1.6) * view.zoom; // window: upper body; overlay: whole body, feet at the bottom edge
  model.scale.set(s);
  model.x = w / 2 - model.width / 2 + view.dx;
  model.y = h * (overlay ? 0.04 : 0.06) + view.dy;
}
window.addEventListener("resize", layoutModel);
canvas.addEventListener("wheel", (e) => {
  e.preventDefault();
  view.zoom = Math.min(5, Math.max(0.3, view.zoom * (e.deltaY < 0 ? 1.08 : 1 / 1.08)));
  layoutModel(); saveView();
}, { passive: false });
let drag = null;
canvas.addEventListener("pointerdown", (e) => {
  if (overlay && e.button === 0 && !e.shiftKey) {
    if (performance.now() - lastDown < 350) { lastDown = 0; autoFit(); return; } // double-click: refit
    lastDown = performance.now();
    // overlay: dragging her moves the whole window (Shift+drag still pans her inside it)
    overlayDragging = true;
    appWin.startDragging().catch(() => {}).finally(() => setTimeout(() => (overlayDragging = false), 300));
    return;
  }
  drag = { x: e.clientX, y: e.clientY, dx: view.dx, dy: view.dy };
});
window.addEventListener("pointerup", () => { if (drag) saveView(); drag = null; });
window.addEventListener("pointermove", (e) => {
  if (drag) { view.dx = drag.dx + e.clientX - drag.x; view.dy = drag.dy + e.clientY - drag.y; layoutModel(); }
  mouse.x = e.clientX; mouse.y = e.clientY; mouse.last = performance.now();
  patMove(e);
});
const mouse = { x: innerWidth / 2, y: innerHeight / 3, last: 0 };
// while they type in the chat box she watches the text cursor there (until 2.5 s after the last key)
const typingState = { at: -1e9 };
const caretCanvas = document.createElement("canvas").getContext("2d");
document.getElementById("msg").addEventListener("input", () => { typingState.at = performance.now(); });
document.getElementById("msg").addEventListener("keydown", () => { typingState.at = performance.now(); });
function typingGaze(now) {
  const el = document.getElementById("msg");
  if (document.activeElement !== el || now - typingState.at > 2500) return null;
  const r = el.getBoundingClientRect();
  if (!r.width) return null;
  const cs = getComputedStyle(el);
  caretCanvas.font = `${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
  const before = el.value.slice(0, el.selectionStart ?? el.value.length);
  const pad = parseFloat(cs.paddingLeft) || 0;
  const x = Math.min(r.right - 8, r.left + pad + caretCanvas.measureText(before).width - el.scrollLeft);
  return { x, y: r.top + r.height / 2 };
}

// ---------- headpats: rub the mouse back and forth over her head (no button held) ----------
const pat = { on: false, level: 0, start: 0, last: 0, turns: [], dir: 0, counted: 0, from: 0, side: 0, heart: 0, box: null, boxAt: 0, talkedAt: -1e9 };
/** Top of her head down to just above the eyes, in screen pixels. */
function patZone(now) {
  if (now - pat.boxAt < 250) return pat.box;
  pat.boxAt = now;
  pat.box = null;
  const a = headAnchor(), eyes = boxOf(headSets?.eyes);
  if (eyes) {
    const span = Math.max(16, eyes.right - eyes.left), cy = (eyes.top + eyes.bottom) / 2;
    pat.box = { x: a.x, half: span * 1.15, top: Math.min(a.top, cy - span) - span * 0.15, bottom: eyes.top - span * 0.04 };
  } else {
    const b = model.getBounds(), w = Math.min(b.width * 0.22, b.height * 0.12);
    pat.box = { x: a.x, half: w, top: a.top - w * 0.2, bottom: a.top + w };
  }
  return pat.box;
}
function patMove(e) {
  const now = performance.now();
  if (!model || drag || overlayDragging || e.buttons || e.target !== canvas) return;
  const z = patZone(now);
  if (!z || Math.abs(e.clientX - z.x) > z.half || e.clientY < z.top || e.clientY > z.bottom) { pat.turns = []; pat.dir = pat.counted = 0; return; }
  pat.side = clamp((e.clientX - z.x) / z.half, -1, 1);
  // a stroke is a move of a fair distance one way, then back: crossing her head on the way somewhere doesn't count
  const d = e.clientX - pat.from;
  if (!pat.dir) { pat.dir = Math.sign(e.movementX) || 1; pat.from = e.clientX; return; }
  // strokes must alternate, so a shaky move straight across is still only one
  if (Math.sign(d) === pat.dir && Math.abs(d) > z.half * 0.16 && pat.counted !== pat.dir) { pat.counted = pat.dir; pat.turns.push(now); }
  if (Math.sign(e.movementX) === -pat.dir) { pat.dir = -pat.dir; pat.from = e.clientX; }
  pat.turns = pat.turns.filter((t) => now - t < 1500);
  if (pat.turns.length >= 3) { // keeps going while the strokes do
    if (!pat.on) { pat.on = true; pat.start = now; }
    pat.last = now;
    if (now - pat.heart > 420) { pat.heart = now; patHeart(e.clientX, Math.max(24, z.top)); }
  }
}
function patHeart(x, y) {
  const h = document.createElement("div");
  h.className = "pat-heart";
  h.innerHTML = `<svg viewBox="0 0 24 24" width="26" height="26" aria-hidden="true"><path d="M12 20.5C5 15.5 2.5 12 2.5 8.2 2.5 5.3 4.7 3.5 7 3.5c2 0 3.8 1.1 5 3.2 1.2-2.1 3-3.2 5-3.2 2.3 0 4.5 1.8 4.5 4.7 0 3.8-2.5 7.3-9.5 12.3z"/></svg>`;
  h.style.left = `${x + (Math.random() - 0.5) * 50}px`;
  h.style.top = `${y}px`;
  h.onanimationend = () => h.remove();
  document.body.appendChild(h);
}
const PAT_LINES = ["Mm. You can keep going.", "Careful around the horns.", "That's nice, actually.", "Hey. My hair."];
/** Once the hand is gone: she says something, at most every 45 s. Short pats just get the look on her face. */
function patEnd(secs) {
  const now = performance.now();
  const today = new Date().toDateString();
  const c = store.get("pats", null);
  const n = c?.day === today ? c.n + 1 : 1;
  store.set("pats", { day: today, n });
  state.emotion = "shy"; state.emotionUntil = now + 3500;
  if (secs < 1.5 || now - pat.talkedAt < 45_000 || speaking > 0 || sendBtn.disabled || input.value.trim() || settings.mode === "research") return;
  pat.talkedAt = now;
  send(`(They just patted your head for ${Math.round(secs)} seconds. Headpat number ${n} today.)`, "pat");
}
setInterval(() => {
  if (!pat.on || performance.now() - pat.last < 900) return;
  pat.on = false; pat.turns = []; pat.dir = 0;
  patEnd((pat.last - pat.start) / 1000);
}, 150);

// ---------- animation ----------
// Each frame we compute VTube-Studio-style tracking inputs (as if a face tracker were running) and
// push them through the model's own vtube.json ParameterSettings, exactly like VTS does.
const lerp = (a, b, k) => a + (b - a) * k;
const clamp = (v, a, b) => Math.min(Math.max(v, Math.min(a, b)), Math.max(a, b));
const setP = (id, v) => { const i = P[id]; if (i !== undefined) core.getModel().parameters.values[i] = clamp(v, state.min[i], state.max[i]); };
const defP = (id) => { const i = P[id]; return i === undefined ? 0 : state.defaults[i]; };
let hooked = new WeakSet();

function hookAnimation() {
  const im = model.internalModel;
  if (hooked.has(im)) return;
  hooked.add(im);
  let lastT = performance.now();

  // Runs before physics, so hair & clothes react to the head movement.
  im.on("afterMotionUpdate", () => {
    if (model?.internalModel !== im) return;
    const now = performance.now();
    const dt = Math.min(0.1, (now - lastT) / 1000);
    lastT = now;
    state.t += dt;
    const t = state.t;

    if (state.emotion !== "neutral" && now > state.emotionUntil) state.emotion = "neutral";
    const emo = EMOTIONS[state.emotion];
    const k = 1 - Math.exp(-dt * 6);
    state.cur.smile = lerp(state.cur.smile, emo.smile, k);
    state.cur.brows = lerp(state.cur.brows, emo.brows, k);
    state.cur.eye = lerp(state.cur.eye, emo.eye, k);
    state.cur.tilt = lerp(state.cur.tilt, emo.tilt || 0, k);
    state.mouthOpen = lerp(state.mouthOpen, state.talk, 0.35);

    // gaze: the chat box while they type, else mouse (or idle drift); emotion overrides below
    const typing = typingGaze(now);
    const idleGaze = !typing && now - mouse.last > 4000;
    const look = typing || mouse;
    let gx = idleGaze ? Math.sin(t * 0.3) * 0.2 : clamp((look.x / innerWidth) * 2 - 1, -1, 1);
    let gy = idleGaze ? 0.1 : clamp(-((look.y / innerHeight) * 2 - 1) + 0.4, -1, 1);
    if (emo.lookAway) gx = -0.7;
    if (emo.lookUp) gy = 0.8;

    // head: idle sway + gaze + gestures (degrees, like a face tracker)
    let ax = Math.sin(t * 0.6) * 3 + gx * 10, ay = Math.sin(t * 0.83) * 2 + gy * 8, az = Math.sin(t * 0.47) * 2.5 + state.cur.tilt;
    // being patted: leans into the hand, head a little down, eyes happily shut
    pat.level = lerp(pat.level, pat.on ? 1 : 0, 1 - Math.exp(-dt * (pat.on ? 7 : 3)));
    const pl = pat.level;
    if (pl > 0.01) {
      ax = lerp(ax, pat.side * 7, pl);
      ay = lerp(ay, -7 + Math.sin(t * 7) * 1.5, pl);
      az = lerp(az, pat.side * 9, pl);
    }
    const g = pat.on ? null : state.gesture;
    if (g) {
      const gt = (now - g.start) / 1000;
      if (g.type === "nod" && gt < 1.0) ay += Math.sin(gt * Math.PI * 3) * 9 * (1 - gt);
      else if (g.type === "shake" && gt < 1.0) ax += Math.sin(gt * Math.PI * 5) * 11 * (1 - gt);
      else if (g.type === "bounce" && gt < 1.2) ay += Math.sin(gt * Math.PI * 4) * 6 * (1.2 - gt);
      else if (g.type === "jolt" && gt < 0.8) ay += 9 * Math.exp(-gt * 5);
      else if (g.type === "tilt" && gt < 1.8) az += 13 * Math.sin(Math.min(1, gt / 0.25) * Math.PI / 2) * Math.min(1, (1.8 - gt) / 0.4);
      else if (g.type === "wink" && gt < 0.6) { /* eye handled below */ }
      else if (g.type === "talk") { ay += Math.sin(gt * 7) * 1.5 * state.mouthOpen; ax += Math.sin(gt * 3.1) * 1.5; }
      else if (gt > 1.2) state.gesture = speaking > 0 ? { type: "talk", start: now } : null;
    }

    // blink
    const b = state.blink;
    let lid = 1;
    if (b.t >= 0) { b.t += dt; lid = Math.abs(Math.cos(Math.min(1, b.t / 0.16) * Math.PI)); if (b.t > 0.16) { b.t = -1; b.next = t + 2 + Math.random() * 4; } }
    else if (t > b.next) b.t = 0;
    const eyeOpen = clamp(0.78 * state.cur.eye * lid, 0, 1) * (1 - pl);
    const smile = lerp(state.cur.smile, 1, pl);

    const talk = Math.min(1, state.mouthOpen);
    const inputs = {
      FaceAngleX: ax, FaceAngleY: ay, FaceAngleZ: az,
      FacePositionX: gx * 2, FacePositionY: 0, FacePositionZ: 0,
      MousePositionX: gx, MousePositionY: gy,
      EyeOpenLeft: eyeOpen,
      EyeOpenRight: g && g.type === "wink" && (now - g.start) < 600 ? eyeOpen * (1 - Math.sin(Math.min(1, (now - g.start) / 600) * Math.PI)) : eyeOpen,
      EyeLeftX: gx * 0.6, EyeLeftY: gy * 0.6, EyeRightX: gx * 0.6, EyeRightY: gy * 0.6,
      MouthOpen: talk, MouthSmile: smile, MouthX: 0,
      Brows: state.cur.brows, BrowLeftY: state.cur.brows, BrowRightY: state.cur.brows,
      CheekPuff: 0, JawOpen: talk * 0.5, MouthFunnel: 0, MouthPucker: 0, MouthShrug: 0, MouthPressLipOpen: 0,
      VoiceVolume: talk, VoiceFrequency: talk * 0.5,
      VoiceVolumePlusMouthOpen: talk, VoiceFrequencyPlusMouthSmile: smile,
      TongueOut: 0,
    };
    for (const m of mapping) {
      let v;
      if (!m.Input) { if (/breath/i.test(m.OutputLive2D)) v = (Math.sin(t * 2.2) + 1) / 2; else continue; }
      else {
        if (!(m.Input in inputs)) continue;
        const lo = m.InputRangeLower, hi = m.InputRangeUpper;
        const x = hi === lo ? 0 : (clamp(inputs[m.Input], lo, hi) - lo) / (hi - lo);
        v = m.OutputRangeLower + x * (m.OutputRangeUpper - m.OutputRangeLower);
      }
      setP(m.OutputLive2D, v);
    }
    if ("ParamBreath" in P && !mapping.some((m) => m.OutputLive2D === "ParamBreath")) setP("ParamBreath", (Math.sin(t * 2.2) + 1) / 2);

    if (pl > 0.01) { // ^^ eyes and blush, on models that have them
      for (const id of ["ParamEyeLSmile", "ParamEyeRSmile", "ParamCheek"]) if (id in P) setP(id, Math.max(core.getModel().parameters.values[P[id]], pl));
    }

    // expressions: fade weights toward target, then write relative to each parameter's default
    const want = new Set(state.manual);
    for (const [name, until] of tokenExp) if (until > now) want.add(name); else tokenExp.delete(name);
    if (emo.exp) for (const name in expressions) if (emo.exp.test(name)) want.add(name);
    if (pat.on) { const blush = Object.keys(expressions).find((n) => /^blush/i.test(n)); if (blush) want.add(blush); }
    const vals = {};
    for (const name in expressions) {
      const w = (state.expWeights[name] = lerp(state.expWeights[name], want.has(name) ? 1 : 0, 1 - Math.exp(-dt * 5)));
      if (w < 0.002) continue;
      for (const p of expressions[name]) {
        const base = vals[p.id] ?? defP(p.id);
        vals[p.id] = p.blend === "Multiply" ? base * lerp(1, p.value, w) : p.blend === "Overwrite" ? lerp(base, p.value, w) : base + p.value * w;
      }
    }
    for (const id of state.touched) if (!(id in vals)) setP(id, defP(id));
    for (const id in vals) setP(id, vals[id]);
    state.touched = Object.keys(vals);
  });
}

function setEmotion(name, holdMs = 9000) {
  if (!EMOTIONS[name]) name = "neutral";
  state.emotion = name;
  state.emotionUntil = performance.now() + holdMs;
  const g = EMOTIONS[name].gesture;
  if (g) state.gesture = { type: g, start: performance.now() };
}

// ---------- speaking / lip sync ----------
// Voice engines: "windows" (built-in speechSynthesis), "kokoro" (Kokoro-82M from Hugging Face, runs
// in-app via WASM, English), "voicevox" (local VOICEVOX app/engine, Japanese), or "off".
let speakToken = 0;
// Overlay: the bubble stays up for a time that scales with the text, then hides itself.
let bubbleTimer = null;
function autoHideBubble(ms) {
  clearTimeout(bubbleTimer);
  if (!overlay) return;
  bubbleTimer = setTimeout(function hide() {
    const b = document.getElementById("bubble");
    if (lastHit && b.contains(lastHit)) { bubbleTimer = setTimeout(hide, 1500); return; } // reading it: wait
    b.classList.add("hidden");
    document.body.classList.remove("bubble-on");
  }, ms);
}
let audioCtx, analyser, analyserBuf, voiceGain;
function audio() {
  if (!audioCtx) {
    audioCtx = new AudioContext();
    analyser = audioCtx.createAnalyser();
    analyser.fftSize = 1024;
    analyserBuf = new Float32Array(analyser.fftSize);
    // analyser -> volume -> speakers: lip sync reads the voice before the volume, so her mouth moves the same at any volume
    voiceGain = audioCtx.createGain();
    voiceGain.gain.value = settings.volume;
    analyser.connect(voiceGain);
    voiceGain.connect(audioCtx.destination);
  }
  if (audioCtx.state === "suspended") audioCtx.resume();
  return audioCtx;
}

// Play an AudioBuffer and drive the mouth from its loudness.
function playWithLipSync(buf, id, rate = 1) {
  return new Promise((resolve) => {
    const ctx = audio();
    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.playbackRate.value = rate;
    src.connect(analyser);
    let raf;
    const tick = () => {
      analyser.getFloatTimeDomainData(analyserBuf);
      let sum = 0;
      for (const v of analyserBuf) sum += v * v;
      const rms = Math.sqrt(sum / analyserBuf.length);
      state.talk = id === speakToken ? Math.min(1, Math.max(0, (rms - 0.01) * 9)) : 0;
      raf = requestAnimationFrame(tick);
    };
    src.onended = () => { cancelAnimationFrame(raf); state.talk = 0; resolve(); };
    src.start();
    tick();
    const stopIfStale = setInterval(() => { if (id !== speakToken) { try { src.stop(); } catch {} clearInterval(stopIfStale); } }, 100);
    src.addEventListener("ended", () => clearInterval(stopIfStale));
  });
}

// --- Kokoro (the Yu Perennia bot's own Kokoro model, served by tts/kokoro_server.py) ---
let kokoroVoiceList = null;
async function synthKokoro(text) {
  const bytes = await invoke("kokoro_tts", { text, voice: settings.kokoroVoice || null });
  return audio().decodeAudioData(bytes instanceof ArrayBuffer ? bytes : new Uint8Array(bytes).buffer);
}

// Start (hidden) and wait for the selected voice engine.
const voiceReady = {};
async function ensureVoice(engine) {
  if (engine !== "kokoro" && engine !== "voicevox") return true;
  if (voiceReady[engine]) return true;
  const label = engine === "kokoro" ? "Kokoro (Yu Perennia model)" : "VOICEVOX engine";
  for (let i = 0; i < 180; i++) {
    let st;
    try { st = await invoke("ensure_voice", { engine }); }
    catch (e) { setVoiceStatus(String(e)); setTimeout(() => setVoiceStatus(""), 10000); return false; }
    if (st === "ready") { voiceReady[engine] = true; setVoiceStatus(""); return true; }
    setVoiceStatus(`Starting ${label} in the background…`);
    await new Promise((r) => setTimeout(r, 1000));
  }
  setVoiceStatus(`${label} didn't start.`);
  return false;
}

// --- VOICEVOX ---
async function synthVoicevox(text) {
  const bytes = await invoke("voicevox_tts", {
    base: settings.vvUrl, text, speaker: Number(settings.vvSpeaker),
    pitch: settings.pitch * 0.12, speed: 1.05,
  });
  return audio().decodeAudioData(bytes instanceof ArrayBuffer ? bytes : new Uint8Array(bytes).buffer);
}

// Speech chunks: a short first chunk so the voice starts sooner, then sentences (long ones split at commas).
function speechChunks(text) {
  const cjk = (t) => /[\u3040-\u30ff\u3400-\u9fff]/.test(t);
  const cut = (s, max, min) => {
    const head = s.slice(0, max);
    const m = [...head.matchAll(/[,、;:—–]\s*/g)].filter((x) => x.index >= min).pop();
    if (m) return m.index + m[0].length;
    const sp = head.lastIndexOf(" ");
    return sp >= min ? sp + 1 : max;
  };
  const out = [];
  for (let s of (text.match(/[^.!?。！？…\n]+[.!?。！？…]*\s*/g) || [text]).map((x) => x.trim()).filter(Boolean)) {
    while (s.length > 160) { const c = cut(s, 160, 40); out.push(s.slice(0, c).trim()); s = s.slice(c).trim(); }
    if (out.length > 1 && out[out.length - 1].length < 20) out[out.length - 1] += (cjk(s) ? "" : " ") + s;
    else out.push(s);
  }
  if (out.length && out[0].length > 48) {
    const c = cut(out[0], 48, 12);
    if (c < out[0].length) out.splice(0, 1, out[0].slice(0, c).trim(), out[0].slice(c).trim());
  }
  return out.filter(Boolean);
}
// ---------- bubble language -> voice language (DeepL) ----------
const hasJa = (t) => /[\u3040-\u30ff\u3400-\u9fff]/.test(t);
function needsTranslation(line, target) {
  if (target === "ja") return !hasJa(line) && /[a-z]{2}/i.test(line);
  if (target === "en") return hasJa(line);
  return false;
}
/** One promise per line: the text the voice should say. The first line is translated on its own so the
 *  voice can start sooner; the rest go in one batch. Falls back to the bubble text if DeepL fails. */
function voiceLines(lines, context) {
  const target = settings.voiceLang;
  if (!target || target === "same" || deeplInfo?.available === false) return lines.map((l) => Promise.resolve(l));
  const idx = lines.map((l, i) => (needsTranslation(l, target) ? i : -1)).filter((i) => i >= 0);
  const out = lines.map((l) => Promise.resolve(l));
  if (!idx.length) return out;
  const groups = [idx.slice(0, 1), idx.slice(1)].filter((g) => g.length);
  for (const g of groups) {
    const p = invoke("translate", { texts: g.map((i) => lines[i]), target, context }).catch((e) => {
      setVoiceStatus(String(e)); setTimeout(() => setVoiceStatus(""), 6000);
      return g.map((i) => lines[i]);
    });
    g.forEach((i, k) => (out[i] = p.then((t) => t[k] || lines[i])));
  }
  return out;
}

// Type one chunk into the bubble over about the length of its audio.
async function typeAlong(chunk, seconds, id) {
  const bubble = document.getElementById("bubble");
  const sep = bubble.textContent && !/[\u3040-\u30ff\u3400-\u9fff]/.test(chunk[0]) ? " " : "";
  const step = Math.max(10, Math.min(45, (seconds * 1000 * 0.85) / Math.max(1, chunk.length)));
  bubble.textContent += sep;
  for (const ch of chunk) {
    if (id !== speakToken) return;
    bubble.textContent += ch;
    bubble.scrollTop = bubble.scrollHeight;
    await new Promise((r) => setTimeout(r, step));
  }
}

function splitSentences(text) {
  const parts = text.match(/[^.!?。！？…\n]+[.!?。！？…]*\s*/g) || [text];
  // merge tiny fragments so each request has some substance
  const out = [];
  for (const p of parts) (out.length && out[out.length - 1].length < 25 ? (out[out.length - 1] += p) : out.push(p));
  return out.map((s) => s.trim()).filter(Boolean);
}

function setVoiceStatus(msg) {
  const el = document.getElementById("voice-status");
  el.textContent = msg;
  el.classList.toggle("hidden", !msg);
}

async function typewriter(text, id, flapMouth) {
  const bubble = document.getElementById("bubble");
  for (let i = 0; i < text.length; i++) {
    if (id !== speakToken) return;
    bubble.textContent += text[i];
    bubble.scrollTop = bubble.scrollHeight;
    if (flapMouth) state.talk = /[aeiouyあいうえおAEIOU]/.test(text[i]) ? 0.6 + Math.random() * 0.4 : /\s|[.,!?]/.test(text[i]) ? 0 : 0.3;
    await new Promise((r) => setTimeout(r, /[.!?。！？]/.test(text[i]) ? 140 : 32));
  }
  if (flapMouth) state.talk = 0;
}

// ---------- action tokens: {nod} {blush} ... (Yu writes them inline; you can type them too) ----------
const GESTURES = ["nod", "shake", "bounce", "jolt", "tilt", "wink"];
const tokenExp = new Map(); // expression name -> until (performance.now ms)
const norm = (s) => s.toLowerCase().replace(/[^a-z0-9\u3040-\u30ff\u3400-\u9fff]+/g, "");
const hiddenExpr = /watermark|logo|credit|signature/i;
function actionNames() {
  return [...GESTURES,
    ...Object.keys(expressions).filter((n) => !hiddenExpr.test(n)),
    ...animations.map((a) => a.name).filter((n) => !hiddenExpr.test(n))];
}
const TOKEN_RE = /\{\s*([^{}\n]{1,40}?)\s*\}/g;
function tokensIn(text) { return [...text.matchAll(TOKEN_RE)].map((m) => m[1]); }
function stripTokens(text) { return text.replace(TOKEN_RE, " ").replace(/[ \t]{2,}/g, " ").replace(/\s+([,.!?。、！？])/g, "$1").trim(); }
/** Run one action by name. Returns true if it matched something. */
function fireAction(raw, holdMs = 7000) {
  const k = norm(raw);
  if (!k) return false;
  const now = performance.now();
  const g = GESTURES.find((n) => n === k);
  if (g) { state.gesture = { type: g, start: now }; return true; }
  if (EMOTIONS[k]) { setEmotion(k, holdMs); return true; }
  const e = Object.keys(expressions).find((n) => norm(n) === k) || Object.keys(expressions).find((n) => norm(n).includes(k) && k.length >= 3);
  if (e && !hiddenExpr.test(e)) { tokenExp.set(e, now + holdMs); return true; }
  const a = animations.find((x) => norm(x.name) === k) || animations.find((x) => norm(x.name).includes(k) && k.length >= 3);
  if (a && model) { model.motion("Hotkey", a.index, 3); return true; }
  return false;
}
let speaking = 0; // >0 while Yu is thinking or talking (live chat doesn't listen then)
let lastSpokeAt = 0;

async function speak(text) {
  speaking++;
  try { return await speakInner(text); } finally { speaking--; lastSpokeAt = performance.now(); }
}
async function speakInner(text) {
  const id = ++speakToken;
  const bubble = document.getElementById("bubble");
  bubble.className = "";
  clearTimeout(bubbleTimer);
  document.body.classList.add("bubble-on");
  bubble.textContent = "";
  state.gesture = { type: "talk", start: performance.now() };
  if ("speechSynthesis" in window) speechSynthesis.cancel();

  const engine = settings.engine;
  try {
    if (engine === "kokoro" || engine === "voicevox") {
      const synth = engine === "kokoro" ? synthKokoro : synthVoicevox;
      if (!(await ensureVoice(engine))) throw `${engine} isn't available`;
      const rate = 1; // Kokoro pitch comes from the bot's voice spec (^1.1); VOICEVOX uses pitchScale
      // tokens stay attached to the chunk they were written in and fire when that chunk starts playing
      const raw = speechChunks(text);
      const acts = raw.map(tokensIn);
      const chunks = raw.map(stripTokens);
      for (let i = chunks.length - 1; i >= 0; i--) if (!chunks[i]) { if (i + 1 < chunks.length) acts[i + 1].unshift(...acts[i]); else if (i > 0) acts[i - 1].push(...acts[i]); chunks.splice(i, 1); acts.splice(i, 1); }
      if (!chunks.length) { tokensIn(text).forEach((t) => fireAction(t)); return; }
      // bubble shows `chunks`; the voice says `spoken` (translated to the voice language where needed)
      const spoken = voiceLines(chunks, stripTokens(text));
      // Synthesis runs ahead of playback continuously (it never waits for a line to finish playing),
      // `voicePar` lines at a time; lines still play in order. The bubble text follows the voice.
      const conc = Math.max(1, Math.min(5, Number(settings.voicePar) || 1));
      const jobs = chunks.map(() => { const j = {}; j.p = new Promise((a, b) => { j.res = a; j.rej = b; }); j.p.catch(() => {}); return j; });
      let next = 0, busy = 0;
      const pump = () => {
        while (busy < conc && next < chunks.length && id === speakToken) {
          const i = next++; busy++;
          spoken[i].then((line) => synth(line)).then(jobs[i].res, jobs[i].rej).finally(() => { busy--; pump(); });
        }
      };
      pump();
      bubble.className = "thinking"; bubble.textContent = "…"; // until the first line is ready (about a second)
      let typing = Promise.resolve();
      for (let i = 0; i < chunks.length && id === speakToken; i++) {
        const buf = await jobs[i].p;
        if (id !== speakToken) break;
        if (i === 0) { bubble.className = ""; bubble.textContent = ""; }
        await typing;
        acts[i].forEach((t) => fireAction(t));
        typing = typeAlong(chunks[i], buf.duration / rate, id);
        await playWithLipSync(buf, id, rate);
      }
      await typing;
    } else if (engine === "windows" && "speechSynthesis" in window) {
      tokensIn(text).forEach((t) => fireAction(t));
      const shown = stripTokens(text);
      const said = (await Promise.all(voiceLines([shown], shown)))[0];
      await speakWindows(said, id, shown);
    } else {
      tokensIn(text).forEach((t) => fireAction(t));
      await typewriter(stripTokens(text), id, true);
    }
  } catch (e) {
    console.warn("voice failed", e);
    if (id === speakToken) {
      bubble.className = "";
      bubble.textContent = stripTokens(text);
      setVoiceStatus(`${engine} voice failed: ${e}`);
      setTimeout(() => setVoiceStatus(""), 8000);
    }
  }
  if (id === speakToken) {
    state.talk = 0; state.gesture = null;
    autoHideBubble(Math.min(25000, Math.max(4000, 2500 + text.length * 55)));
  }
}

async function speakWindows(text, id, shown = text) {
  const voice = pickVoice();
  let done = false;
  const u = new SpeechSynthesisUtterance(text);
  if (voice) u.voice = voice;
  u.rate = 1.05; u.pitch = 1.3 + settings.pitch * 0.4; u.volume = Math.min(1, settings.volume);
  u.onend = u.onerror = () => { done = true; };
  u.onboundary = () => { if (id === speakToken) { state.talk = 0.9; setTimeout(() => (state.talk = 0.25), 110); } };
  speechSynthesis.speak(u);
  await typewriter(shown, id, false);
  while (!done && id === speakToken) {
    state.talk = Math.max(state.talk, 0.15 + Math.random() * 0.35);
    await new Promise((r) => setTimeout(r, 90));
  }
}

function pickVoice() {
  const voices = speechSynthesis.getVoices();
  return voices.find((v) => v.name === settings.voice) || voices.find((v) => /female|zira|aria|jenny|nanami|haruka/i.test(v.name)) || voices[0] || null;
}

// ---------- LLM ----------
function parseReply(raw, mode = settings.mode) {
  let text = raw.replace(/<think>[\s\S]*?<\/think>/gi, "").trim();
  let details = "";
  const split = text.split(/\n?\s*={3,}\s*\n?/).map((x) => x.trim()).filter(Boolean);
  if (mode === "research") {
    // research replies: spoken summary === written details
    if (split.length > 1) { text = split[0]; details = split.slice(1).join("\n"); }
  } else if (split.length > 1) {
    // conversation mode has no details part: a === here means the model leaked notes/reasoning first
    // ("[thinking] The user is talking about…"), so the reply is the last part
    text = split[split.length - 1];
  }
  let emotion = "neutral";
  const m = text.match(/^\s*[\[(*]\s*([a-zA-Z]+)\s*[\])*]\s*:?\s*/);
  if (m && EMOTIONS[m[1].toLowerCase()]) { emotion = m[1].toLowerCase(); text = text.slice(m[0].length); }
  else {
    // tolerate the tag appearing elsewhere
    const any = text.match(/\[([a-zA-Z]+)\]/);
    if (any && EMOTIONS[any[1].toLowerCase()]) emotion = any[1].toLowerCase();
  }
  // a [tag] that isn't an emotion is treated as an action token (small models mix the two up)
  text = text.replace(/\[([^\]\n]{1,40})\]/g, (m, n) => (EMOTIONS[n.trim().toLowerCase()] ? m : `{${n}}`));
  text = text.replace(/\[([a-zA-Z]+)\]\s*/g, "").trim();
  text = text.replace(/[\p{Extended_Pictographic}\u200d\ufe0f]/gu, "").replace(/[ \t]{2,}/g, " ").trim(); // no emoji in a spoken reply
  return { emotion, text: text || "…", details };
}

// source: "typed" (chat box), "mic" (mic button) or "live" (always-on live chat)
async function send(userText, source = "typed") {
  speaking++;
  try { return await sendInner(userText, source); } finally { speaking--; lastSpokeAt = performance.now(); }
}
async function sendInner(userText, source) {
  const looking = source.startsWith("look_");
  const automatic = source === "look_idle" || source === "look_interval";
  const heard = source === "mic" || source === "live";
  const bubble = document.getElementById("bubble");
  if (!automatic) vision.lastChatAt = Date.now(), vision.idleDelay = VISION_IDLE_START;
  history.push({ role: "user", content: userText });
  history = history.slice(-400); // the whole chat is kept; Rust sends each backend as much as it can use
  if (!automatic) {
    bubble.className = "thinking";
    clearTimeout(bubbleTimer);
    document.body.classList.add("bubble-on");
    bubble.textContent = looking ? "(looking at your screen…)" : heard ? `“${userText}”` : "…";
    setEmotion("thinking", 60000);
  }
  if (looking) lookBtn.classList.add("busy");

  try {
    // Yu's system prompt is built on the Rust side (full for Gemini, compact for Qwen).
    const res = await invoke("chat", {
      provider: settings.provider,
      model: settings.model,
      token: settings.token || null,
      geminiApiKey: settings.geminiKey || null,
      geminiModelName: settings.geminiModel || null,
      temperature: 0.8,
      japanese: settings.bubbleLang === "ja",
      replyLang: settings.bubbleLang,
      extra: [settings.extraPrompt, doingPrompt(source)].filter(Boolean).join("\n\n"),
      mode: settings.mode,
      actions: actionNames(),
      input: source,
      pc: settings.pcActions,
      name: settings.herName || null,
      // in conversation mode, older research replies are sent as just their spoken summary so the model
      // doesn't copy the "summary === details" shape into a chat reply
      messages: settings.mode === "research" ? history : history.map((m) =>
        m.role === "assistant" && /\n\s*={3,}\s*\n/.test(m.content) ? { role: m.role, content: parseReply(m.content, "research").text } : m),
    });
    const patLine = source === "pat" && res.via === "qwen"; // the small offline model doesn't get headpats: use a written line
    const raw = patLine ? `[shy] ${PAT_LINES[Math.floor(Math.random() * PAT_LINES.length)]}` : typeof res === "string" ? res : res.text;
    if (automatic && res.skipped) { history.pop(); return; } // screen unchanged: nothing was sent
    if (automatic && res.vision === "seen") { countGlance(); vision.backoff = 0; renderVision(); }
    if (automatic && /rate/i.test(res.note || "")) {
      vision.backoff = Math.min(60, (vision.backoff || 5) * 2); // 10, 20, 40, 60 minutes
      vision.pauseUntil = Date.now() + vision.backoff * 60_000;
    }
    if (looking) visionResult(res);
    if (!(automatic && res.vision === "unavailable")) showVia(res);
    let { emotion, text, details } = parseReply(raw);
    const said = text; // kept in history with its tokens, so she keeps seeing herself use them
    // PC command tokens: always removed from what she says; run only for things they asked themselves
    const cmds = [];
    text = text.replace(PC_RE, (_, kind, arg) => { cmds.push([kind.toLowerCase(), (arg || "").trim()]); return " "; }).replace(/[ \t]{2,}/g, " ").trim() || "…";
    // {doing:Studying} -> Discord status (only from things they said themselves)
    let doingSeen = null;
    text = text.replace(DOING_RE, (_, label) => { doingSeen = label.trim(); return " "; }).replace(/[ \t]{2,}/g, " ").trim() || "…";
    if (doingSeen && DOING_SOURCES.includes(source)) setDoing(doingSeen);
    const allowed = settings.pcActions !== false && PC_SOURCES.includes(source);
    if (!automatic) invoke("yu_log", { line: `reply source=${source} via=${res.via || "?"} pc=${settings.pcActions} cmds=${JSON.stringify(cmds)} raw=${String(raw).slice(0, 300)}` }).catch(() => {});
    // the small offline model sometimes "opens" things nobody asked for: from it, only open an app the message named
    const offline = /qwen|local/i.test(res.via || "");
    const named = (a) => a && String(userText).toLowerCase().includes(a.toLowerCase().replace(/^(the|my)\s+/, "").split(/\s+/)[0]);
    const entry = { t: Date.now(), source, you: (looking && automatic) || source === "pat" ? "" : userText, her: "", details: "", did: [] };
    if (allowed) (async () => { for (let [k, a] of cmds) { // one after another: "play my playlist" before "repeat all"
      // she tends to add |shuffle to playlists unasked
      if (k === "play" && !/shuffl|random|mix|シャッフル|ランダム/i.test(String(userText))) a = a.replace(/\|\s*shuffled?\s*$/i, "");
      if (offline && k === "open" && !named(a)) { invoke("yu_log", { line: `skipped offline open:${a} (not in "${String(userText).slice(0, 80)}")` }).catch(() => {}); continue; }
      if (offline && k === "spotify" && /^\s*(like|unlike|add|remove|create)/i.test(a) && !/\b(like|unlike|love|save|add|put|remove|take|delete|create|make|new)\b/i.test(String(userText))) continue;
      await runPc(k, a, entry);
    } })();
    // keep history clean: in conversation mode store just the reply (no leaked notes)
    history.push({ role: "assistant", content: settings.mode === "research" ? raw : `[${emotion}] ${said}` });
    store.set("history", history);
    if (/^\s*\{\s*ignore\s*\}\s*$/i.test(text) || (/\{\s*ignore\s*\}/i.test(text) && !stripTokens(text))) {
      // live chat picked up something not meant for her, or a glance found nothing worth saying: stay quiet
      if (automatic) { history.splice(-2, 2); store.set("history", history); return; }
      setEmotion("neutral", 1000);
      bubble.className = ""; bubble.textContent = "";
      document.body.classList.remove("bubble-on");
      bubble.classList.add("hidden");
      return;
    }
    addLog(Object.assign(entry, { her: stripTokens(text), details: stripTokens(details || "").slice(0, 6000) }));
    if (settings.mode === "research" || details) showResearch(userText, stripTokens(details || text), res.sources || []);
    setEmotion(emotion, Math.max(6000, text.length * 90));
    await speak(text);
  } catch (e) {
    history.pop();
    if (automatic) { if (looking) visionResult({ vision: "unavailable", note: String(e) }); return; }
    if (source === "pat") { setEmotion("shy", 5000); await speak(PAT_LINES[Math.floor(Math.random() * PAT_LINES.length)]); return; }
    if (source === "notify" || source === "timer") { // no brain available: still tell them, plainly
      setEmotion("neutral", 6000);
      await speak(userText.replace(/^\((Notification from|Timer)\s*/i, "").replace(/\)\s*/, ": "));
      return;
    }
    addLog({ t: Date.now(), source, you: userText, her: "", details: "", did: [`No reply: ${String(e).slice(0, 300)}`] });
    setEmotion("nervous", 5000);
    bubble.className = "error";
    document.body.classList.add("bubble-on");
    autoHideBubble(12000);
    bubble.textContent = String(e);
  }
}

// ---------- log (☰ → Log): what was said, when, and what she did ----------
const LOG_MAX = 600;
let log = store.get("log", null);
if (!log) { // first run: carry over the chat so far (it has no times)
  log = [];
  for (const m of history) {
    const text = String(m.content || "");
    if (m.role === "user") log.push({ t: 0, source: "", you: text, her: "", details: "", did: [] });
    else if (log.length) log[log.length - 1].her = stripTokens(text.replace(/^\s*\[[a-z]+\]\s*/i, "").replace(/\{[^{}\n]*\}/g, " "));
  }
  log = log.filter((e) => e.her && !/^\{?\s*ignore/i.test(e.her));
  saveLog();
}
function saveLog() {
  try { store.set("log", log); } catch { log = log.slice(-200); try { store.set("log", log); } catch {} } // storage full
  if (!document.getElementById("log-panel").classList.contains("hidden")) renderLog();
}
function addLog(entry) {
  log.push(entry);
  log = log.slice(-LOG_MAX);
  saveLog();
}
const LOG_TAGS = { mic: "voice", live: "live chat", look_manual: "look", look_idle: "screen glance", look_interval: "screen glance", notify: "notification", timer: "timer", pat: "headpat" };
function renderLog(toEnd = false) {
  const list = document.getElementById("log-list");
  const q = document.getElementById("log-search").value.trim().toLowerCase();
  const atEnd = toEnd || list.scrollHeight - list.scrollTop - list.clientHeight < 40;
  const el = (tag, cls, text) => { const n = document.createElement(tag); n.className = cls; if (text) n.textContent = text; return n; };
  const shown = q ? log.filter((e) => [e.you, e.her, e.details, ...e.did].join("\n").toLowerCase().includes(q)) : log;
  const out = [];
  let day = null;
  for (const e of shown) {
    const d = e.t ? new Date(e.t).toLocaleDateString([], { weekday: "short", month: "short", day: "numeric", year: "numeric" }) : "Earlier";
    if (d !== day) { out.push(el("div", "log-day", d)); day = d; }
    const row = el("article", "log-row");
    const meta = [e.t && new Date(e.t).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }), LOG_TAGS[e.source]].filter(Boolean).join(" · ");
    if (meta) row.append(el("div", "log-meta", meta));
    if (e.you) row.append(el("p", "log-you", e.you));
    if (e.her) {
      const her = el("p", "log-her", e.her);
      const copy = el("button", "log-copy", "Copy");
      copy.onclick = async () => {
        try { await navigator.clipboard.writeText([e.her, e.details].filter(Boolean).join("\n\n")); copy.textContent = "Copied"; } catch { copy.textContent = "Couldn't copy"; }
        setTimeout(() => { copy.textContent = "Copy"; }, 1500);
      };
      row.append(her, copy);
    }
    if (e.details) {
      const more = el("details", "log-details");
      more.append(el("summary", "", "Full answer"), el("p", "", e.details));
      row.append(more);
    }
    for (const d of e.did) row.append(el("div", "log-did", d));
    out.push(row);
  }
  if (!out.length) out.push(el("p", "hint", q ? "Nothing in the log matches that." : "Nothing here yet. Say something to her and it shows up here."));
  list.replaceChildren(...out);
  if (atEnd) list.scrollTop = list.scrollHeight;
}
document.getElementById("log-search").oninput = () => renderLog(true);
document.getElementById("log-clear").onclick = async () => {
  if (!log.length || !(await confirmCard("Clear the whole log? This can't be undone.", "Clear"))) return;
  log = []; saveLog();
};

// ---------- PC actions (allowlisted in Rust: src-tauri/src/actions.rs) ----------
const PC_RE = /\{\s*(open|web|search|volume|musicvolume|music|media|play|spotify|timer|lock)\s*(?::\s*([^{}\n]{0,300}?))?\s*\}/gi;
const PC_SOURCES = ["typed", "mic", "live", "look_manual"];

// ---------- Discord status (src-tauri/src/discord.rs) ----------
const DOING_RE = /\{\s*doing\s*:\s*([^{}\n]{1,60}?)\s*\}/gi;
const DOING_SOURCES = ["typed", "mic", "live"];
const sessionStart = Date.now();
let doing = store.get("doing", null); // { label, since }
if (doing && Date.now() - doing.since > 4 * 3600_000) doing = null; // stale from an old session
function doingPrompt(source) {
  if (!settings.discordOn || !settings.discordDoing || !DOING_SOURCES.includes(source)) return "";
  return "Their Discord status shows what they're up to" + (doing ? ` (now: ${doing.label})` : "") + ". When they say what they're doing right now or are about to do " +
    "(studying, playing a game, coding or working on a project, cooking, working out, watching something), add {doing:Label} once: a short label in title case, at most 4 words, " +
    "no names, places or other personal details, e.g. {doing:Studying}, {doing:Playing Elden Ring}, {doing:Coding}. When they say they stopped or are done, add {doing:clear}. " +
    "Don't add it otherwise, and never mention the status.";
}
function setDoing(label) {
  const clear = /^(clear|none|nothing|done|stop)$/i.test(label);
  doing = clear ? null : { label: label.replace(/[^\p{L}\p{N} '&:+.!-]/gu, "").slice(0, 40).trim() || null, since: Date.now() };
  if (doing && !doing.label) doing = null;
  store.set("doing", doing);
  pushPresence();
}
let presenceShown = false, presenceTimer = 0;
function pushPresence(now = false) {
  clearTimeout(presenceTimer);
  presenceTimer = setTimeout(async () => {
    const hint = document.getElementById("discord-hint");
    const on = settings.discordOn && /^\d{17,20}$/.test(settings.discordId.trim());
    if (!on && !presenceShown) return;
    const activity = on ? {
      details: (settings.discordDoing && doing?.label) || "Hanging out",
      state: `with ${persona.name}`,
      timestamps: { start: Math.floor((settings.discordDoing && doing?.since || sessionStart) / 1000) },
      assets: { large_image: "logo", large_text: "YuPe Company" },
    } : null;
    try {
      const r = await invoke("discord_presence", { clientId: settings.discordId || "0".repeat(18), activity });
      presenceShown = !!activity;
      if (hint && activity) hint.dataset.status = `Showing on Discord: “${activity.details} · ${activity.state}”.`;
      invoke("yu_log", { line: `discord ${r}: ${activity ? activity.details : "-"}` }).catch(() => {});
    } catch (e) {
      if (hint) hint.dataset.status = `Discord: ${e}`;
      invoke("yu_log", { line: `discord failed: ${e}` }).catch(() => {});
    }
    renderDiscordHint();
  }, now ? 0 : 1200);
}
function renderDiscordHint() {
  const s = document.getElementById("discord-hint")?.dataset.status;
  const el = document.getElementById("discord-status");
  if (el) { el.textContent = settings.discordOn ? (s || "") : ""; el.classList.toggle("hidden", !settings.discordOn || !s); }
}
// Discord restarts or opens later: try again now and then while it's on
setInterval(() => { if (settings.discordOn) pushPresence(true); }, 5 * 60_000);
function pcStatus(msg, ms = 4000) { setVoiceStatus(msg); setTimeout(() => setVoiceStatus(""), ms); }
const showPcStatus = pcStatus;
async function runPc(kind, arg, entry) {
  const pcStatus = (text, ms) => { showPcStatus(text, ms); if (entry) { entry.did.push(text); saveLog(); } }; // also in the log
  if (kind === "timer") return setTimer(arg, pcStatus);
  if (kind === "lock") {
    if (!(await confirmCard("Lock the screen now?", "Lock"))) return pcStatus("Didn't lock.");
    try { await invoke("run_action", { kind, arg, confirmed: true }); } catch (e) { pcStatus(`Couldn't lock: ${e}`); }
    return;
  }
  try {
    let r = await invoke("run_action", { kind, arg });
    if (kind === "spotify" && r.startsWith("?")) { // needs a yes first (removing from a playlist)
      if (!(await confirmCard(r.slice(1), "Remove"))) return pcStatus("Didn't remove it.");
      r = await invoke("run_action", { kind, arg, confirmed: true });
    }
    if (kind === "spotify" && r.startsWith("=")) { // something they asked about: she tells them
      pcStatus(r.slice(1), 8000);
      notes.push({ text: `(Notification from Spotify, status: the answer to what they just asked) ${r.slice(1)}`, source: "notify" });
      return;
    }
    pcStatus(`Done: ${r}`);
  }
  catch (e) {
    pcStatus(`Couldn't: ${e}`, 8000);
    invoke("yu_log", { line: `runPc ${kind}:${arg} failed: ${e}` }).catch(() => {});
    notes.push({ text: `(Notification from the app, status: failed) Your {${kind}:${arg}} didn't work: ${e}`, source: "notify" });
  }
}
/** Small yes/no card; resolves true only on the confirm button. Times out as "no" after 30 s. */
function confirmCard(text, yes) {
  document.getElementById("confirm-card")?.remove();
  return new Promise((resolve) => {
    const card = document.createElement("div");
    card.id = "confirm-card";
    card.innerHTML = `<p></p><div><button class="yes"></button><button class="no">Cancel</button></div>`;
    card.querySelector("p").textContent = text;
    card.querySelector(".yes").textContent = yes;
    const done = (v) => { clearTimeout(t); card.remove(); resolve(v); };
    const t = setTimeout(() => done(false), 30_000);
    card.querySelector(".yes").onclick = () => done(true);
    card.querySelector(".no").onclick = () => done(false);
    document.body.appendChild(card);
    showUi?.(30_000);
  });
}
// timers: {timer:5m|tea}. Kept in memory only (they end if the app closes).
function setTimer(arg, pcStatus = showPcStatus) {
  const [dur, ...rest] = arg.split("|");
  const m = dur.trim().match(/^(\d+(?:\.\d+)?)\s*(s|sec|secs|seconds?|m|min|mins|minutes?|h|hr|hrs|hours?)?$/i);
  if (!m) return pcStatus(`Couldn't read the timer "${arg}"`);
  const unit = (m[2] || "m")[0].toLowerCase();
  const ms = Number(m[1]) * (unit === "s" ? 1000 : unit === "h" ? 3_600_000 : 60_000);
  if (ms < 1000 || ms > 24 * 3_600_000) return pcStatus("Timers go from 1 second to 24 hours.");
  const label = rest.join("|").trim();
  const nice = `${m[1]}${unit}`;
  setTimeout(() => notes.push({ text: `(Timer ${nice}${label ? `: ${label}` : ""}) Your timer just went off.`, source: "timer" }), ms);
  pcStatus(`Timer set: ${nice}${label ? ` (${label})` : ""}`);
}

// ---------- Spotify (see src-tauri/src/spotify.rs) ----------
async function renderSpotify() {
  const hint = document.getElementById("spotify-hint");
  try {
    const st = await invoke("spotify_status");
    if (st.client_id && !document.getElementById("set-spotify-id").value) document.getElementById("set-spotify-id").value = st.client_id;
    hint.textContent = st.connected
      ? "Connected: “play X” starts it on Spotify (Premium needed)." + (st.all_permissions ? " Likes and playlists: allowed." : " Likes and playlists: not allowed yet. Press Connect Spotify once more and click Agree.")
      : `Not connected: “play X” only opens Spotify's search. To connect: create an app at developer.spotify.com (Redirect URI ${st.redirect_uri}, Web API), paste its Client ID here, press Connect.`;
  } catch (e) { hint.textContent = String(e); }
}
document.getElementById("spotify-connect").onclick = async () => {
  try {
    await invoke("spotify_login", { clientId: document.getElementById("set-spotify-id").value });
    document.getElementById("spotify-hint").textContent = "Finish in the browser tab that just opened…";
  } catch (e) { document.getElementById("spotify-hint").textContent = `Couldn't start: ${e}`; }
};
document.getElementById("spotify-logout").onclick = async () => { await invoke("spotify_logout"); renderSpotify(); };
listen("spotify-connected", () => { renderSpotify(); pcStatus("Spotify connected."); }).catch(() => {});

// ---------- notifications from scripts and agents (the `yu notify` command; see notify.rs) ----------
const notes = [];
listen("agent-notify", (e) => {
  const { from, status, message } = e.payload || {};
  if (!message || notes.length >= 20) return;
  notes.push({ text: `(Notification from ${from}, status: ${status}) ${message}`, source: "notify" });
}).catch((e) => console.warn("notifications unavailable", e));
setInterval(() => {
  if (!notes.length || speaking > 0 || sendBtn.disabled) return;
  const n = notes.shift();
  send(n.text, n.source);
}, 1000);

// ---------- research mode ----------
function setMode(mode) {
  settings.mode = mode; store.set("mode", mode);
  const r = mode === "research";
  const b = document.getElementById("btn-mode");
  b.textContent = r ? "⌕" : "❝";
  b.title = r ? "Research mode (click for conversation mode)" : "Conversation mode (click for research mode)";
  b.classList.toggle("active", r);
  document.getElementById("mode-tag").classList.toggle("hidden", !r);
  document.getElementById("msg").placeholder = r ? `Ask ${persona.name} to look something up…` : `Say something to ${persona.name}…`;
  if (!r) document.getElementById("research").classList.add("hidden");
}
document.getElementById("btn-mode").onclick = () => setMode(settings.mode === "research" ? "chat" : "research");
document.getElementById("research-close").onclick = () => document.getElementById("research").classList.add("hidden");

function esc(t) { return t.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]); }
// tiny, safe formatting: paragraphs, **bold**, list lines
function renderDetails(t) {
  return t.split(/\n{2,}/).map((para) => {
    const lines = para.split("\n");
    if (lines.every((l) => /^\s*([-*•]|\d+[.)])\s+/.test(l)))
      return "<ul>" + lines.map((l) => "<li>" + fmt(l.replace(/^\s*([-*•]|\d+[.)])\s+/, "")) + "</li>").join("") + "</ul>";
    return "<p>" + lines.map(fmt).join("<br>") + "</p>";
  }).join("");
  function fmt(l) { return esc(l).replace(/\*\*(.+?)\*\*/g, "<b>$1</b>").replace(/^#+\s*/, ""); }
}
function showResearch(question, details, sources) {
  document.getElementById("research-q").textContent = question.length > 80 ? question.slice(0, 80) + "…" : question;
  document.getElementById("research-body").innerHTML = renderDetails(details);
  const src = document.getElementById("research-sources");
  src.innerHTML = sources.length ? "<h4>Sources</h4>" : "";
  sources.forEach((s, i) => {
    const a = document.createElement("a");
    a.href = "#"; a.textContent = `[${i + 1}] ${s.title || s.uri}`; a.title = s.uri;
    a.onclick = (e) => { e.preventDefault(); invoke("open_url", { url: s.uri }).catch((err) => console.warn(err)); };
    src.appendChild(a);
  });
  document.getElementById("research").classList.remove("hidden");
}

function showVia(res) {
  const el = document.getElementById("via");
  if (!res || typeof res === "string") { el.textContent = ""; return; }
  const label = { gemini: "Gemini", qwen: "local Qwen", hf: "Hugging Face" }[res.via] || res.via;
  el.textContent = `via ${label}` + (res.note ? ` (Gemini: ${res.note})` : "");
  el.className = res.via === "qwen" && res.note ? "fallback" : "";
}

// ---------- vision: Yu looks at your screen (Gemini only) ----------
const lookBtn = document.getElementById("look");
const visionBtn = document.getElementById("btn-vision");
const intervalBtn = document.getElementById("btn-interval");
const VISION_IDLE_START = 3 * 60_000; // first idle glance after 3 quiet minutes, then 6, 12, up to 30
const VISION_INTERVALS = [30, 60, 120, 180, 300, 600]; // seconds
const vision = { lastChatAt: Date.now(), lastLookAt: Date.now(), idleDelay: VISION_IDLE_START, busy: false, pauseUntil: 0, backoff: 0 };
const fmtSec = (s) => (s < 60 ? `${s}s` : `${s / 60}m`);
const today = () => new Date().toLocaleDateString("en-CA");
function glancesToday() { const c = store.get("visionCount", {}); return c.date === today() ? c.n : 0; }
function countGlance() { store.set("visionCount", { date: today(), n: glancesToday() + 1 }); }

function visionResult(res) {
  lookBtn.classList.remove("busy");
  const blind = res.vision === "unavailable";
  lookBtn.classList.toggle("blind", blind);
  visionBtn.classList.toggle("blind", blind);
  if (blind) {
    setVoiceStatus(`Yu can't see your screen: ${res.note || "Gemini isn't available"}`);
    setTimeout(() => setVoiceStatus(""), 7000);
  }
}
function renderVision() {
  const v = settings.vision;
  visionBtn.dataset.badge = v === "off" ? "OFF" : v === "idle" ? "IDLE" : "EVERY";
  visionBtn.classList.toggle("on", v !== "off");
  visionBtn.title = v === "off" ? "Vision: off. She only looks when you press Look or Ctrl+Alt+Y. Click to change."
    : v === "idle" ? "Vision: looks at your screen when you've been quiet for a while (3, 6, 12… min). Click to change."
    : `Vision: glances at your screen every ${fmtSec(settings.visionEverySec)}, only sending it when something changed (${glancesToday()}/${settings.visionMax} today). Click to change.`;
  intervalBtn.textContent = fmtSec(settings.visionEverySec);
  intervalBtn.classList.toggle("hidden", v !== "interval");
}
visionBtn.onclick = () => {
  settings.vision = { off: "idle", idle: "interval", interval: "off" }[settings.vision] || "off";
  store.set("vision", settings.vision);
  vision.lastLookAt = Date.now(); vision.idleDelay = VISION_IDLE_START;
  renderVision();
  setVoiceStatus(settings.vision === "off" ? "Vision off: she won't look on her own." : settings.vision === "idle"
    ? "She'll glance at your screen when you've been quiet for a while." : `She'll glance at your screen every ${fmtSec(settings.visionEverySec)} (only when it changed).`);
  setTimeout(() => setVoiceStatus(""), 3500);
};
intervalBtn.onclick = () => {
  const i = VISION_INTERVALS.indexOf(settings.visionEverySec);
  settings.visionEverySec = VISION_INTERVALS[(i + 1) % VISION_INTERVALS.length];
  store.set("visionEverySec", settings.visionEverySec);
  vision.lastLookAt = Date.now();
  renderVision();
};
renderVision();
document.body.classList.toggle("no-thinking", !settings.showThinking);

// Look now: sends what's in the chat box (if anything) together with a screenshot
async function lookNow() {
  audio();
  if (sendBtn.disabled || speaking > 0) return;
  const typed = input.value.trim();
  input.value = "";
  vision.lastLookAt = Date.now();
  sendBtn.disabled = true;
  await send(typed ? `(Showed you their screen.) ${typed}` : "(Look at my screen.)", "look_manual");
  sendBtn.disabled = false;
}
lookBtn.onclick = lookNow;
registerShortcut("CommandOrControl+Alt+Y", (e) => { if (!e || e.state === "Pressed") lookNow(); })
  .catch((e) => console.warn("Ctrl+Alt+Y not registered", e));

// automatic glances: never while she's busy, you're typing, or the mic is hearing you
setInterval(async () => {
  if (settings.vision === "off" || vision.busy || speaking > 0 || sendBtn.disabled) return;
  if (Date.now() < vision.pauseUntil) return;
  if (glancesToday() >= settings.visionMax) {
    if (!vision.capNoted) { vision.capNoted = true; setVoiceStatus(`Daily glance budget used (${settings.visionMax}). She'll glance again tomorrow; Look still works.`); setTimeout(() => setVoiceStatus(""), 6000); }
    return;
  }
  vision.capNoted = false;
  if (input.value.trim() || document.activeElement === input) return;
  if (mic.mode === "live" && liveTag.classList.contains("hearing")) return;
  const now = Date.now();
  let source = null;
  if (settings.vision === "idle") {
    if (now - vision.lastChatAt >= vision.idleDelay && now - vision.lastLookAt >= vision.idleDelay) {
      source = "look_idle";
      vision.idleDelay = Math.min(vision.idleDelay * 2, 30 * 60_000);
    }
  } else if (now - vision.lastLookAt >= settings.visionEverySec * 1000 && now - vision.lastChatAt >= 30_000) {
    source = "look_interval";
  }
  if (!source) return;
  vision.busy = true; vision.lastLookAt = now;
  try {
    await send(source === "look_idle" ? "(You glanced at their screen on your own; they haven't said anything for a while.)"
      : "(Routine glance at their screen; they didn't say anything.)", source);
  } finally { vision.busy = false; lookBtn.classList.remove("busy"); }
}, 5_000);

// ---------- mic input + live chat (whisper.cpp, local) ----------
const micBtn = document.getElementById("mic");
const liveBtn = document.getElementById("btn-live");
const liveTag = document.getElementById("live-tag");
const mic = { stream: null, ctx: null, proc: null, mode: null, onUtterance: null };
let sttReady = false;

async function ensureStt() {
  if (settings.sttEngine !== "whisper") {
    // Gemini does the work; start local Whisper quietly as the offline fallback and pre-open the connection
    invoke("ensure_stt").catch(() => {});
    invoke("stt_warm").catch(() => {});
    return true;
  }
  if (sttReady) return true;
  for (let i = 0; i < 60; i++) {
    let st;
    try { st = await invoke("ensure_stt"); }
    catch (e) { setVoiceStatus(String(e)); setTimeout(() => setVoiceStatus(""), 10000); return false; }
    if (st === "ready") { sttReady = true; setVoiceStatus(""); return true; }
    setVoiceStatus("Starting speech-to-text…");
    await new Promise((r) => setTimeout(r, 500));
  }
  setVoiceStatus("Speech-to-text didn't start."); return false;
}

function wav16k(chunks, rate) {
  const len = chunks.reduce((n, c) => n + c.length, 0);
  const all = new Float32Array(len); let o = 0;
  for (const c of chunks) { all.set(c, o); o += c.length; }
  // level: bring quiet mics up (no browser auto-gain any more), never more than 8x
  let peak = 0; for (let i = 0; i < len; i++) peak = Math.max(peak, Math.abs(all[i]));
  const gain = peak > 0 ? Math.min(8, 0.9 / peak) : 1;
  if (gain > 1.05) for (let i = 0; i < len; i++) all[i] *= gain;
  const ratio = rate / 16000, n = Math.floor(len / ratio);
  const buf = new ArrayBuffer(44 + n * 2), v = new DataView(buf);
  const str = (p, s) => [...s].forEach((ch, i) => v.setUint8(p + i, ch.charCodeAt(0)));
  str(0, "RIFF"); v.setUint32(4, 36 + n * 2, true); str(8, "WAVEfmt "); v.setUint32(16, 16, true);
  v.setUint16(20, 1, true); v.setUint16(22, 1, true); v.setUint32(24, 16000, true); v.setUint32(28, 32000, true);
  v.setUint16(32, 2, true); v.setUint16(34, 16, true); str(36, "data"); v.setUint32(40, n * 2, true);
  for (let i = 0; i < n; i++) {
    // average over the source span (cheap low-pass) then convert
    const a = Math.floor(i * ratio), b = Math.max(a + 1, Math.floor((i + 1) * ratio));
    let s = 0; for (let j = a; j < b; j++) s += all[j];
    v.setInt16(44 + i * 2, Math.max(-1, Math.min(1, s / (b - a))) * 32767, true);
  }
  return new Uint8Array(buf);
}

// Whisper makes things up on silence/noise; drop those.
const JUNK = /^(thank you\.?|thanks for watching!?|you\.?|bye\.?|\.+|ご視聴ありがとうございました。?)$/i;
function cleanTranscript(t, seconds) {
  t = t.replace(/\[[^\]]*\]|\([^)]*\)|♪+/g, " ").replace(/\s+/g, " ").trim();
  if (!t || /^[\s.,!?…-]*$/.test(t)) return "";
  if (seconds < 1.6 && JUNK.test(t)) return "";
  return t;
}

/** Open the mic and run a simple energy VAD. cb(Float32Array[], rate, seconds) per utterance. */
async function micOpen(onUtterance, { endSilenceMs = 800, onState = () => {} } = {}) {
  if (mic.stream) { mic.onUtterance = onUtterance; mic.onState = onState; mic.endSilenceMs = endSilenceMs; return; }
  // raw audio: the browser's noise suppression / auto gain smear consonants and hurt recognition, and echo
  // cancellation isn't needed because live chat doesn't listen while Yu talks
  mic.stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 1 } });
  try { mic.ctx = new AudioContext({ sampleRate: 16000 }); } catch { mic.ctx = new AudioContext(); } // the browser resamples properly
  const src = mic.ctx.createMediaStreamSource(mic.stream);
  mic.proc = mic.ctx.createScriptProcessor(2048, 1, 1);
  const mute = mic.ctx.createGain(); mute.gain.value = 0;
  src.connect(mic.proc); mic.proc.connect(mute); mute.connect(mic.ctx.destination);
  Object.assign(mic, { onUtterance, onState, endSilenceMs });
  const rate = mic.ctx.sampleRate, frameMs = (2048 / rate) * 1000;
  let noise = 0.004, inSpeech = false, loud = 0, quietMs = 0, buf = [], pre = [], speechMs = 0;
  mic.proc.onaudioprocess = (ev) => {
    const d = new Float32Array(ev.inputBuffer.getChannelData(0));
    if (mic.paused && mic.paused()) { if (inSpeech) { inSpeech = false; buf = []; mic.onState("idle"); } pre = []; return; }
    let sum = 0; for (const x of d) sum += x * x;
    const rms = Math.sqrt(sum / d.length);
    const thr = Math.max(0.006, noise * 3.2);
    if (!inSpeech) {
      noise = noise * 0.97 + Math.min(rms, 0.05) * 0.03;
      pre.push(d); if (pre.length > Math.ceil(350 / frameMs)) pre.shift();
      loud = rms > thr ? loud + 1 : 0;
      if (loud >= 2) { inSpeech = true; buf = [...pre]; pre = []; quietMs = 0; speechMs = 0; mic.onState("hearing"); }
    } else {
      buf.push(d); speechMs += frameMs;
      quietMs = rms > thr * 0.7 ? 0 : quietMs + frameMs;
      if (quietMs >= mic.endSilenceMs || speechMs > 25000) {
        inSpeech = false; mic.onState("idle");
        const seconds = (buf.length * 2048) / rate;
        if (speechMs - quietMs >= 300) mic.onUtterance(buf, rate, seconds);
        buf = [];
      }
    }
  };
}
function micClose() {
  if (!mic.stream) return;
  mic.proc.onaudioprocess = null;
  mic.stream.getTracks().forEach((t) => t.stop());
  mic.ctx.close().catch(() => {});
  Object.assign(mic, { stream: null, ctx: null, proc: null, mode: null, paused: null });
}

async function transcribe(chunks, rate, seconds) {
  const wav = wav16k(chunks, rate);
  const headers = { "x-lang": settings.micLang || "en", "x-engine": settings.sttEngine || "gemini" };
  if (settings.geminiKey) headers["x-gemini-key"] = settings.geminiKey;
  if (settings.geminiModel) headers["x-gemini-model"] = settings.geminiModel;
  if (settings.herName) headers["x-name"] = encodeURIComponent(settings.herName);
  const r = await invoke("transcribe", wav, { headers });
  if (r.note && r.via === "whisper") { setVoiceStatus(`Heard with local Whisper (${r.note})`); setTimeout(() => setVoiceStatus(""), 4000); }
  return cleanTranscript(r.text || "", seconds);
}

async function sayHeard(text, source = "mic") {
  // sent like a typed message; the thinking bubble shows what she heard
  sendBtn.disabled = true;
  tokensIn(text).forEach((t) => fireAction(t, 6000));
  await send(text, source);
  sendBtn.disabled = false;
}

// one-shot: click, talk, it sends when you stop (click again to cancel)
let onceTimer;
async function micOnce() {
  audio();
  if (mic.mode === "live") return;
  if (mic.mode === "once") { micClose(); micBtn.classList.remove("rec"); clearTimeout(onceTimer); return; }
  if (sendBtn.disabled) return;
  if (!(await ensureStt())) return;
  try {
    mic.mode = "once";
    micBtn.classList.add("rec");
    await micOpen(async (chunks, rate, seconds) => {
      clearTimeout(onceTimer);
      micClose(); micBtn.classList.remove("rec"); micBtn.classList.add("busy");
      try {
        const text = await transcribe(chunks, rate, seconds);
        micBtn.classList.remove("busy");
        if (text) await sayHeard(text);
        else { setVoiceStatus("Didn't catch that."); setTimeout(() => setVoiceStatus(""), 2500); }
      } catch (e) { micBtn.classList.remove("busy"); setVoiceStatus(String(e)); setTimeout(() => setVoiceStatus(""), 6000); }
    }, { endSilenceMs: 900 });
    mic.mode = "once";
    onceTimer = setTimeout(() => { if (mic.mode === "once") { micClose(); micBtn.classList.remove("rec"); setVoiceStatus("Didn't hear anything."); setTimeout(() => setVoiceStatus(""), 2500); } }, 10000);
  } catch (e) {
    micClose(); micBtn.classList.remove("rec");
    setVoiceStatus(`Mic unavailable: ${e.message || e}`); setTimeout(() => setVoiceStatus(""), 8000);
  }
}
micBtn.onclick = micOnce;

// live chat: always listening; pauses while Yu thinks/talks so she doesn't hear herself
function liveState(s) {
  liveTag.classList.toggle("hearing", s === "hearing");
  liveTag.classList.toggle("paused", s === "paused");
  liveTag.querySelector("span").textContent =
    s === "hearing" ? "LIVE · HEARING YOU" : s === "transcribing" ? "LIVE · GOT IT…" : s === "paused" ? "LIVE · YU'S TURN" : "LIVE · LISTENING";
}
let liveQueue = Promise.resolve(), livePaused = false;
async function setLive(on) {
  audio();
  if (!on) {
    micClose(); liveBtn.classList.remove("active"); liveTag.classList.add("hidden"); micBtn.disabled = false;
    return;
  }
  if (mic.mode === "once") { micClose(); micBtn.classList.remove("rec"); }
  liveBtn.classList.add("active");
  if (!(await ensureStt())) { liveBtn.classList.remove("active"); return; }
  try {
    await micOpen((chunks, rate, seconds) => {
      liveState("transcribing");
      livePaused = true;
      liveQueue = liveQueue.then(async () => {
        try {
          const text = await transcribe(chunks, rate, seconds);
          if (text && mic.mode === "live") await sayHeard(text, "live");
        } catch (e) { setVoiceStatus(String(e)); setTimeout(() => setVoiceStatus(""), 6000); }
        livePaused = false;
        if (mic.mode === "live") liveState("idle");
      });
    }, { endSilenceMs: 750, onState: (s) => mic.mode === "live" && !livePaused && liveState(s === "hearing" ? "hearing" : "idle") });
    mic.mode = "live";
    mic.paused = () => livePaused || speaking > 0 || performance.now() - lastSpokeAt < 450;
    micBtn.disabled = true;
    liveTag.classList.remove("hidden"); liveState("idle");
    // reflect "Yu's turn" while she talks
    clearInterval(setLive.t);
    setLive.t = setInterval(() => {
      if (mic.mode !== "live") return clearInterval(setLive.t);
      const busy = speaking > 0 || performance.now() - lastSpokeAt < 450;
      if (busy && !livePaused) liveState("paused");
      else if (!busy && !livePaused && liveTag.classList.contains("paused")) liveState("idle");
    }, 150);
  } catch (e) {
    liveBtn.classList.remove("active");
    setVoiceStatus(`Mic unavailable: ${e.message || e}`); setTimeout(() => setVoiceStatus(""), 8000);
  }
}
liveBtn.onclick = () => setLive(mic.mode !== "live");
addEventListener("keydown", (e) => {
  if (e.ctrlKey && !e.shiftKey && e.key.toLowerCase() === "m") { e.preventDefault(); micOnce(); }
  if (e.ctrlKey && e.shiftKey && e.key.toLowerCase() === "l") { e.preventDefault(); setLive(mic.mode !== "live"); }
});

// ---------- UI ----------
const form = document.getElementById("chat");
const input = document.getElementById("msg");
const sendBtn = document.getElementById("send");
form.addEventListener("submit", async (e) => {
  e.preventDefault();
  audio();
  const v = input.value.trim();
  if (!v || sendBtn.disabled) return;
  input.value = "";
  sendBtn.disabled = true;
  tokensIn(v).forEach((t) => fireAction(t, 6000));
  await send(v);
  sendBtn.disabled = false;
  input.focus();
});

const toggle = (el) => el.classList.toggle("hidden");
// all the old top buttons live in a row that pops up above the chat bar
const toolbarEl = document.getElementById("toolbar");
function setMenu(open) {
  toolbarEl.classList.toggle("collapsed", !open);
  document.getElementById("btn-menu").classList.toggle("active", open);
  document.getElementById("btn-menu").setAttribute("aria-expanded", String(open));
}
document.getElementById("btn-menu").onclick = () => setMenu(toolbarEl.classList.contains("collapsed"));
addEventListener("pointerdown", (e) => {
  if (!toolbarEl.classList.contains("collapsed") && !e.target.closest("#toolbar, #btn-menu, .panel")) setMenu(false);
});
addEventListener("keydown", (e) => { if (e.key === "Escape") setMenu(false); });
const PANELS = ["settings", "expr-panel", "log-panel"];
function togglePanel(id) {
  for (const p of PANELS) if (p !== id) document.getElementById(p).classList.add("hidden");
  toggle(document.getElementById(id));
}
document.getElementById("btn-settings").onclick = () => togglePanel("settings");
document.getElementById("btn-expr").onclick = () => togglePanel("expr-panel");
document.getElementById("btn-log").onclick = () => { togglePanel("log-panel"); renderLog(true); };

function buildExpressionPanel() {
  const list = document.getElementById("expr-list");
  document.getElementById("token-list").textContent = actionNames().map((n) => `{${n}}`).join(" ");
  list.innerHTML = "";
  if (!Object.keys(expressions).length) list.insertAdjacentHTML("beforeend", `<div class="hint" style="width:100%">This model has no expressions.</div>`);
  for (const name of Object.keys(expressions)) {
    const b = document.createElement("button");
    b.textContent = name;
    b.classList.toggle("on", state.manual.has(name));
    b.onclick = () => {
      state.manual.has(name) ? state.manual.delete(name) : state.manual.add(name);
      b.classList.toggle("on", state.manual.has(name));
      store.set("manual_" + current.id, [...state.manual]);
    };
    list.appendChild(b);
  }
  if (animations.length) {
    const row = document.createElement("div");
    row.style.cssText = "width:100%;margin-top:8px;font-size:12px;opacity:.7";
    row.textContent = "Animations:";
    list.appendChild(row);
    for (const a of animations) {
      const b = document.createElement("button");
      b.textContent = "▶ " + a.name;
      b.onclick = () => model.motion("Hotkey", a.index, 3);
      list.appendChild(b);
    }
  }
  const emoRow = document.createElement("div");
  emoRow.style.cssText = "width:100%;margin-top:8px;font-size:12px;opacity:.7";
  emoRow.textContent = "Test emotions:";
  list.appendChild(emoRow);
  for (const e of EMOTION_NAMES) {
    const b = document.createElement("button");
    b.textContent = e;
    b.onclick = () => setEmotion(e);
    list.appendChild(b);
  }
  document.getElementById("expr-clear").onclick = () => {
    state.manual.clear();
    store.set("manual_" + current.id, []);
    list.querySelectorAll("button.on").forEach((b) => b.classList.remove("on"));
  };
}

function fillSettings() {
  document.getElementById("set-provider").value = settings.provider;
  document.getElementById("set-token").value = settings.token;
  document.getElementById("set-model").value = settings.model;
  document.getElementById("set-persona").value = settings.extraPrompt;
  document.getElementById("set-gkey").value = settings.geminiKey;
  document.getElementById("set-gmodel").value = settings.geminiModel;
  showProviderOptions();
  invoke("gemini_info").then((g) => {
    document.getElementById("gemini-hint").textContent = g.has_key
      ? `Using the Gemini key from your Discord bot's .env (model ${g.model}). The key stays there; it isn't copied.`
      : "No Gemini key found. Paste one above, or set GEMINI_API_KEY in the bot's .env.";
  }).catch(() => {});
  document.getElementById("set-engine").value = settings.engine;
  document.getElementById("set-pitch").value = settings.pitch;
  document.getElementById("set-volume").value = settings.volume;
  document.getElementById("vol-val").textContent = `${Math.round(settings.volume * 100)}%`;
  document.getElementById("set-vpar").value = settings.voicePar;
  document.getElementById("set-miclang").value = settings.micLang;
  document.getElementById("set-stt").value = settings.sttEngine;
  document.getElementById("vpar-val").textContent = settings.voicePar;
  document.getElementById("set-thinking").checked = settings.showThinking;
  document.getElementById("set-name").value = settings.herName;
  document.getElementById("set-idle").value = String(settings.overlayIdleSec);
  document.getElementById("set-discord").checked = settings.discordOn;
  document.getElementById("set-discord-doing").checked = settings.discordDoing;
  document.getElementById("set-discord-id").value = settings.discordId;
  renderDiscordHint();
  document.getElementById("set-pc").checked = settings.pcActions;
  renderSpotify();
  document.getElementById("set-visionmax").value = settings.visionMax;
  document.getElementById("vision-hint").textContent = `Today: ${glancesToday()} glances sent. Unchanged screens are skipped and don't count. Each glance is about 1,900 tokens of your Gemini free quota.`;
  document.getElementById("set-bubblelang").value = settings.bubbleLang;
  document.getElementById("set-voicelang").value = settings.voiceLang;
  updateLangHint();
  document.getElementById("set-vvurl").value = settings.vvUrl;
  showEngineOptions();
  const sel = document.getElementById("set-voice");
  const fillVoices = () => {
    sel.innerHTML = "";
    for (const v of speechSynthesis.getVoices()) {
      const o = document.createElement("option");
      o.value = o.textContent = v.name;
      if (v.name === (settings.voice || pickVoice()?.name)) o.selected = true;
      sel.appendChild(o);
    }
  };
  if ("speechSynthesis" in window) { fillVoices(); speechSynthesis.onvoiceschanged = fillVoices; }
  invoke("has_saved_token").then((has) => {
    document.getElementById("token-hint").textContent = has
      ? "A token was found on this PC (HF_TOKEN or huggingface-cli login), so this can stay blank."
      : "Get a free token at huggingface.co/settings/tokens with “Make calls to Inference Providers”.";
  }).catch(() => {});
}
document.getElementById("set-save").onclick = () => {
  settings.provider = document.getElementById("set-provider").value;
  settings.token = document.getElementById("set-token").value.trim();
  settings.model = document.getElementById("set-model").value.trim() || settings.model;
  settings.extraPrompt = document.getElementById("set-persona").value.trim();
  settings.geminiKey = document.getElementById("set-gkey").value.trim();
  settings.geminiModel = document.getElementById("set-gmodel").value.trim();
  settings.engine = document.getElementById("set-engine").value;
  settings.voice = document.getElementById("set-voice").value;
  settings.kokoroVoice = document.getElementById("set-kvoice").value;
  settings.vvUrl = document.getElementById("set-vvurl").value.trim();
  const vs = document.getElementById("set-vvspeaker");
  if (vs.value) { settings.vvSpeaker = Number(vs.value); settings.vvSpeakerName = vs.selectedOptions[0].dataset.name; }
  settings.pitch = Number(document.getElementById("set-pitch").value);
  settings.voicePar = Number(document.getElementById("set-vpar").value);
  settings.micLang = document.getElementById("set-miclang").value;
  settings.sttEngine = document.getElementById("set-stt").value;
  settings.bubbleLang = document.getElementById("set-bubblelang").value;
  settings.voiceLang = document.getElementById("set-voicelang").value;
  settings.japanese = settings.bubbleLang === "ja";
  settings.showThinking = document.getElementById("set-thinking").checked;
  settings.herName = document.getElementById("set-name").value.trim();
  settings.overlayIdleSec = Number(document.getElementById("set-idle").value);
  settings.discordOn = document.getElementById("set-discord").checked;
  settings.discordDoing = document.getElementById("set-discord-doing").checked;
  settings.discordId = document.getElementById("set-discord-id").value.trim();
  applyName();
  pushPresence(true);
  settings.pcActions = document.getElementById("set-pc").checked;
  settings.visionMax = Math.max(10, Number(document.getElementById("set-visionmax").value) || 300);
  renderVision();
  document.body.classList.toggle("no-thinking", !settings.showThinking);
  warmDeepl();
  updateCredit();
  ensureVoice(settings.engine);
  for (const k of Object.keys(settings)) store.set({ kokoroVoice: "kokoroVoice2", provider: "provider2" }[k] || k, settings[k]);
  document.getElementById("settings").classList.add("hidden");
};
function showProviderOptions() {
  const p = document.getElementById("set-provider").value;
  for (const el of document.querySelectorAll("[data-provider]")) el.classList.toggle("hidden", !el.dataset.provider.split(" ").includes(p));
}
document.getElementById("set-provider").onchange = showProviderOptions;

function showEngineOptions() {
  const eng = document.getElementById("set-engine").value;
  for (const el of document.querySelectorAll("[data-engine]")) el.classList.toggle("hidden", el.dataset.engine !== eng);
  if (eng === "voicevox") ensureVoice("voicevox").then(loadVoicevoxSpeakers);
  if (eng === "kokoro") ensureVoice("kokoro").then(loadKokoroVoices);
}
async function loadKokoroVoices() {
  const sel = document.getElementById("set-kvoice");
  try {
    kokoroVoiceList = kokoroVoiceList || (await invoke("kokoro_voices"));
    if (!settings.kokoroVoice) settings.kokoroVoice = kokoroVoiceList.default;
    sel.innerHTML = "";
    for (const v of kokoroVoiceList.voices) {
      const o = document.createElement("option");
      o.value = v.id;
      o.textContent = v.label + (v.key === kokoroVoiceList.default_key ? "  ★ bot default" : "");
      if (v.id === settings.kokoroVoice) o.selected = true;
      sel.appendChild(o);
    }
  } catch (e) {
    sel.innerHTML = `<option value="">(bot default)</option>`;
  }
}
document.getElementById("set-engine").onchange = (e) => {
  showEngineOptions();
  // VOICEVOX only speaks Japanese, and the bot's Kokoro engine only English: keep the voice language sensible
  const vl = document.getElementById("set-voicelang");
  const bubble = document.getElementById("set-bubblelang").value;
  if (e.target.value === "voicevox" && !(vl.value === "ja" || (vl.value === "same" && bubble === "ja"))) vl.value = "ja";
  if (e.target.value === "kokoro" && (vl.value === "ja" || (vl.value === "same" && bubble === "ja"))) vl.value = "en";
  updateLangHint();
};
document.getElementById("set-voicelang").onchange = (e) => {
  const eng = document.getElementById("set-engine");
  const v = e.target.value === "same" ? document.getElementById("set-bubblelang").value : e.target.value;
  if (v === "ja" && eng.value === "kokoro") { eng.value = "voicevox"; showEngineOptions(); }
  if (v === "en" && eng.value === "voicevox") { eng.value = "kokoro"; showEngineOptions(); }
  updateLangHint();
};
document.getElementById("set-bubblelang").onchange = updateLangHint;
let deeplInfo = null;
invoke("deepl_info").then((i) => { deeplInfo = i; updateLangHint(); warmDeepl(); }).catch(() => {});
function warmDeepl() {
  // open the HTTPS connection ahead of time so the first translated reply isn't slower
  if (deeplInfo?.available && settings.voiceLang !== "same") invoke("deepl_warm").catch(() => {});
}
function updateLangHint() {
  const el = document.getElementById("lang-hint");
  if (!el) return;
  const vl = document.getElementById("set-voicelang").value, bl = document.getElementById("set-bubblelang").value;
  const eng = document.getElementById("set-engine").value;
  const spoken = vl === "same" ? bl : vl;
  const parts = [];
  if (vl !== "same") parts.push(deeplInfo?.available
    ? `Lines whose language differs from the voice are translated with DeepL (${deeplInfo.plan} key from the bot's .env) before she says them.`
    : "No DeepL key found, so she'll say the bubble text as is.");
  if (spoken === "ja" && eng === "kokoro") parts.push("Kokoro here only speaks English: use VOICEVOX for a Japanese voice.");
  if (spoken === "en" && eng === "voicevox") parts.push("VOICEVOX only speaks Japanese: use Kokoro for an English voice.");
  el.textContent = parts.join(" ");
}
/** English labels for VOICEVOX names: built-in table first, then DeepL for anything new (cached). */
async function englishVoicevox(speakers) {
  const cache = store.get("vvEnglish", {});
  const known = (t, style) => (style ? VV_STYLES[t] : VV_NAMES[t]) ?? cache[t];
  const missing = [...new Set(speakers.flatMap((sp) => [[sp.name, false], ...sp.styles.map((st) => [st.name, true])])
    .filter(([t, style]) => !known(t, style) && /[\u3040-\u30ff\u3400-\u9fff]/.test(t)).map(([t]) => t))];
  if (missing.length && deeplInfo?.available !== false) {
    try {
      const out = await invoke("translate", { texts: missing, target: "en", context: "VOICEVOX voice character names and speaking styles" });
      missing.forEach((t, i) => (cache[t] = out[i]));
      store.set("vvEnglish", cache);
    } catch (e) { console.warn("VOICEVOX names not translated", e); }
  }
  return (t, style = false) => known(t, style) || t;
}

async function loadVoicevoxSpeakers() {
  const sel = document.getElementById("set-vvspeaker");
  const hint = document.getElementById("vv-hint");
  try {
    const speakers = await invoke("voicevox_speakers", { base: document.getElementById("set-vvurl").value.trim() });
    const en = await englishVoicevox(speakers);
    sel.innerHTML = "";
    for (const sp of speakers) for (const st of sp.styles) {
      const o = document.createElement("option");
      o.value = st.id; o.dataset.name = sp.name; // credit keeps the official Japanese name
      o.textContent = `${en(sp.name)} (${en(st.name, true)})`;
      o.title = `${sp.name}（${st.name}）`;
      if (st.id === Number(settings.vvSpeaker)) o.selected = true;
      sel.appendChild(o);
    }
    hint.textContent = "Connected to VOICEVOX. Credit shown in the app as “VOICEVOX:<character>”.";
  } catch (e) {
    sel.innerHTML = `<option value="${settings.vvSpeaker}" data-name="${settings.vvSpeakerName}">${settings.vvSpeakerName} (id ${settings.vvSpeaker})</option>`;
    hint.textContent = String(e) + " Download it free from voicevox.hiroshiba.jp.";
  }
}
document.getElementById("vv-refresh").onclick = loadVoicevoxSpeakers;
// volume applies while dragging and is saved right away
document.getElementById("set-volume").oninput = (e) => {
  settings.volume = Number(e.target.value);
  document.getElementById("vol-val").textContent = `${Math.round(settings.volume * 100)}%`;
  if (voiceGain) voiceGain.gain.setTargetAtTime(settings.volume, audioCtx.currentTime, 0.03);
  store.set("volume", settings.volume);
};
document.getElementById("set-vpar").oninput = (e) => { document.getElementById("vpar-val").textContent = e.target.value; };
document.getElementById("voice-test").onclick = () => {
  settings.engine = document.getElementById("set-engine").value;
  settings.kokoroVoice = document.getElementById("set-kvoice").value;
  settings.pitch = Number(document.getElementById("set-pitch").value);
  settings.vvUrl = document.getElementById("set-vvurl").value.trim();
  const vs = document.getElementById("set-vvspeaker");
  if (vs.value) settings.vvSpeaker = Number(vs.value);
  settings.voicePar = Number(document.getElementById("set-vpar").value);
  setEmotion("happy", 4000);
  settings.bubbleLang = document.getElementById("set-bubblelang").value;
  settings.voiceLang = document.getElementById("set-voicelang").value;
  const jaLine = "やっほー、ユウだよ！今日はどんな一日だった？何か面白いことがあったら、ぜひ聞かせてね。";
  const enLine = `Hey, it's ${persona.name}! How was your day? If anything fun happened, tell me everything, I want the details.`;
  const bl = settings.bubbleLang === "auto" ? (settings.voiceLang === "ja" || (settings.voiceLang === "same" && settings.engine === "voicevox") ? "ja" : "en") : settings.bubbleLang;
  speak(bl === "ja" ? jaLine : enLine);
};
function updateCredit() {
  const el = document.getElementById("voice-credit");
  el.textContent = settings.engine === "voicevox" ? `VOICEVOX:${settings.vvSpeakerName}` : settings.engine === "kokoro" ? "Voice: Kokoro-82M (Yu Perennia)" : "";
}
updateCredit();
ensureVoice(settings.engine);

document.getElementById("set-reset-chat").onclick = () => {
  history = []; store.set("history", history);
  document.getElementById("bubble").className = "hidden";
};

document.getElementById("set-rig").onchange = (e) => switchModel(e.target.value);
document.getElementById("rig-refresh").onclick = refreshModelList;
const stepModel = (d) => {
  const i = models.findIndex((m) => m.id === settings.rig);
  const next = models[(i + d + models.length) % models.length];
  document.getElementById("set-rig").value = next.id;
  switchModel(next.id);
};
document.getElementById("rig-prev").onclick = () => stepModel(-1);
document.getElementById("rig-next").onclick = () => stepModel(1);

// ---------- overlay mode ----------
// Yu floats on the desktop: no window frame or background, always on top, and clicks pass through
// everywhere except where she (or a visible control) actually is. Controls fade in while you hover her.
const appWin = window.__TAURI_INTERNALS__ ? getCurrentWindow() : null;
var overlay = false;
let lastDown = 0;
let overlayDragging = false, lastHit = null, ignoring = false, hitTimer = null, uiTimer = null;
let winPos = null, winScale = 1;

async function refreshWinPos() {
  try { winPos = await appWin.innerPosition(); winScale = await appWin.scaleFactor(); } catch {}
}
let boundsTimer = null, applyingBounds = false;
function saveOverlayBounds() {
  clearTimeout(boundsTimer);
  if (applyingBounds) return; // ignore the moves/resizes we cause while switching layouts
  boundsTimer = setTimeout(async () => {
    if (!overlay) return;
    const p = await appWin.outerPosition(), sz = await appWin.innerSize();
    store.set("overlayBounds2", { x: p.x, y: p.y, w: sz.width, h: sz.height });
  }, 400);
}
appWin?.onMoved(() => { refreshWinPos(); if (overlay) saveOverlayBounds(); });
appWin?.onResized(() => { refreshWinPos(); if (overlay) saveOverlayBounds(); });
appWin?.onFocusChanged(({ payload }) => { if (payload && overlay) showUi(3000); });

const px = new Uint8Array(4);
// Is (x, y) on something that should take the click: a visible control, or one of her opaque pixels?
function isSolid(x, y) {
  const el = document.elementFromPoint(x, y); // skips hidden and pointer-events:none elements
  lastHit = el;
  if (!el || el === document.body || el === document.documentElement) return false;
  if (el !== canvas) return true;
  const gl = app.renderer.gl, r = app.renderer.resolution;
  for (const [dx, dy] of [[0, 0], [-6, 0], [6, 0], [0, -6], [0, 6]]) {
    gl.readPixels(Math.round((x + dx) * r), Math.round(gl.drawingBufferHeight - (y + dy) * r), 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
    if (px[3] > 24) return true;
  }
  return false;
}

async function hitTick() {
  if (!overlay || !winPos) return;
  let c;
  try { c = await cursorPosition(); } catch { return; }
  const x = (c.x - winPos.x) / winScale, y = (c.y - winPos.y) / winScale;
  const inside = x >= 0 && y >= 0 && x < innerWidth && y < innerHeight;
  if (lastCursor && (c.x !== lastCursor.x || c.y !== lastCursor.y)) markActive();
  lastCursor = c;
  const solid = inside && isSolid(x, y);
  if (!inside) lastHit = null;
  if (solid) showUi(1800);
  if (inside) { mouse.x = x; mouse.y = y; mouse.last = performance.now(); } // she keeps watching the cursor
  const ignore = !solid && !overlayDragging;
  if (ignore !== ignoring) { ignoring = ignore; appWin.setIgnoreCursorEvents(ignore).catch(() => {}); }
}

const panelsOpen = () => PANELS.some((id) => !document.getElementById(id).classList.contains("hidden"));
// overlay: after a while with no mouse movement or keys, hide the controls even if the chat box has focus,
// a panel is open or the cursor rests on a button. Nothing is closed; it all comes back on the next move.
let lastActive = performance.now(), lastCursor = null, idleTimer = 0;
const idleMs = () => (settings.overlayIdleSec || 0) * 1000;
function markActive() {
  lastActive = performance.now();
  if (document.body.classList.contains("idle-hide")) { document.body.classList.remove("idle-hide"); showUi(3000); }
  clearTimeout(idleTimer);
  if (overlay && idleMs()) idleTimer = setTimeout(goIdle, idleMs());
}
function goIdle() {
  if (!overlay || !idleMs() || performance.now() - lastActive < idleMs() - 50) return;
  if (document.getElementById("confirm-card") && !document.getElementById("confirm-card").classList.contains("hidden")) return; // a Lock card waits for an answer
  clearTimeout(uiTimer);
  if (document.activeElement === input) input.blur();
  setMenu(false);
  document.body.classList.remove("show-ui");
  document.body.classList.add("idle-hide");
}
for (const ev of ["keydown", "pointerdown", "wheel"]) addEventListener(ev, markActive, { capture: true, passive: true });

function showUi(ms) {
  if (!overlay || document.body.classList.contains("idle-hide")) return;
  document.body.classList.add("show-ui");
  clearTimeout(uiTimer);
  uiTimer = setTimeout(function fade() {
    if (document.activeElement === input || panelsOpen() || (lastHit && lastHit !== canvas)) { uiTimer = setTimeout(fade, 1200); return; }
    document.body.classList.remove("show-ui");
  }, ms);
}

async function setOverlay(on, atStartup = false) {
  if (!appWin) return;
  try {
    if (on && !atStartup && !overlay) {
      const p = await appWin.outerPosition(), sz = await appWin.innerSize();
      store.set("normalBounds", { x: p.x, y: p.y, w: sz.width, h: sz.height });
    }
    overlay = on; settings.overlay = on; store.set("overlay", on);
    document.body.classList.toggle("overlay", on);
    document.documentElement.classList.toggle("overlay", on);
    document.getElementById("btn-overlay").classList.toggle("active", on);
    document.getElementById("btn-overlay").title = on ? "Back to the normal window" : "Overlay mode: float on the desktop";
    applyingBounds = true;
    clearTimeout(boundsTimer);
    if (on) {
      await appWin.setDecorations(false);
      await appWin.setShadow(false);
      const OVERLAY_MIN_W = 600; // logical px: room for a long chat bar
      await appWin.setMinSize(new LogicalSize(OVERLAY_MIN_W, 520));
      await appWin.setAlwaysOnTop(true);
      let b = store.get("overlayBounds2", null);
      const sf0 = await appWin.scaleFactor();
      if (b && b.w < OVERLAY_MIN_W * sf0) { // older, narrower overlay: widen it, keeping the right edge where it was
        const w = Math.round(OVERLAY_MIN_W * sf0);
        b = { ...b, x: b.x - (w - b.w), w };
      }
      if (b && (b.w < 150 || b.h < 200 || !(await monitorFromPoint(b.x + b.w / 2, b.y + b.h / 2).catch(() => null)))) b = null;
      if (b) {
        await appWin.setSize(new PhysicalSize(b.w, b.h));
        await appWin.setPosition(new PhysicalPosition(b.x, b.y));
      } else {
        // first time: bottom-right corner, standing on the taskbar
        const sf = await appWin.scaleFactor();
        const w = Math.round(OVERLAY_MIN_W * sf), h = Math.round(700 * sf);
        await appWin.setSize(new PhysicalSize(w, h));
        const m = await currentMonitor();
        const wa = m?.workArea || { position: m.position, size: m.size };
        await appWin.setPosition(new PhysicalPosition(wa.position.x + wa.size.width - w - Math.round(24 * sf), wa.position.y + wa.size.height - h));
      }
      await refreshWinPos();
      applyingBounds = false;
      saveOverlayBounds();
      clearInterval(hitTimer); hitTimer = setInterval(hitTick, 50);
      markActive();
      document.getElementById("bubble").classList.add("hidden");
    } else {
      clearInterval(hitTimer); ignoring = false; clearTimeout(idleTimer); document.body.classList.remove("idle-hide");
      await appWin.setIgnoreCursorEvents(false);
      await appWin.setAlwaysOnTop(false);
      await appWin.setDecorations(true);
      await appWin.setShadow(true);
      await appWin.setMinSize(new LogicalSize(360, 520));
      const b = store.get("normalBounds", null);
      if (b) {
        await appWin.setSize(new PhysicalSize(b.w, b.h));
        await appWin.setPosition(new PhysicalPosition(b.x, b.y));
      }
      document.body.classList.remove("show-ui");
    }
  } catch (e) { console.error("overlay", e); }
  applyingBounds = false;
  const saved = store.get(viewKey(), null);
  view = saved || { zoom: 1, dx: 0, dy: 0 };
  layoutModel();
  if (on && !saved) autoFit();
  showUi(3000);
}

// Fit her visible pixels (models often have empty space around them) into the overlay: feet near the bottom edge.
const nextFrame = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
function visibleBox() {
  const gl = app.renderer.gl, W = gl.drawingBufferWidth, H = gl.drawingBufferHeight, r = app.renderer.resolution;
  const buf = new Uint8Array(W * H * 4);
  gl.readPixels(0, 0, W, H, gl.RGBA, gl.UNSIGNED_BYTE, buf);
  let x0 = W, x1 = -1, y0 = H, y1 = -1;
  for (let y = 0; y < H; y += 2) for (let x = 0; x < W; x += 2) {
    if (buf[(y * W + x) * 4 + 3] > 16) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
  }
  if (x1 < 0) return null;
  // GL rows start at the bottom
  return { x0: x0 / r, x1: x1 / r, top: (H - y1) / r, bottom: (H - y0) / r };
}
async function autoFit() {
  const id = current?.id;
  // let the window finish resizing and the renderer catch up before measuring
  await new Promise((r) => setTimeout(r, 450));
  app.resize();
  view = { zoom: 1, dx: 0, dy: 0 };
  layoutModel();
  await nextFrame();
  let b = visibleBox();
  if (!b || current?.id !== id) return;
  const w = innerWidth, h = innerHeight;
  view.zoom = Math.min(4, Math.max(0.3, Math.min((h * 0.9) / (b.bottom - b.top), (w * 0.95) / (b.x1 - b.x0))));
  layoutModel();
  await nextFrame();
  b = visibleBox();
  if (!b) return;
  view.dx += w / 2 - (b.x0 + b.x1) / 2;
  view.dy += h * 0.985 - b.bottom;
  layoutModel();
  saveView();
}
document.getElementById("btn-overlay").onclick = () => setOverlay(!overlay);
document.getElementById("btn-close").onclick = () => appWin?.close();
input.addEventListener("focus", () => showUi(3000));

// her name from Settings replaces "Yu" / "Yu Perennia" in the UI too (the prompt is renamed in Rust)
const nameTitles = new Map(); // element -> original title
function applyName() {
  const full = settings.herName || persona.default_full || "Yu Perennia";
  persona.full_name = full;
  persona.name = full.split(/\s+/)[0];
  document.documentElement.style.setProperty("--her-tag", JSON.stringify(`${persona.name.toUpperCase()} ♡`));
  for (const el of document.querySelectorAll("[title]")) {
    if (!nameTitles.has(el) && /\bYu\b/.test(el.title)) nameTitles.set(el, el.title);
  }
  for (const [el, t] of nameTitles) el.title = t.replace(/\bYu Perennia\b/g, full).replace(/\bYu\b/g, persona.name);
  setMode(settings.mode); // refreshes the chat box placeholder
}

async function loadPersona() {
  try { persona = await invoke("persona_info"); persona.default_full = persona.full_name; } catch {}
  applyName();
  if (settings.discordOn) pushPresence(true);
  setMode(settings.mode);
  document.getElementById("persona-hint").textContent =
    `Character: ${persona.full_name}. Persona, lore and roast level are read from your Discord bot's ask_config.yaml` +
    (persona.source && !/built-in/.test(persona.source) ? "" : " (not found, using a built-in copy)") + ".";
}

// Wait for llama-server, then pre-warm Yu's compact prompt so offline replies start fast.
async function waitForLocal(blocking) {
  let st = await invoke("local_status").catch(() => "starting");
  if (st === "missing") return false;
  if (st !== "ready" && blocking) {
    speak("Waking up… give me a few seconds!");
    sendBtn.disabled = true;
  }
  while ((st = await invoke("local_status").catch(() => "starting")) !== "ready") await new Promise((r) => setTimeout(r, 1000));
  sendBtn.disabled = false;
  invoke("warm_local", { japanese: settings.bubbleLang === "ja", extra: settings.extraPrompt, name: settings.herName || null }).catch(() => {});
  return true;
}

fillSettings();
loadPersona();
refreshModelList()
  .then(() => switchModel(settings.rig))
  .then(async () => {
    if (store.get("overlay", false)) await setOverlay(true, true);
    await loadPersona();
    setEmotion("happy", 4000);
    const hello = history.length ? "Welcome back!" : `Hey, I'm ${persona.name}. What's up?`;
    if (settings.provider === "hf") {
      const hasToken = settings.token || (await invoke("has_saved_token").catch(() => false));
      return speak(!hasToken ? "Open Settings and add your Hugging Face token so we can talk!" : hello);
    }
    if (settings.provider === "local") {
      if (!(await waitForLocal(true))) return speak("I can't find my local model. Put llama-server.exe and a .gguf in the llm folder!");
      return speak(hello);
    }
    // router / Gemini: talk right away; get Qwen ready in the background as the offline fallback
    waitForLocal(false);
    speak(hello);
  })
  .catch((e) => {
    console.error(e);
    document.getElementById("loading").textContent = "Failed to load model: " + e;
  });

// ---------- tooltips ----------
// Native title tooltips wait about a second; these show after 120 ms. Any element's `title` is picked up when
// hovered (and moved to data-tip so the native one doesn't also appear), so code can keep setting .title.
const tip = document.getElementById("tip");
let tipTimer = null, tipFor = null;
function tipTarget(el) {
  const t = el?.closest?.("[title], [data-tip]");
  if (!t) return null;
  if (t.hasAttribute("title")) { t.dataset.tip = t.getAttribute("title"); t.removeAttribute("title"); }
  return t.dataset.tip ? t : null;
}
function placeTip(t) {
  tip.textContent = t.dataset.tip;
  tip.classList.remove("hidden");
  const r = t.getBoundingClientRect(), w = tip.offsetWidth, h = tip.offsetHeight;
  let x = r.left + r.width / 2 - w / 2;
  let y = r.bottom + 8;
  if (y + h > innerHeight - 4) y = r.top - h - 8; // no room below: go above
  x = Math.max(6, Math.min(x, innerWidth - w - 6));
  tip.style.left = x + "px"; tip.style.top = Math.max(4, y) + "px";
}
function hideTip() { clearTimeout(tipTimer); tipFor = null; tip.classList.add("hidden"); }
document.addEventListener("pointerover", (e) => {
  const t = tipTarget(e.target);
  if (t === tipFor) return;
  hideTip();
  if (!t) return;
  tipFor = t;
  tipTimer = setTimeout(() => tipFor === t && placeTip(t), 120);
});
document.addEventListener("pointerdown", hideTip, true);
window.addEventListener("blur", hideTip);

// ---------- overlay: the speech bubble follows her head ----------
// The head is found from the model's own parts: a part named head/face (or 頭/顔), and the eyes if the model
// names them. Each frame the bubble sits just above the top of her head with its tail pointing at her; when
// there's no room above (zoomed in), it drops to the bottom and points up instead.
let headSets = null;
async function findHeadDrawables(entry, json) {
  headSets = null;
  try {
    const cm = core.getModel();
    const names = {};
    const di = json.FileReferences?.DisplayInfo;
    if (di) {
      const cdi = await fetchJson(joinUrl(entry, di)).catch(() => null);
      for (const p of cdi?.Parts || []) names[p.Id] = p.Name;
    }
    const ids = cm.parts.ids, parentOf = cm.parts.parentIndices, drawParent = cm.drawables.parentPartIndices;
    const partsMatching = (re) => new Set(ids.map((id, i) => (re.test(`${id} ${names[id] || ""}`) ? i : -1)).filter((i) => i >= 0));
    const drawablesUnder = (parts) => {
      if (!parts.size) return [];
      const out = [];
      for (let d = 0; d < drawParent.length; d++) {
        for (let p = drawParent[d], n = 0; p >= 0 && n < 64; p = parentOf[p], n++) if (parts.has(p)) { out.push(d); break; }
      }
      return out;
    };
    headSets = { head: drawablesUnder(partsMatching(/\b(head|face)\b|頭|顔/i)), eyes: drawablesUnder(partsMatching(/eye|目|瞳/i)) };
  } catch (e) { console.warn("head anchor", e); }
}

// screen-space box of the visible vertices of some drawables
function boxOf(list) {
  if (!list?.length || !model) return null;
  const cm = core.getModel(), vp = cm.drawables.vertexPositions, op = cm.drawables.opacities;
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const d of list) {
    if (op[d] < 0.05) continue;
    const v = vp[d];
    for (let i = 0; i < v.length; i += 2) {
      const x = v[i], y = v[i + 1];
      if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
    }
  }
  if (x0 === Infinity) return null;
  const im = model.internalModel, ppu = im.pixelsPerUnit, ow = im.originalWidth, oh = im.originalHeight;
  const toScreen = (x, y) => model.toGlobal(im.localTransform.apply(new PIXI.Point(x * ppu + ow / 2, -y * ppu + oh / 2)));
  const a = toScreen(x0, y1), b = toScreen(x1, y0); // model space is y-up
  return { left: Math.min(a.x, b.x), right: Math.max(a.x, b.x), top: Math.min(a.y, b.y), bottom: Math.max(a.y, b.y) };
}

function headAnchor() {
  const head = boxOf(headSets?.head), eyes = boxOf(headSets?.eyes);
  if (eyes) {
    const span = Math.max(16, eyes.right - eyes.left), cy = (eyes.top + eyes.bottom) / 2;
    let top = cy - span * 1.1;
    if (head && head.top < cy && head.top > cy - span * 2.5) top = head.top; // trust the head part if it's sane
    return { x: (eyes.left + eyes.right) / 2, top };
  }
  if (head) return { x: (head.left + head.right) / 2, top: head.top };
  const b = model.getBounds();
  return { x: b.x + b.width / 2, top: b.y + b.height * 0.02 };
}

const bubbleEl = document.getElementById("bubble"), tailEl = document.getElementById("bubble-tail");
let bpos = null, tailBg = "", lastBubbleClass = null;
app.ticker.add(() => {
  const on = overlay && model && !bubbleEl.classList.contains("hidden");
  if (!on) {
    tailEl.classList.add("hidden");
    if (bpos) { bubbleEl.style.left = bubbleEl.style.top = bubbleEl.style.bottom = bubbleEl.style.transform = ""; bpos = null; }
    return;
  }
  const a = headAnchor();
  const W = innerWidth, H = innerHeight, bw = bubbleEl.offsetWidth, bh = bubbleEl.offsetHeight, gap = 18;
  const above = a.top - gap - bh >= 8;
  const target = {
    x: Math.max(8, Math.min(a.x - bw / 2, W - bw - 8)),
    y: above ? a.top - gap - bh : Math.max(8, H - bh - 78),
  };
  if (!bpos) bpos = { ...target, above };
  bpos.x += (target.x - bpos.x) * 0.25; // ease so head bobbing doesn't jitter it
  bpos.y += (target.y - bpos.y) * 0.25;
  bpos.above = above;
  Object.assign(bubbleEl.style, { left: bpos.x + "px", top: bpos.y + "px", bottom: "auto", transform: "none" });
  // tail: a small rotated square on the bubble edge, toward her head
  if (bubbleEl.className !== lastBubbleClass) { lastBubbleClass = bubbleEl.className; tailBg = getComputedStyle(bubbleEl).backgroundColor; }
  const tx = Math.max(bpos.x + 18, Math.min(a.x, bpos.x + bw - 18)) - 8;
  const ty = above ? bpos.y + bh - 9 : bpos.y - 7;
  tailEl.className = above ? "down" : "up";
  Object.assign(tailEl.style, { left: tx + "px", top: ty + "px", background: tailBg });
});
