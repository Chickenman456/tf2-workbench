/**
 * The sniper rifle's dot (CSniperDot) as the player sees his own in first person: effects/sniperdot_red or _blue (additive), drawn 4 units
 * short of what the view's line meets within 384 units, as two sprites, the outer at half brightness and the inner as large as the shot's
 * charge (GetHUDDamagePerc, at least 0.1): CSniperDot::GetRenderingPositions and DrawModel. DrawSprite's size is the half width.
 */
import * as THREE from "three";
import { loadMaterial } from "../api";
import { parseMaterial } from "./payload";

const textures = new Map<number, Promise<THREE.Texture | null>>();
function dotTexture(team: number): Promise<THREE.Texture | null> {
  let p = textures.get(team);
  if (!p) {
    p = loadMaterial(team === 1 ? "materials/effects/sniperdot_blue.vmt" : "materials/effects/sniperdot_red.vmt").then((buf) => {
      const t = parseMaterial(buf).textures.base;
      if (!t) return null;
      const tex = new THREE.DataTexture(new Uint8Array(t.rgba), t.width, t.height, THREE.RGBAFormat);
      tex.colorSpace = THREE.SRGBColorSpace;
      tex.magFilter = THREE.LinearFilter;
      tex.minFilter = THREE.LinearFilter;
      tex.needsUpdate = true;
      return tex;
    }).catch(() => null);
    textures.set(team, p);
  }
  return p;
}

export class SniperDot {
  readonly group = new THREE.Group();
  private readonly outer: THREE.Sprite;
  private readonly inner: THREE.Sprite;
  private team = -1;
  constructor() {
    const material = (opacity: number) => new THREE.SpriteMaterial({ transparent: true, opacity, blending: THREE.AdditiveBlending, depthWrite: false, depthTest: true });
    this.outer = new THREE.Sprite(material(128 / 255));
    this.inner = new THREE.Sprite(material(1));
    this.outer.renderOrder = this.inner.renderOrder = 10;
    this.group.add(this.outer, this.inner);
    this.group.visible = false;
  }
  /** Shows the dot at `at` (the view's space), `size` the half width there, `strength` the charge (0..1); null hides it. */
  update(at: THREE.Vector3 | null, size = 0, strength = 0, team = 0) {
    if (!at) { this.group.visible = false; return; }
    if (team !== this.team) {
      this.team = team;
      void dotTexture(team).then((tex) => {
        if (this.team !== team) return;
        for (const s of [this.outer, this.inner]) { s.material.map = tex; s.material.needsUpdate = true; }
      });
    }
    const s = Math.min(1, Math.max(0.1, strength));
    this.group.position.copy(at);
    this.outer.scale.setScalar(size * 2);
    this.inner.scale.setScalar(size * 2 * s);
    this.group.visible = !!this.outer.material.map;
  }
  dispose() {
    this.group.removeFromParent();
    this.outer.material.dispose();
    this.inner.material.dispose();
  }
}
