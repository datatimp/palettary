// Reading and writing binary glTF (.glb) files, and the edits Device Mockup makes to them.
// No three.js here: this works on the file's own JSON and bytes, so everything the tool
// does not touch is written back exactly as it came in.
//
// GLB layout: 12-byte header ("glTF", version 2, total length), then a JSON chunk, then
// an optional BIN chunk. Every chunk starts on a 4-byte boundary.

const MAGIC = 0x46546c67; // "glTF"
const CHUNK_JSON = 0x4e4f534a; // "JSON"
const CHUNK_BIN = 0x004e4942; // "BIN\0"

export class GlbError extends Error {}

export function parseGlb(arrayBuffer) {
  const view = new DataView(arrayBuffer);
  if (arrayBuffer.byteLength < 20 || view.getUint32(0, true) !== MAGIC) {
    throw new GlbError("This isn't a GLB file. Export or download the model as .glb (binary glTF).");
  }
  if (view.getUint32(4, true) !== 2) {
    throw new GlbError("This GLB uses an old glTF version (1.0). Only glTF 2.0 is supported.");
  }
  let offset = 12;
  let json = null;
  let bin = null;
  while (offset + 8 <= arrayBuffer.byteLength) {
    const length = view.getUint32(offset, true);
    const type = view.getUint32(offset + 4, true);
    const start = offset + 8;
    if (type === CHUNK_JSON) {
      json = JSON.parse(new TextDecoder().decode(new Uint8Array(arrayBuffer, start, length)));
    } else if (type === CHUNK_BIN && bin === null) {
      bin = new Uint8Array(arrayBuffer.slice(start, start + length));
    }
    offset = start + length;
  }
  if (!json) throw new GlbError("This GLB file is damaged: it has no JSON chunk.");
  return { json, bin: bin || new Uint8Array(0) };
}

export function writeGlb(json, bin) {
  const jsonBytes = new TextEncoder().encode(JSON.stringify(json));
  const jsonPad = (4 - (jsonBytes.length % 4)) % 4; // padded with spaces, per the spec
  const binPad = (4 - (bin.length % 4)) % 4; // padded with zeros
  const jsonLen = jsonBytes.length + jsonPad;
  const binLen = bin.length + binPad;
  const hasBin = bin.length > 0;
  const total = 12 + 8 + jsonLen + (hasBin ? 8 + binLen : 0);

  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  view.setUint32(0, MAGIC, true);
  view.setUint32(4, 2, true);
  view.setUint32(8, total, true);
  view.setUint32(12, jsonLen, true);
  view.setUint32(16, CHUNK_JSON, true);
  out.set(jsonBytes, 20);
  out.fill(0x20, 20 + jsonBytes.length, 20 + jsonLen);
  if (hasBin) {
    const b = 20 + jsonLen;
    view.setUint32(b, binLen, true);
    view.setUint32(b + 4, CHUNK_BIN, true);
    out.set(bin, b + 8);
  }
  return out.buffer;
}

// Every place a material points at a texture, as [materialIndex, textureInfo] pairs.
// Covers the core slots and texture slots inside material extensions (clearcoat, sheen...).
function textureInfos(json) {
  const found = [];
  const visit = (value, materialIndex) => {
    if (!value || typeof value !== "object") return;
    if (Array.isArray(value)) return value.forEach((v) => visit(v, materialIndex));
    if (typeof value.index === "number" && Object.keys(value).every((k) =>
      ["index", "texCoord", "scale", "strength", "extensions", "extras"].includes(k))) {
      found.push([materialIndex, value]);
      return;
    }
    Object.values(value).forEach((v) => visit(v, materialIndex));
  };
  (json.materials || []).forEach((m, i) => visit(m, i));
  return found;
}

// The image a texture shows. Compressed formats (KTX2, WebP, AVIF) keep it in an extension.
function textureImages(texture) {
  const images = [];
  if (typeof texture.source === "number") images.push(texture.source);
  Object.values(texture.extensions || {}).forEach((ext) => {
    if (ext && typeof ext.source === "number") images.push(ext.source);
  });
  return images;
}

// Which texture slot shows the screen: the glowing (emissive) image first, the way phone
// models usually do it, then the base color image. null means the screen has no image.
export function screenSlot(material) {
  if (material.emissiveTexture) return "emissive";
  if (material.pbrMetallicRoughness?.baseColorTexture) return "baseColor";
  return null;
}

function slotInfo(material, slot) {
  return slot === "emissive" ? material.emissiveTexture : material.pbrMetallicRoughness.baseColorTexture;
}

/**
 * Put `png` (Uint8Array of PNG bytes) on material `materialIndex` and return new GLB bytes.
 * Leaves `glb` untouched. Options:
 *   matte  remove the clearcoat and gloss that wash the screen out in Affinity
 */
export function applyScreen(glb, materialIndex, png, { matte = true } = {}) {
  const json = structuredClone(glb.json);
  let bin = glb.bin;
  const material = json.materials[materialIndex];
  let slot = screenSlot(material);

  if ((json.buffers || []).some((b) => b.uri)) {
    throw new GlbError("This model keeps its data in separate files next to the GLB. Re-export it as a single .glb.");
  }

  json.images ||= [];
  json.textures ||= [];
  json.bufferViews ||= [];
  json.buffers ||= [];
  if (!json.buffers.length) json.buffers.push({ byteLength: 0 });

  // Where the new image goes. If the old screen image is used by this one slot only, its
  // bytes are replaced in place, so the file doesn't carry the old picture too. Otherwise
  // (shared, or compressed with EXT_meshopt_compression, whose data can't be moved) the new
  // image is added at the end and the old one is left alone.
  const meshopt = (json.extensionsUsed || []).includes("EXT_meshopt_compression");
  let imageIndex = null;
  if (slot && !meshopt) {
    const info = slotInfo(material, slot);
    const oldImages = textureImages(json.textures[info.index]);
    if (oldImages.length === 1) {
      const img = oldImages[0];
      const uses = textureInfos(json).filter(([, ti]) =>
        textureImages(json.textures[ti.index]).includes(img)).length;
      if (uses === 1 && typeof json.images[img].bufferView === "number") imageIndex = img;
    }
  }

  if (imageIndex !== null) {
    const target = json.images[imageIndex].bufferView;
    bin = repack(json, bin, new Map([[target, png]]));
    json.images[imageIndex] = { ...json.images[imageIndex], mimeType: "image/png" };
  } else {
    const start = align4(bin.length);
    const grown = new Uint8Array(start + png.length);
    grown.set(bin);
    grown.set(png, start);
    bin = grown;
    json.bufferViews.push({ buffer: 0, byteOffset: start, byteLength: png.length });
    json.images.push({ bufferView: json.bufferViews.length - 1, mimeType: "image/png", name: "Device Mockup screen" });
    imageIndex = json.images.length - 1;
  }
  json.buffers[0].byteLength = bin.length;

  // The texture entry that points at the PNG. When only the screen uses the old one, it is
  // reused, as the Python prototype did (Affinity showed a washed-out screen with an added
  // entry plus an RGBA image; the fix was both, so keep both). A texture shared with other
  // parts of the model gets a copy instead, so those parts never change.
  const oldIndex = slot ? slotInfo(material, slot).index : null;
  const oldTexture = oldIndex !== null ? json.textures[oldIndex] : null;
  const sharedTexture = oldTexture &&
    textureInfos(json).filter(([, ti]) => ti.index === oldIndex).length > 1;
  let textureIndex;
  if (oldTexture && !sharedTexture) {
    textureIndex = oldIndex;
    oldTexture.source = imageIndex;
    // Drop extensions that point the texture at a compressed (KTX2, WebP...) image instead.
    for (const [name, ext] of Object.entries(oldTexture.extensions || {})) {
      if (ext && typeof ext.source === "number") delete oldTexture.extensions[name];
    }
    if (oldTexture.extensions && !Object.keys(oldTexture.extensions).length) delete oldTexture.extensions;
  } else {
    // Keep the old sampler so filtering looks the same.
    let sampler = oldTexture?.sampler;
    if (sampler === undefined) {
      json.samplers ||= [];
      json.samplers.push({ magFilter: 9729, minFilter: 9987, wrapS: 33071, wrapT: 33071 });
      sampler = json.samplers.length - 1;
    }
    json.textures.push({ source: imageIndex, sampler, name: "Device Mockup screen" });
    textureIndex = json.textures.length - 1;
  }

  if (slot) {
    slotInfo(material, slot).index = textureIndex; // keeps texCoord and any texture transform
  } else {
    // The screen was a flat color: make it a glowing screen, like phone models do.
    slot = "emissive";
    material.emissiveTexture = { index: textureIndex };
  }
  if (slot === "emissive") material.emissiveFactor = [1, 1, 1];

  if (matte) {
    if (material.extensions) {
      delete material.extensions.KHR_materials_clearcoat;
      if (!Object.keys(material.extensions).length) delete material.extensions;
    }
    const pbr = (material.pbrMetallicRoughness ||= {});
    pbr.metallicFactor = 0;
    pbr.roughnessFactor = 1;
    delete pbr.metallicRoughnessTexture;
    if (slot === "emissive") {
      // The image comes from the glow alone; a black, rough base adds no gray sheen.
      pbr.baseColorFactor = [0, 0, 0, 1];
      delete pbr.baseColorTexture;
    } else {
      pbr.baseColorFactor = [1, 1, 1, 1]; // show the image at full strength, untinted
    }
  }
  return writeGlb(json, bin);
}

function align4(n) {
  return n + ((4 - (n % 4)) % 4);
}

// Rebuild the BIN chunk with some bufferViews' bytes replaced. Every bufferView in the BIN
// is laid out again in its original order, each on a 4-byte boundary (enough for any
// accessor), and its byteOffset updated. Same method as the original Python prototype.
function repack(json, bin, replacements) {
  const views = json.bufferViews
    .map((bv, i) => [bv, i])
    .filter(([bv]) => bv.buffer === 0)
    .sort(([a], [b]) => (a.byteOffset || 0) - (b.byteOffset || 0));
  const chunks = views.map(([bv, i]) => replacements.get(i) ||
    bin.subarray(bv.byteOffset || 0, (bv.byteOffset || 0) + bv.byteLength));
  let size = 0;
  for (const c of chunks) size = align4(size) + c.length;
  const out = new Uint8Array(align4(size));
  let at = 0;
  views.forEach(([bv], k) => {
    at = align4(at);
    out.set(chunks[k], at);
    bv.byteOffset = at;
    bv.byteLength = chunks[k].length;
    at += chunks[k].length;
  });
  return out;
}

// Material names that suggest a screen, strongest first.
const SCREEN_WORDS = /screen|display|lcd|oled|monitor|retina|panel/i;

/**
 * Guess which material is the screen. Returns material indices, best first: a screen-like
 * name counts most, then having a glowing (emissive) image, then a glow color at all.
 */
export function rankScreenMaterials(json) {
  return (json.materials || [])
    .map((m, i) => {
      let score = 0;
      if (SCREEN_WORDS.test(m.name || "")) score += 4;
      if (m.emissiveTexture) score += 2;
      if ((m.emissiveFactor || []).some((v) => v > 0)) score += 1;
      return { i, score };
    })
    .filter((c) => c.score >= 2) // a screen-like name, or a glowing image
    .sort((a, b) => b.score - a.score)
    .map((c) => c.i);
}

// Strip a file name down to something safe for the download name.
export function slug(fileName) {
  return fileName
    .replace(/\.[^.]+$/, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40) || "file";
}
