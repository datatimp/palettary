// Device Mockup: put a screenshot on a 3D device model (GLB) and download the new GLB.
// Everything runs in the browser; no file is uploaded anywhere.

import { parseGlb, applyScreen, rankScreenMaterials, screenSlot, slug, GlbError } from "./glb.js";
import { measureScreen, prepareScreen, canvasToPng } from "./screen.js";
import { Preview } from "./preview.js";

const $ = (id) => document.getElementById(id);
const els = {
  stage: $("stage"),
  stageEmpty: $("stageEmpty"),
  modelInput: $("modelInput"),
  modelName: $("modelName"),
  status: $("modelStatus"),
  pickBtn: $("pickBtn"),
  shotInput: $("shotInput"),
  shotName: $("shotName"),
  shotWarning: $("shotWarning"),
  inset: $("inset"),
  insetValue: $("insetValue"),
  rotateBtn: $("rotateBtn"),
  flipBtn: $("flipBtn"),
  matte: $("matte"),
  download: $("downloadBtn"),
};

const preview = new Preview(els.stage);

const state = {
  model: null, // { name, buffer, glb }
  shot: null, // { name, bitmap }
  material: null, // glTF material index of the screen
  screen: null, // measureScreen() result
  rotation: 0,
  flip: false,
  insetTouched: false,
  output: null, // last built GLB (ArrayBuffer)
  build: 0, // increases on every rebuild, so a slow older build can't overwrite a newer one
};

// ---------- Files in ----------

els.modelInput.addEventListener("change", () => els.modelInput.files[0] && openModel(els.modelInput.files[0]));
els.shotInput.addEventListener("change", () => els.shotInput.files[0] && openShot(els.shotInput.files[0]));

// Drop either kind of file onto the preview.
els.stage.addEventListener("dragover", (e) => { e.preventDefault(); els.stage.classList.add("dragging"); });
els.stage.addEventListener("dragleave", () => els.stage.classList.remove("dragging"));
els.stage.addEventListener("drop", (e) => {
  e.preventDefault();
  els.stage.classList.remove("dragging");
  for (const file of e.dataTransfer.files) {
    if (/\.glb$/i.test(file.name)) openModel(file);
    else if (file.type.startsWith("image/")) openShot(file);
  }
});

async function openModel(file) {
  els.modelName.textContent = file.name;
  setStatus("busy", "Opening the model…");
  resetOutput();
  state.model = null;
  state.material = null;
  state.screen = null;
  try {
    const buffer = await file.arrayBuffer();
    const glb = parseGlb(buffer);
    await preview.load(buffer);
    els.stageEmpty.hidden = true;
    state.model = { name: file.name, buffer, glb };
  } catch (err) {
    preview.clear();
    els.stageEmpty.hidden = false;
    const why = err instanceof GlbError ? err.message : `The 3D viewer couldn't read it (${err.message}).`;
    setStatus("bad", `Can't use this model. ${why}`);
    return;
  }
  els.pickBtn.hidden = false;
  const best = rankScreenMaterials(state.model.glb.json);
  if (best.length) {
    chooseScreen(best[0], { auto: true });
  } else {
    setStatus("warn", "Couldn't find the screen on its own. Click Choose the screen, then click the screen in the preview.");
  }
}

async function openShot(file) {
  try {
    const bitmap = await createImageBitmap(file, { imageOrientation: "from-image" });
    state.shot = { name: file.name, bitmap };
    els.shotName.textContent = file.name;
    guessOrientation();
    defaultInset();
    rebuild();
  } catch {
    els.shotName.textContent = "That file isn't an image this browser can read.";
  }
}

// ---------- Finding the screen ----------

els.pickBtn.addEventListener("click", () => {
  if (els.pickBtn.classList.contains("active")) return stopPicking();
  els.pickBtn.classList.add("active");
  els.pickBtn.textContent = "Cancel";
  setStatus("busy", "Point at the screen in the preview: every part with the same material lights up. Click to choose it.");
  // Show the original model while choosing, so the highlight matches what's in the file.
  if (state.output) preview.load(state.model.buffer, { keepView: true });
  preview.setPicking({ onPick: (index) => { stopPicking(); chooseScreen(index); } });
});

function stopPicking() {
  els.pickBtn.classList.remove("active");
  els.pickBtn.textContent = "Choose the screen";
  preview.setPicking(null);
  if (state.screen?.ok) describeScreen(); else if (state.model) setStatus("warn", "No screen chosen yet.");
  rebuild();
}

function chooseScreen(index, { auto = false } = {}) {
  const material = state.model.glb.json.materials[index];
  const slot = screenSlot(material);
  const info = slot === "emissive" ? material.emissiveTexture
    : slot === "baseColor" ? material.pbrMetallicRoughness.baseColorTexture : null;
  state.material = index;
  state.screen = measureScreen(preview.meshesFor(index), info?.texCoord || 0);
  state.auto = auto;
  guessOrientation();
  defaultInset();
  describeScreen();
  rebuild();
}

function describeScreen() {
  const material = state.model.glb.json.materials[state.material];
  const name = material.name ? `“${material.name}”` : `material ${state.material + 1}`;
  const s = state.screen;
  if (!s.ok) {
    const why = {
      unused: "no visible part of the model uses it.",
      "no-uv": "it has no UV map, so there's nowhere to place an image. That needs a one-time fix in Blender (UV unwrap the screen).",
      "flat-uv": "its UV map is squashed to a point or a line, so an image can't spread across it. That needs a one-time fix in Blender (UV unwrap the screen).",
    }[s.reason];
    setStatus("bad", `Can't use ${name} as the screen: ${why}`);
    return;
  }
  const found = state.auto ? `Found the screen: ${name}.` : `Screen: ${name}.`;
  const parts = [found];
  if (!screenSlot(material)) parts.push("It has no image yet, so one will be added.");
  if (s.curved) {
    parts.push("It doesn't look flat, so this material may also cover the frame or glass. Check the preview, or choose the screen yourself.");
  } else if (state.auto) {
    parts.push("Not right? Choose the screen yourself.");
  }
  setStatus(s.curved ? "warn" : "good", parts.join(" "));
  if (!state.shot) preview.flash(state.material);
}

// Turn the screenshot sideways when its shape is the opposite of the screen's
// (portrait shot on a landscape texture, or the other way).
function guessOrientation() {
  if (!state.shot || !state.screen?.ok) return;
  const shotTall = state.shot.bitmap.height >= state.shot.bitmap.width;
  const screenTall = state.screen.aspect >= 1;
  state.rotation = shotTall === screenTall ? 0 : 90;
  state.flip = false;
}

// Room for a status bar or Dynamic Island when the screen is tall as the screenshot sees
// it (a phone); none when it's wide (a laptop). Left alone once the slider is moved.
function defaultInset() {
  if (state.insetTouched || !state.screen?.ok) return;
  const shape = state.rotation % 180 ? 1 / state.screen.aspect : state.screen.aspect;
  setInset(shape > 1 ? 6.5 : 0);
}

// ---------- Options ----------

function setInset(percent) {
  els.inset.value = percent;
  els.insetValue.textContent = `${percent}%`;
}
els.inset.addEventListener("input", () => {
  state.insetTouched = true;
  setInset(Number(els.inset.value));
  rebuild();
});
els.rotateBtn.addEventListener("click", () => { state.rotation = (state.rotation + 90) % 360; rebuild(); });
els.flipBtn.addEventListener("click", () => { state.flip = !state.flip; rebuild(); });
els.matte.addEventListener("change", rebuild);

// ---------- Building the GLB ----------

let timer = null;
function rebuild() {
  clearTimeout(timer);
  timer = setTimeout(build, 150);
}

async function build() {
  if (!state.model || !state.shot || !state.screen?.ok || els.pickBtn.classList.contains("active")) {
    els.download.disabled = true;
    return;
  }
  const run = ++state.build;
  preview.highlight(null);
  const { canvas, cropped } = prepareScreen(state.shot.bitmap, state.screen, {
    rotation: state.rotation,
    flip: state.flip,
    inset: Number(els.inset.value) / 100,
  });
  showCropWarning(cropped);
  const png = await canvasToPng(canvas);
  if (run !== state.build) return;
  let output;
  try {
    output = applyScreen(state.model.glb, state.material, png, { matte: els.matte.checked });
  } catch (err) {
    setStatus("bad", err instanceof GlbError ? err.message : `Couldn't build the file (${err.message}).`);
    return;
  }
  // Show the file that will be downloaded, so the preview is exactly the result.
  await preview.load(output, { keepView: true });
  if (run !== state.build) return;
  state.output = output;
  els.download.disabled = false;
}

function showCropWarning(cropped) {
  const pct = Math.round(cropped * 100);
  els.shotWarning.hidden = pct < 15;
  els.shotWarning.textContent =
    `This screenshot's shape is quite different from the screen's, so ${pct}% of it is cut off to fit. ` +
    "If the wrong part is missing, try Rotate, or use a screenshot closer to the screen's shape.";
}

function resetOutput() {
  state.output = null;
  els.download.disabled = true;
  els.shotWarning.hidden = true;
}

els.download.addEventListener("click", () => {
  if (!state.output) return;
  const blob = new Blob([state.output], { type: "model/gltf-binary" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `${slug(state.model.name)}-${slug(state.shot.name)}.glb`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
});

// ---------- Status line ----------

function setStatus(kind, text) {
  els.status.hidden = false;
  els.status.className = `mockup-status ${kind}`;
  els.status.textContent = text;
}
