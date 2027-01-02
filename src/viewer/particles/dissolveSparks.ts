/**
 * The specks a dissolving body gives off (C_EntityDissolve::DrawModel, ENTITY_DISSOLVE_NORMAL): each frame, over each of its hitboxes, a
 * third of two tries an "effects/spark" speck rising at 16 to 64 units/s (4 to 6 across, 0.4 to 0.5 s), and up to three brief
 * "effects/combinemuzzle2" glows (8 to 12 across, 0.1 s) as the dissolve comes on, all in the effect's colour, shrinking and fading to
 * nothing (CSimpleEmitter's SimpleParticle: no gravity, no drag). Placed about the hitbox's centre across the two of its sides most
 * square to the view, and pushed toward the camera (8 units, less the further the dissolve has gone).
 */
import * as THREE from "three";
import { loadMaterial } from "../../api";
import { parseMaterial } from "../payload";
import { SOURCE_TO_VIEWER } from "../animator";

const CAPACITY = 6000;

interface Speck { p: THREE.Vector3; v: THREE.Vector3; age: number; life: number; size: number; roll: number; spin: number; color: THREE.Color }

class SpeckLayer {
  readonly points: THREE.Points;
  private readonly specks: Speck[] = [];
  private readonly position = new Float32Array(CAPACITY * 3);
  private readonly color = new Float32Array(CAPACITY * 4);
  private readonly size = new Float32Array(CAPACITY * 2);
  private readonly material: THREE.ShaderMaterial;
  constructor(path: string) {
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.BufferAttribute(this.position, 3).setUsage(THREE.DynamicDrawUsage));
    geometry.setAttribute("aColor", new THREE.BufferAttribute(this.color, 4).setUsage(THREE.DynamicDrawUsage));
    geometry.setAttribute("aSize", new THREE.BufferAttribute(this.size, 2).setUsage(THREE.DynamicDrawUsage));
    this.material = new THREE.ShaderMaterial({
      uniforms: { tMap: { value: null }, uScale: { value: 1 } },
      vertexShader: `attribute vec4 aColor; attribute vec2 aSize; varying vec4 vColor; varying float vRoll; uniform float uScale;
        void main(){ vec4 mv = modelViewMatrix * vec4(position, 1.0); gl_Position = projectionMatrix * mv; vColor = aColor; vRoll = aSize.y;
          gl_PointSize = aSize.x * 2.0 * uScale * projectionMatrix[1][1] / max(1e-3, -mv.z); }`,
      fragmentShader: `uniform sampler2D tMap; varying vec4 vColor; varying float vRoll;
        void main(){ vec2 c = gl_PointCoord - 0.5; float s = sin(vRoll), k = cos(vRoll); vec2 uv = vec2(k * c.x - s * c.y, s * c.x + k * c.y) + 0.5;
          if (uv.x < 0.0 || uv.y < 0.0 || uv.x > 1.0 || uv.y > 1.0) discard;
          vec4 t = texture2D(tMap, uv); gl_FragColor = vec4(t.rgb * vColor.rgb * vColor.a * t.a, 1.0); }`,
      transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
    });
    this.points = new THREE.Points(geometry, this.material);
    this.points.frustumCulled = false;
    this.points.matrixAutoUpdate = false;
    this.points.matrix.copy(SOURCE_TO_VIEWER);
    this.points.renderOrder = 20;
    void loadMaterial(path).then((buf) => {
      const t = parseMaterial(buf).textures.base;
      if (!t) return;
      const tex = new THREE.DataTexture(new Uint8Array(t.rgba), t.width, t.height, THREE.RGBAFormat);
      tex.colorSpace = THREE.SRGBColorSpace; tex.magFilter = THREE.LinearFilter; tex.minFilter = THREE.LinearFilter; tex.needsUpdate = true;
      this.material.uniforms.tMap.value = tex;
    }).catch(() => {});
  }
  add(s: Speck) { if (this.specks.length < CAPACITY) this.specks.push(s); }
  step(dt: number, pixelsHigh: number) {
    this.material.uniforms.uScale.value = pixelsHigh / 2;
    let n = 0;
    for (const s of this.specks) {
      s.age += dt;
      if (s.age >= s.life) continue;
      s.p.addScaledVector(s.v, dt);
      s.roll += s.spin * dt;
      const f = s.age / s.life;
      this.specks[n] = s;
      this.position[n * 3] = s.p.x; this.position[n * 3 + 1] = s.p.y; this.position[n * 3 + 2] = s.p.z;
      this.color[n * 4] = s.color.r; this.color[n * 4 + 1] = s.color.g; this.color[n * 4 + 2] = s.color.b; this.color[n * 4 + 3] = 1 - f;
      this.size[n * 2] = s.size * (1 - f); this.size[n * 2 + 1] = s.roll;
      n++;
    }
    this.specks.length = n;
    const g = this.points.geometry;
    g.setDrawRange(0, n);
    for (const name of ["position", "aColor", "aSize"]) (g.getAttribute(name) as THREE.BufferAttribute).needsUpdate = true;
    this.points.visible = n > 0 && !!this.material.uniforms.tMap.value;
  }
  get count() { return this.specks.length; }
}

const rand = (a: number, b: number) => a + Math.random() * (b - a);
const _c = new THREE.Vector3(), _axes = [new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3()], _view = new THREE.Vector3();

export class DissolveSparks {
  readonly group = new THREE.Group();
  private readonly spark = new SpeckLayer("materials/effects/spark.vmt");
  private readonly glow = new SpeckLayer("materials/effects/combinemuzzle2.vmt");
  constructor() { this.group.add(this.spark.points, this.glow.points); }
  /**
   * One frame's specks over a hitbox: `frame` its bone's world frame (Source space), `min`/`max` its box, `fade` how far the dissolve has
   * come (0..1, GetFadeInPercentage, then the fade out), `eye` the camera (Source space), `color` the effect's colour.
   */
  emit(frame: THREE.Matrix4, min: THREE.Vector3, max: THREE.Vector3, fade: number, eye: THREE.Vector3, color: THREE.Color) {
    const centre = _c.copy(min).add(max).multiplyScalar(0.5).applyMatrix4(frame);
    const e = frame.elements, extent = [max.x - min.x, max.y - min.y, max.z - min.z];
    for (let i = 0; i < 3; i++) _axes[i].set(e[i * 4], e[i * 4 + 1], e[i * 4 + 2]);
    const view = _view.copy(eye).sub(centre).normalize();
    // (the two sides most square to the view: the axes least along it)
    const order = [0, 1, 2].sort((a, b) => Math.abs(_axes[a].dot(view)) - Math.abs(_axes[b].dot(view)));
    const x = _axes[order[0]].clone().normalize(), y = _axes[order[1]].clone().normalize();
    const xs = extent[order[0]] * _axes[order[0]].length() * 0.75, ys = extent[order[1]] * _axes[order[1]].length() * 0.75;
    const skew = view.clone().multiplyScalar(8 - (1 - fade) * 32);
    const at = () => centre.clone().addScaledVector(x, rand(-xs / 2, xs / 2)).addScaledVector(y, rand(-ys / 2, ys / 2)).add(skew);
    const glows = Math.min(3, Math.max(0, Math.floor(3 * fade)));
    for (let j = 0; j < 2; j++) {
      if (Math.floor(Math.random() * 3) !== 0) continue;
      const v = new THREE.Vector3(rand(-4, 4), rand(-4, 4), rand(16, 64));
      const last = glows === 0;
      this.spark.add({ p: at(), v, age: 0, life: rand(0.4, 0.5) * (last ? 2 : 1), size: last ? 2 : rand(4, 6), roll: Math.random() * Math.PI * 2,
        spin: last ? rand(-4, 4) : rand(-8, 8), color });
    }
    for (let j = 0; j < glows; j++)
      this.glow.add({ p: at(), v: new THREE.Vector3(rand(-4, 4), rand(-4, 4), rand(-64, 128)), age: 0, life: 0.1, size: rand(8, 12),
        roll: Math.random() * Math.PI * 2, spin: rand(-2, 2), color });
  }
  step(dt: number, pixelsHigh: number) { this.spark.step(dt, pixelsHigh); this.glow.step(dt, pixelsHigh); }
  get active() { return this.spark.count + this.glow.count > 0; }
}
