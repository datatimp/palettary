// The orbitable 3D preview, and clicking a part of the model to choose the screen.

import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { DRACOLoader } from "three/addons/loaders/DRACOLoader.js";
import { KTX2Loader } from "three/addons/loaders/KTX2Loader.js";
import { MeshoptDecoder } from "three/addons/libs/meshopt_decoder.module.js";
import { RoomEnvironment } from "three/addons/environments/RoomEnvironment.js";

// Decoders for compressed models. Same three.js version as the import map in mockup.html.
const LIBS = "https://cdn.jsdelivr.net/npm/three@0.187.0/examples/jsm/libs/";

const HIGHLIGHT = new THREE.MeshBasicMaterial({
  color: 0x2fbf71,
  transparent: true,
  opacity: 0.55,
  depthWrite: false,
  polygonOffset: true,
  polygonOffsetFactor: -2,
  polygonOffsetUnits: -2,
});

export class Preview {
  constructor(container) {
    this.container = container;
    this.renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, preserveDrawingBuffer: true });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.renderer.toneMapping = THREE.NeutralToneMapping;
    container.appendChild(this.renderer.domElement);

    this.scene = new THREE.Scene();
    const pmrem = new THREE.PMREMGenerator(this.renderer);
    this.scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;

    this.camera = new THREE.PerspectiveCamera(35, 1, 0.01, 1000);
    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = true;

    const draco = new DRACOLoader().setDecoderPath(LIBS + "draco/gltf/");
    const ktx2 = new KTX2Loader().setTranscoderPath(LIBS + "basis/").detectSupport(this.renderer);
    this.loader = new GLTFLoader().setDRACOLoader(draco).setKTX2Loader(ktx2).setMeshoptDecoder(MeshoptDecoder);

    this.model = null;
    this.meshesByMaterial = new Map();
    this.materialIndex = new Map();
    this.overlays = [];
    this.flashing = null;
    this.pickHandlers = null;
    this.raycaster = new THREE.Raycaster();

    new ResizeObserver(() => this.resize()).observe(container);
    this.resize();
    this.renderer.setAnimationLoop(() => {
      this.controls.update();
      this.updateFlash();
      this.renderer.render(this.scene, this.camera);
    });
    this.bindPicking();
  }

  resize() {
    const { clientWidth: w, clientHeight: h } = this.container;
    if (!w || !h) return;
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
  }

  // Show a GLB. keepView leaves the camera where it is (used when only the screen changed).
  async load(arrayBuffer, { keepView = false } = {}) {
    const gltf = await this.loader.parseAsync(arrayBuffer, "");
    this.clear();
    this.model = gltf.scene;
    this.scene.add(this.model);

    // Which three.js meshes draw each glTF material, by the material's index in the file.
    this.meshesByMaterial = new Map();
    this.materialIndex = new Map(); // three.js material -> glTF material index
    this.model.traverse((obj) => {
      if (!obj.isMesh) return;
      const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
      for (const mat of mats) {
        const index = gltf.parser.associations.get(mat)?.materials;
        if (index === undefined) continue;
        this.materialIndex.set(mat, index);
        if (!this.meshesByMaterial.has(index)) this.meshesByMaterial.set(index, []);
        this.meshesByMaterial.get(index).push(obj);
      }
    });
    if (!keepView) this.frame();
  }

  meshesFor(materialIndex) {
    return this.meshesByMaterial.get(materialIndex) || [];
  }

  clear() {
    this.highlight(null);
    if (!this.model) return;
    this.scene.remove(this.model);
    this.model.traverse((obj) => {
      if (!obj.isMesh) return;
      obj.geometry.dispose();
      const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
      mats.forEach((m) => {
        Object.values(m).forEach((v) => v?.isTexture && v.dispose());
        m.dispose();
      });
    });
    this.model = null;
  }

  // Point the camera at the whole model, from the front and a little to the side.
  frame() {
    const box = new THREE.Box3().setFromObject(this.model);
    const size = box.getSize(new THREE.Vector3()).length() || 1;
    const center = box.getCenter(new THREE.Vector3());
    const dist = size / (2 * Math.tan((this.camera.fov * Math.PI) / 360));
    this.camera.near = size / 100;
    this.camera.far = size * 100;
    this.camera.position.copy(center).add(new THREE.Vector3(0.35, 0.15, 1).normalize().multiplyScalar(dist));
    this.camera.updateProjectionMatrix();
    this.controls.target.copy(center);
    this.controls.update();
  }

  // Tint every part drawn with this material (null clears it).
  highlight(materialIndex, material = HIGHLIGHT) {
    this.overlays.forEach((o) => o.removeFromParent());
    this.overlays = [];
    if (this.flashing) {
      this.flashing.material.dispose();
      this.flashing = null;
    }
    if (materialIndex === null || materialIndex === undefined) return;
    for (const mesh of this.meshesFor(materialIndex)) {
      const overlay = new THREE.Mesh(mesh.geometry, material);
      overlay.raycast = () => {}; // never in the way of picking
      mesh.add(overlay);
      this.overlays.push(overlay);
    }
  }

  // Tint a material's parts for a moment, then fade the tint away, so it reads as "this one"
  // and not as the screen's own color.
  flash(materialIndex, { hold = 1500, fade = 1000 } = {}) {
    const material = HIGHLIGHT.clone();
    this.highlight(materialIndex, material);
    this.flashing = { material, hold, fade, elapsed: 0, last: null };
  }

  // Runs every frame: full tint for `hold` ms, then fades out over `fade` ms. Time is counted
  // in frames actually drawn, each counted as at most 50 ms. A freshly loaded model can freeze
  // the page for a second or more while the GPU gets ready, and that wait mustn't eat the flash.
  updateFlash() {
    const f = this.flashing;
    if (!f) return;
    const now = performance.now();
    if (f.last !== null) f.elapsed += Math.min(now - f.last, 50);
    f.last = now;
    const t = (f.elapsed - f.hold) / f.fade;
    if (t >= 1) return this.highlight(null);
    f.material.opacity = HIGHLIGHT.opacity * Math.min(1, 1 - t);
  }

  // While on, hovering tints a material's parts and clicking reports its index.
  setPicking(handlers) {
    this.pickHandlers = handlers;
    this.renderer.domElement.style.cursor = handlers ? "crosshair" : "";
    if (!handlers) this.highlight(null);
  }

  bindPicking() {
    const el = this.renderer.domElement;
    let down = null;
    el.addEventListener("pointermove", (e) => {
      if (!this.pickHandlers || e.buttons) return;
      this.highlight(this.materialAt(e));
    });
    el.addEventListener("pointerdown", (e) => { down = [e.clientX, e.clientY]; });
    el.addEventListener("pointerup", (e) => {
      // A click, not the end of an orbit drag.
      if (!this.pickHandlers || !down || Math.hypot(e.clientX - down[0], e.clientY - down[1]) > 4) return;
      const index = this.materialAt(e);
      if (index !== null) this.pickHandlers.onPick(index);
    });
  }

  // The glTF material under the pointer. See-through parts (like a glass cover over the
  // screen) are skipped when something solid sits behind them.
  materialAt(e) {
    if (!this.model) return null;
    const rect = this.renderer.domElement.getBoundingClientRect();
    const ndc = new THREE.Vector2(
      ((e.clientX - rect.left) / rect.width) * 2 - 1,
      -((e.clientY - rect.top) / rect.height) * 2 + 1,
    );
    this.raycaster.setFromCamera(ndc, this.camera);
    const hits = this.raycaster.intersectObject(this.model, true);
    const found = [];
    for (const hit of hits) {
      const mat = Array.isArray(hit.object.material)
        ? hit.object.material[hit.face?.materialIndex ?? 0]
        : hit.object.material;
      const index = this.materialIndex.get(mat);
      if (index === undefined) continue;
      found.push({ index, seeThrough: (mat.transparent && mat.opacity < 1) || mat.transmission > 0 });
    }
    if (!found.length) return null;
    return (found.find((f) => !f.seeThrough) || found[0]).index;
  }
}
