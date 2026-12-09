"""Swap the screen image on the iPhone 18 Pro Max GLB.

EARLY VERSION, NOT KEPT IN PARITY. This is the prototype that proved the screen swap.
The device mockup web tool replaced it and is the main version. This script only handles
the one Sketchfab iPhone 18 Pro Max model (material name and screen aspect are hard-coded
below). Kept as a command-line alternative.

usage: python3 swap-screen-v1.1.py model.glb screenshot.png out.glb [--inset FRACTION]

--inset pushes the screenshot down by FRACTION of the screen height (default 0.065,
roughly a real iPhone status bar) so the Dynamic Island doesn't cover the page header.
The gap is filled with the screenshot's top-row colour and the bottom is cropped to keep
the aspect ratio. Use --inset 0 for a screenshot that already includes a status bar.

The screen is made matte by default (clearcoat and gloss removed, emissive only) so
reflections don't wash out the screenshot's colours. Pass --glossy to keep the original.
"""
import argparse, io, json, struct
from PIL import Image

SCREEN_MATERIAL = "COLOUR_Silver_Screen"
SCREEN_ASPECT = 0.15849 / 0.07303  # height / width of the screen mesh


def prepare(path, inset):
    im = Image.open(path).convert("RGB")
    w, h = im.size
    # fit to the screen's aspect by cropping (centre horizontally, top-anchored vertically)
    target_h = round(w * SCREEN_ASPECT)
    if target_h <= h:
        im = im.crop((0, 0, w, target_h))
    else:
        target_w = round(h / SCREEN_ASPECT)
        x0 = (w - target_w) // 2
        im = im.crop((x0, 0, x0 + target_w, h))
    w, h = im.size
    if inset > 0:
        pad = round(h * inset)
        top = im.crop((0, 0, w, 1)).resize((1, 1)).getpixel((0, 0))
        canvas = Image.new("RGB", (w, h), top)
        canvas.paste(im.crop((0, 0, w, h - pad)), (0, pad))
        im = canvas
    return im


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("glb"); ap.add_argument("image"); ap.add_argument("out")
    ap.add_argument("--inset", type=float, default=0.065)
    ap.add_argument("--preview", help="also save the prepared screen image here")
    ap.add_argument("--glossy", action="store_true", help="keep the model's original glossy clearcoat screen (default: matte)")
    a = ap.parse_args()

    data = open(a.glb, "rb").read()
    jlen = struct.unpack("<I", data[12:16])[0]
    gltf = json.loads(data[20:20 + jlen])
    bstart = 20 + jlen + 8
    blen = struct.unpack("<I", data[20 + jlen:24 + jlen])[0]
    binchunk = data[bstart:bstart + blen]

    mat = next(m for m in gltf["materials"] if m["name"] == SCREEN_MATERIAL)
    img_index = gltf["textures"][mat["emissiveTexture"]["index"]]["source"]

    if not a.glossy:
        # matte screen: drop the clearcoat/gloss that lays a whitish veil over the image
        mat.pop("extensions", None)
        mat["pbrMetallicRoughness"] = {"baseColorFactor": [0, 0, 0, 1], "metallicFactor": 0.0, "roughnessFactor": 1.0}
        mat["emissiveFactor"] = [1.0, 1.0, 1.0]

    screen = prepare(a.image, a.inset)
    if a.preview:
        screen.save(a.preview)
    buf = io.BytesIO(); screen.save(buf, "PNG"); new_bytes = buf.getvalue()

    target_bv = gltf["images"][img_index]["bufferView"]
    gltf["images"][img_index]["mimeType"] = "image/png"

    # rebuild the binary chunk with the replaced image, keeping 4-byte alignment
    out = bytearray()
    order = sorted(range(len(gltf["bufferViews"])), key=lambda i: gltf["bufferViews"][i].get("byteOffset", 0))
    for i in order:
        bv = gltf["bufferViews"][i]
        off = bv.get("byteOffset", 0)
        chunk = new_bytes if i == target_bv else binchunk[off:off + bv["byteLength"]]
        while len(out) % 4: out.append(0)
        bv["byteOffset"] = len(out); bv["byteLength"] = len(chunk)
        out += chunk
    while len(out) % 4: out.append(0)
    gltf["buffers"][0]["byteLength"] = len(out)

    js = json.dumps(gltf, separators=(",", ":")).encode()
    js += b" " * (-len(js) % 4)
    total = 12 + 8 + len(js) + 8 + len(out)
    with open(a.out, "wb") as fh:
        fh.write(struct.pack("<4sII", b"glTF", 2, total))
        fh.write(struct.pack("<I4s", len(js), b"JSON")); fh.write(js)
        fh.write(struct.pack("<I4s", len(out), b"BIN\x00")); fh.write(out)


if __name__ == "__main__":
    main()