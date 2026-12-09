// Measuring a model's screen and preparing a screenshot to fit it.

import * as THREE from "three";
import { encodeRgbPng } from "./png.js";

/**
 * Measure the screen from its mesh and UV map (the map saying where each pixel of an
 * image lands on the mesh). Fits a flat "image rectangle" to the screen:
 *   position ≈ origin + u * U + v * V
 * so |U| and |V| give the real width and height of the image's u and v directions.
 *
 * Returns { ok: true, uvRect, aspect, curved } or { ok: false, reason }.
 *   uvRect  part of the image (0–1) the screen shows: { u0, u1, v0, v1 }
 *   aspect  real height / width of that part, in image orientation (v down)
 *   curved  the fit is poor: the material probably covers more than a flat screen
 */
export function measureScreen(meshes, texCoord = 0) {
  if (!meshes.length) return { ok: false, reason: "unused" };
  const uvName = texCoord === 0 ? "uv" : `uv${texCoord}`;

  const samples = [];
  const p = new THREE.Vector3();
  for (const mesh of meshes) {
    const pos = mesh.geometry.attributes.position;
    const uv = mesh.geometry.attributes[uvName];
    if (!uv) return { ok: false, reason: "no-uv" };
    mesh.updateWorldMatrix(true, false);
    const step = Math.max(1, Math.floor(pos.count / 20000)); // plenty for a fit
    for (let i = 0; i < pos.count; i += step) {
      p.fromBufferAttribute(pos, i).applyMatrix4(mesh.matrixWorld);
      samples.push([uv.getX(i), uv.getY(i), p.x, p.y, p.z]);
    }
  }

  // Least squares: solve [n Σu Σv; Σu Σuu Σuv; Σv Σuv Σvv] · [O U V] = [ΣP ΣuP ΣvP]
  let n = 0, su = 0, sv = 0, suu = 0, suv = 0, svv = 0;
  const sp = [0, 0, 0], sup = [0, 0, 0], svp = [0, 0, 0];
  let u0 = Infinity, u1 = -Infinity, v0 = Infinity, v1 = -Infinity;
  for (const [u, v, x, y, z] of samples) {
    n++; su += u; sv += v; suu += u * u; suv += u * v; svv += v * v;
    [x, y, z].forEach((c, k) => { sp[k] += c; sup[k] += u * c; svp[k] += v * c; });
    u0 = Math.min(u0, u); u1 = Math.max(u1, u); v0 = Math.min(v0, v); v1 = Math.max(v1, v);
  }
  const m = new THREE.Matrix3().set(n, su, sv, su, suu, suv, sv, suv, svv);
  const spanU = u1 - u0, spanV = v1 - v0;
  if (n < 3 || spanU < 1e-4 || spanV < 1e-4 || Math.abs(m.determinant()) < 1e-12 * n * n * n) {
    return { ok: false, reason: "flat-uv" };
  }
  m.invert();
  const e = m.elements; // column-major
  const solve = (k) => [0, 1, 2].map((r) => e[r] * sp[k] + e[r + 3] * sup[k] + e[r + 6] * svp[k]);
  const sx = solve(0), sy = solve(1), sz = solve(2);
  const O = new THREE.Vector3(sx[0], sy[0], sz[0]);
  const U = new THREE.Vector3(sx[1], sy[1], sz[1]);
  const V = new THREE.Vector3(sx[2], sy[2], sz[2]);

  const width = U.length() * spanU;
  const height = V.length() * spanV;
  if (!(width > 0 && height > 0)) return { ok: false, reason: "flat-uv" };

  // How far the mesh strays from that flat rectangle, relative to the screen's size.
  let err = 0;
  const q = new THREE.Vector3();
  for (const [u, v, x, y, z] of samples) {
    q.copy(O).addScaledVector(U, u).addScaledVector(V, v);
    err += q.distanceTo(p.set(x, y, z));
  }
  const curved = err / n / Math.hypot(width, height) > 0.05;

  const clamp = (x) => Math.min(1, Math.max(0, x));
  return {
    ok: true,
    uvRect: { u0: clamp(u0), u1: clamp(u1), v0: clamp(v0), v1: clamp(v1) },
    aspect: height / width,
    curved,
  };
}

const MAX_SIDE = 4096; // largest texture most 3D apps handle comfortably

/**
 * Fit a screenshot to the screen and return the texture to store, as a canvas.
 *   bitmap    the screenshot (ImageBitmap)
 *   screen    measureScreen() result
 *   rotation  0, 90, 180 or 270: turns the screenshot clockwise on the texture
 *   flip      mirror it left to right
 *   inset     0–1: push it down by this share of the height (status bar / notch room),
 *             filling the gap with the screenshot's top-row color
 * Also returns `cropped`: the share of the screenshot cut away to match the screen shape.
 */
export function prepareScreen(bitmap, screen, { rotation = 0, flip = false, inset = 0 }) {
  const sideways = rotation % 180 !== 0;
  // The screen's shape as the screenshot sees it (before turning).
  const shape = sideways ? 1 / screen.aspect : screen.aspect;

  // 1. Crop to that shape: keep the top, center left to right.
  let { width: w, height: h } = bitmap;
  let sx = 0;
  const wantH = Math.round(w * shape);
  if (wantH <= h) {
    h = wantH;
  } else {
    const wantW = Math.round(h / shape);
    sx = Math.round((w - wantW) / 2);
    w = wantW;
  }
  const cropped = 1 - (w * h) / (bitmap.width * bitmap.height);

  // 2. Inset from the top, filled with the screenshot's top-row color.
  const fit = Math.min(1, MAX_SIDE / Math.max(w, h));
  const cw = Math.max(1, Math.round(w * fit));
  const ch = Math.max(1, Math.round(h * fit));
  const fill = topRowColor(bitmap, sx, w);
  const a = canvas(cw, ch);
  const actx = a.getContext("2d");
  actx.fillStyle = fill;
  actx.fillRect(0, 0, cw, ch);
  const pad = Math.round(ch * inset);
  actx.drawImage(bitmap, sx, 0, w, h * (1 - inset), 0, pad, cw, ch - pad);

  // 3. Turn and mirror.
  const b = canvas(sideways ? ch : cw, sideways ? cw : ch);
  const bctx = b.getContext("2d");
  bctx.translate(b.width / 2, b.height / 2);
  bctx.rotate((rotation * Math.PI) / 180);
  if (flip) bctx.scale(sideways ? 1 : -1, sideways ? -1 : 1);
  bctx.drawImage(a, -cw / 2, -ch / 2);

  // 4. Place it on the part of the texture the screen shows.
  const { u0, u1, v0, v1 } = screen.uvRect;
  let tw = b.width / (u1 - u0);
  let th = b.height / (v1 - v0);
  const shrink = Math.min(1, MAX_SIDE / Math.max(tw, th));
  tw = Math.max(1, Math.round(tw * shrink));
  th = Math.max(1, Math.round(th * shrink));
  const out = canvas(tw, th);
  const octx = out.getContext("2d");
  octx.fillStyle = fill;
  octx.fillRect(0, 0, tw, th);
  octx.drawImage(b, u0 * tw, v0 * th, (u1 - u0) * tw, (v1 - v0) * th);

  return { canvas: out, cropped };
}

function canvas(w, h) {
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  return c;
}

// Average color of the screenshot's top row (within the cropped width).
function topRowColor(bitmap, sx, w) {
  const c = canvas(w, 1);
  const ctx = c.getContext("2d", { willReadFrequently: true });
  ctx.drawImage(bitmap, sx, 0, w, 1, 0, 0, w, 1);
  const d = ctx.getImageData(0, 0, w, 1).data;
  let r = 0, g = 0, b = 0;
  for (let i = 0; i < d.length; i += 4) { r += d[i]; g += d[i + 1]; b += d[i + 2]; }
  return `rgb(${Math.round(r / w)}, ${Math.round(g / w)}, ${Math.round(b / w)})`;
}

// Saved as plain RGB, not canvas.toBlob's RGBA: see png.js for why.
export async function canvasToPng(c) {
  const { data } = c.getContext("2d").getImageData(0, 0, c.width, c.height);
  return encodeRgbPng(c.width, c.height, data);
}
