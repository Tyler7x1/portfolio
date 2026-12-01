"use client";

import { useEffect, useRef, useState } from "react";

import {
  AmbientLight,
  BoxGeometry,
  CanvasTexture,
  DirectionalLight,
  EdgesGeometry,
  ExtrudeGeometry,
  Group,
  LineBasicMaterial,
  LineSegments,
  MathUtils,
  Mesh,
  MeshBasicMaterial,
  MeshLambertMaterial,
  PerspectiveCamera,
  Raycaster,
  RingGeometry,
  Scene,
  Shape,
  SRGBColorSpace,
  Sprite,
  SpriteMaterial,
  Vector2,
  WebGLRenderer,
  type BufferGeometry,
} from "three";
import type {
  BarsSpec,
  DonutSpec,
  HeatSpec,
  SceneSpec,
} from "@/components/three/types";

const FOV = 30;
const EDGE = "#8a8a8a";

function shade(o: number, dark: boolean) {
  const v = Math.round(dark ? 10 + o * 245 : 250 - o * 222);
  return `rgb(${v},${v},${v})`;
}


const VIEW = {
  donut: { tilt: 0.93, yaw: 0, zoom: 1.0 },
  bars: { tilt: 0.98, yaw: -0.5, zoom: 1.2 },
  heat: { tilt: 0.87, yaw: -0.42, zoom: 1.25 },
} as const;

const PITCH_MIN = 0.3; // never fully flat while dragging
const PITCH_MAX = 1.38; // never fully edge-on

function clampSpin(kind: SceneSpec["kind"], v: number) {
  // the donut can spin all the way round, wide charts stay readable
  return kind === "donut" ? v : MathUtils.clamp(v, -1, 1);
}

function clampPitch(kind: SceneSpec["kind"], v: number) {
  const base = VIEW[kind].tilt;
  return MathUtils.clamp(v, PITCH_MIN - base, PITCH_MAX - base);
}

type Disposable = { dispose(): void };
type Riser = (k: number) => void;
type Pick = { hoverKey?: string; clickable: boolean; click?: () => void };
type Seg = {
  mesh: Mesh;
  mat: MeshLambertMaterial;
  item: DonutSpec["items"][number];
  lift: number;
  goal: number;
};
type LabelEntry = {
  texture: CanvasTexture;
  material: SpriteMaterial;
  w: number;
  h: number;
};

type Callbacks = { onReady: () => void; onFlat: () => void };

class Engine {
  private readonly renderer: WebGLRenderer;
  private readonly canvas: HTMLCanvasElement;
  private readonly scene = new Scene();
  private readonly camera = new PerspectiveCamera(FOV, 1, 1, 8000);
  private readonly lift = new Group();
  private readonly tilt = new Group();
  private readonly content = new Group();
  private readonly raycaster = new Raycaster();
  private readonly ndc = new Vector2();
  private readonly edgeMat = new LineBasicMaterial({ color: EDGE });
  private readonly ro: ResizeObserver;
  private readonly reduced: boolean;

  private owned: Disposable[] = [];
  private labels = new Map<string, LabelEntry>();
  private pickables: Mesh[] = [];
  private risers: Riser[] = [];
  private segs: Seg[] = [];

  private spec: SceneSpec | null = null;
  private dark = false;
  private target: 0 | 1 = 0;
  private sig = "";
  private w = 0;
  private h = 0;

  private ease = 0; // 0 to 1, how far the 2D to 3D move has got
  private k = 0; // the same, smoothed
  private flatReported = false;
  private readyReported = false;
  private raf = 0;
  private last = 0;
  private disposed = false;

  private hoverKey: string | null = null;
  private hoverClickable = false;

  // spin/pitch: what is drawn. goal*: where the drag points.
  // v*: glide speed after letting go.
  private rot = {
    spin: 0,
    pitch: 0,
    goalSpin: 0,
    goalPitch: 0,
    vSpin: 0,
    vPitch: 0,
    down: false,
  };
  private drag = { id: -1, x: 0, y: 0, t: 0, sx: 0, sy: 0 };

  constructor(
    private readonly host: HTMLElement,
    private readonly flatRef: { current: HTMLElement | null },
    public cb: Callbacks
  ) {
    this.renderer = new WebGLRenderer({ antialias: true, alpha: true });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.renderer.setClearColor(0x000000, 0);
    this.canvas = this.renderer.domElement;
    this.canvas.style.cssText =
      "display:block;width:100%;height:100%;touch-action:pan-y;user-select:none";
    host.appendChild(this.canvas);

    this.reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;

    this.scene.add(new AmbientLight(0xffffff, 0.62 * Math.PI));
    const sun = new DirectionalLight(0xffffff, 0.45 * Math.PI);
    sun.position.set(30, 80, 40);
    this.scene.add(sun);

    this.lift.add(this.tilt);
    this.tilt.add(this.content);
    this.scene.add(this.lift);

    this.canvas.addEventListener("pointerdown", this.onDown);
    this.canvas.addEventListener("pointermove", this.onHover);
    this.canvas.addEventListener("pointerleave", this.onLeave);
    this.canvas.addEventListener("dblclick", this.onReset);

    this.ro = new ResizeObserver(() => this.resize());
    this.ro.observe(host);
    this.resize();
  }

  /* ---------- props from React ---------- */

  update(spec: SceneSpec, dark: boolean, target: 0 | 1) {
    this.spec = spec; // always the latest, so click handlers stay current
    this.dark = dark;

    const sig = this.signature(spec);
    if (sig !== this.sig) {
      this.sig = sig;
      this.build();
    }
    this.applyActive();

    if (target !== this.target) {
      this.target = target;
      this.flatReported = false;
      this.updateCursor();
    }
    this.request();
  }

  private signature(spec: SceneSpec) {
    const copy: Record<string, unknown> = { ...spec };
    delete copy.activeKey;
    return JSON.stringify([copy, this.dark, this.w]);
  }

  private resize() {
    const w = this.host.clientWidth;
    const h = this.host.clientHeight;
    if (w === this.w && h === this.h) return;
    this.w = w;
    this.h = h;
    if (!w || !h) return;
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    if (this.spec) this.update(this.spec, this.dark, this.target);
    this.request();
  }

  /* ---------- building the scene ---------- */

  private own<T extends Disposable>(x: T): T {
    this.owned.push(x);
    return x;
  }

  private clearContent(everything = false) {
    this.content.clear();
    for (const o of this.owned) o.dispose();
    this.owned = [];
    this.pickables = [];
    this.risers = [];
    this.segs = [];
    if (everything || this.labels.size > 300) {
      for (const l of this.labels.values()) {
        l.material.dispose();
        l.texture.dispose();
      }
      this.labels.clear();
    }
  }

  private build() {
    const spec = this.spec;
    if (!spec || !this.w || !this.h) return;
    this.clearContent();

    if (spec.kind === "donut") this.buildDonut(spec);
    else if (spec.kind === "bars") this.buildBars(spec);
    else this.buildHeat(spec);

    this.applyPhase();
    this.applyActive();
    this.request();
  }

  private outline(geometry: BufferGeometry) {
    const edges = this.own(new EdgesGeometry(geometry, 20));
    return new LineSegments(edges, this.edgeMat);
  }

  private pickable(mesh: Mesh, pick: Pick) {
    mesh.userData.pick = pick;
    this.pickables.push(mesh);
  }

  // Text is drawn to a small canvas and shown on a sprite
  private label(
    text: string,
    pos: [number, number, number],
    anchor: "left" | "center" | "right",
    color: string,
    size: number,
    mono = false
  ) {
    const key = `${size}|${mono}|${color}|${text}`;
    let entry = this.labels.get(key);

    if (!entry) {
      const family = mono
        ? "ui-monospace, SFMono-Regular, Menlo, monospace"
        : getComputedStyle(document.body).fontFamily || "system-ui, sans-serif";
      const font = `${size}px ${family}`;

      const probe = document.createElement("canvas").getContext("2d");
      if (!probe) return null;
      probe.font = font;

      const w = Math.ceil(probe.measureText(text).width) + 4;
      const h = Math.ceil(size * 1.4);
      const scale = Math.min(window.devicePixelRatio || 1, 2) * 2; // keep text sharp

      const canvas = document.createElement("canvas");
      canvas.width = w * scale;
      canvas.height = h * scale;
      const ctx = canvas.getContext("2d");
      if (!ctx) return null;
      ctx.scale(scale, scale);
      ctx.font = font;
      ctx.textBaseline = "middle";
      ctx.fillStyle = color;
      ctx.fillText(text, 2, h / 2);

      const texture = new CanvasTexture(canvas);
      texture.colorSpace = SRGBColorSpace;
      const material = new SpriteMaterial({
        map: texture,
        transparent: true,
        depthTest: false,
        toneMapped: false,
      });
      entry = { texture, material, w, h };
      this.labels.set(key, entry);
    }

    const sprite = new Sprite(entry.material);
    sprite.scale.set(entry.w, entry.h, 1);
    sprite.center.set(anchor === "left" ? 0 : anchor === "right" ? 1 : 0.5, 0.5);
    sprite.position.set(pos[0], pos[1], pos[2]);
    sprite.renderOrder = 10;
    return sprite;
  }

  /* Donut */
  private buildDonut(spec: DonutSpec) {
    if (spec.track) {
      const ring = this.own(new RingGeometry(spec.rInner, spec.rOuter, 96));
      const mat = this.own(
        new MeshBasicMaterial({ color: shade(0.06, this.dark) })
      );
      const mesh = new Mesh(ring, mat);
      mesh.rotation.x = -Math.PI / 2;
      mesh.position.y = -0.1;
      this.content.add(mesh);
    }

    for (const item of spec.items) {
      const a0 = Math.PI / 2 - item.start * 2 * Math.PI;
      const a1 = Math.PI / 2 - (item.start + item.len) * 2 * Math.PI;
      const shape = new Shape();
      shape.moveTo(Math.cos(a1) * spec.rOuter, Math.sin(a1) * spec.rOuter);
      shape.absarc(0, 0, spec.rOuter, a1, a0, false);
      shape.absarc(0, 0, spec.rInner, a0, a1, true);
      shape.closePath();

      const geometry = this.own(
        new ExtrudeGeometry(shape, {
          depth: 1,
          bevelEnabled: false,
          curveSegments: Math.max(8, Math.ceil(item.len * 120)),
        })
      );
      const mat = this.own(
        new MeshLambertMaterial({ color: shade(item.o, this.dark) })
      );
      const mesh = new Mesh(geometry, mat);
      mesh.rotation.x = -Math.PI / 2;
      mesh.add(this.outline(geometry));
      this.pickable(mesh, {
        hoverKey: item.key,
        clickable: !!spec.onSelect,
        click: () => (this.spec as DonutSpec).onSelect?.(item.key),
      });
      this.content.add(mesh);

      const seg: Seg = { mesh, mat, item, lift: 0, goal: 0 };
      this.segs.push(seg);
      this.risers.push((k) => {
        mesh.scale.z = Math.max(0.05, (6 + item.h * 30 + seg.lift) * k);
      });
    }
  }

  // Highlight the hovered slice (colour and a small lift) without a rebuild
  private applyActive() {
    const spec = this.spec;
    if (!spec || spec.kind !== "donut") return;
    for (const s of this.segs) {
      const isActive = spec.activeKey === s.item.key;
      const dimmed = spec.activeKey !== null && !isActive;
      s.mat.color.set(shade(dimmed ? 0.15 : s.item.o, this.dark));
      s.goal = isActive ? 6 : 0;
    }
    this.request();
  }

  /* Bars (matches the 2D list: 6rem label, bar, 6.5rem value) */
  private buildBars(spec: BarsSpec) {
    const W = this.w;
    const rows = spec.items.length;
    const pitch = 36; // 28px row + 8px gap in the 2D list
    const flatH = rows * pitch - 8;
    const labelW = 108; // 6rem + gap
    const valueW = 116; // 6.5rem + gap
    const trackW = Math.max(80, W - labelW - valueW);
    const x0 = -W / 2 + labelW;
    const ink = this.dark ? "#ffffff" : "#000000";

    spec.items.forEach((item, i) => {
      const row = new Group();
      row.position.set(0, 0, -flatH / 2 + 14 + i * pitch);

      const trackGeo = this.own(new BoxGeometry(trackW, 0.2, 12));
      const trackMat = this.own(
        new MeshBasicMaterial({ color: shade(0.06, this.dark) })
      );
      const track = new Mesh(trackGeo, trackMat);
      track.position.set(x0 + trackW / 2, -0.1, 0);
      row.add(track);

      const len = Math.max(2, item.n * trackW);
      const H = 18 + item.n * 84;
      const barGeo = this.own(new BoxGeometry(len, 1, 12));
      const barMat = this.own(
        new MeshLambertMaterial({ color: shade(item.on ? 1 : 0.22, this.dark) })
      );
      const bar = new Mesh(barGeo, barMat);
      bar.add(this.outline(barGeo));
      bar.position.x = x0 + len / 2;
      this.pickable(bar, {
        clickable: true,
        click: () => (this.spec as BarsSpec).onSelect(item.key),
      });
      row.add(bar);
      this.risers.push((k) => {
        const h = Math.max(0.05, H * k);
        bar.scale.y = h;
        bar.position.y = h / 2;
      });

      // the whole row is clickable
      const hitGeo = this.own(new BoxGeometry(W, 1, 30));
      const hitMat = this.own(
        new MeshBasicMaterial({
          transparent: true,
          opacity: 0,
          depthWrite: false,
        })
      );
      const hit = new Mesh(hitGeo, hitMat);
      hit.position.y = 0.5;
      this.pickable(hit, {
        clickable: true,
        click: () => (this.spec as BarsSpec).onSelect(item.key),
      });
      row.add(hit);

      const name = this.label(item.key, [-W / 2, 0, 0], "left", ink, 14);
      const value = this.label(
        item.valueLabel,
        [W / 2, 0, 0],
        "right",
        ink,
        12,
        true
      );
      if (name) row.add(name);
      if (value) row.add(value);

      this.content.add(row);
    });
  }

  /* Heatmap: every cell becomes a tower */
  private buildHeat(spec: HeatSpec) {
    const W = this.w;
    const labelW = 88; // 5.5rem
    const gap = 6;
    const rowH = 44;
    const cols = spec.regions.length;
    const rows = spec.categories.length;
    const colW = (W - labelW - gap * cols) / cols;
    const pitch = rowH + gap;
    const flatH = 26 + rows * rowH + (rows - 1) * gap; // header row + grid
    const top = -flatH / 2;
    const muted = this.dark ? "rgba(255,255,255,0.5)" : "rgba(0,0,0,0.5)";

    const colX = (j: number) =>
      -W / 2 + labelW + gap + j * (colW + gap) + colW / 2;
    const rowZ = (i: number) => top + 26 + rowH / 2 + i * pitch;

    spec.regions.forEach((r, j) => {
      const s = this.label(
        r,
        [colX(j), 0, top + 10],
        "center",
        muted,
        W < 560 ? 10 : 12
      );
      if (s) this.content.add(s);
    });

    spec.categories.forEach((c, i) => {
      const s = this.label(c, [-W / 2, 0, rowZ(i)], "left", muted, 12);
      if (s) this.content.add(s);
    });

    const towerGeo = this.own(new BoxGeometry(colW, 1, rowH));

    for (const cell of spec.cells) {
      const i = spec.categories.indexOf(cell.c);
      const j = spec.regions.indexOf(cell.r);
      const group = new Group();
      group.position.set(colX(j), 0, rowZ(i));

      if (cell.on) {
        const slabGeo = this.own(new BoxGeometry(colW + 8, 0.2, rowH + 8));
        const slabMat = this.own(
          new MeshBasicMaterial({ color: this.dark ? "#ffffff" : "#000000" })
        );
        const slab = new Mesh(slabGeo, slabMat);
        slab.position.y = 0.1;
        group.add(slab);
      }

      const mat = this.own(
        new MeshLambertMaterial({ color: shade(cell.n, this.dark) })
      );
      const tower = new Mesh(towerGeo, mat);
      tower.add(this.outline(towerGeo));
      this.pickable(tower, {
        clickable: true,
        click: () => (this.spec as HeatSpec).onPick(cell.r, cell.c),
      });
      group.add(tower);

      const strong = cell.n > 0.5;
      const blackText = this.dark ? strong : !strong;
      const text = this.label(
        cell.text,
        [0, 0, 0],
        "center",
        blackText ? "#000000" : "#ffffff",
        11,
        true
      );
      if (text) group.add(text);

      const H = 8 + cell.n * 64;
      this.risers.push((k) => {
        const h = Math.max(0.05, H * k);
        tower.scale.y = h;
        tower.position.y = h / 2;
        if (text) text.position.y = h;
      });

      this.content.add(group);
    }
  }

  private applyPhase() {
    for (const rise of this.risers) rise(this.k);
  }

  /* ---------- drawing ---------- */

  private request() {
    if (!this.raf && !this.disposed) {
      this.raf = requestAnimationFrame(this.frame);
    }
  }

  private frame = (now: number) => {
    this.raf = 0;
    if (this.disposed || !this.spec || !this.w || !this.h) return;

    const step = this.last ? Math.min((now - this.last) / 1000, 0.05) : 1 / 60;
    this.last = now;

    const kind = this.spec.kind;
    const cfg = VIEW[kind];
    const target = this.target;
    const r = this.rot;

    if (this.reduced) {
      this.ease = target;
    } else {
      this.ease = MathUtils.damp(this.ease, target, 6, step);
      if (Math.abs(this.ease - target) < 0.0008) this.ease = target;
    }
    const x = MathUtils.clamp(this.ease, 0, 1);
    const k = x * x * (3 - 2 * x); // smoothstep
    this.k = k;

    // After letting go, the chart glides to a stop
    if (!r.down && (r.vSpin !== 0 || r.vPitch !== 0)) {
      r.goalSpin = clampSpin(kind, r.goalSpin + r.vSpin * step);
      r.goalPitch = clampPitch(kind, r.goalPitch + r.vPitch * step);
      const decay = Math.exp(-4 * step);
      r.vSpin *= decay;
      r.vPitch *= decay;
      if (Math.abs(r.vSpin) < 0.02) r.vSpin = 0;
      if (Math.abs(r.vPitch) < 0.02) r.vPitch = 0;
    }
    r.spin = MathUtils.damp(r.spin, r.goalSpin, 14, step);
    r.pitch = MathUtils.damp(r.pitch, r.goalPitch, 14, step);
    if (Math.abs(r.spin - r.goalSpin) < 0.0004) r.spin = r.goalSpin;
    if (Math.abs(r.pitch - r.goalPitch) < 0.0004) r.pitch = r.goalPitch;

    // Back to flat: forget the drag, and tell the parent it can show the 2D chart
    const isFlat = target === 0 && k < 0.002;
    if (isFlat) {
      r.spin = r.pitch = r.goalSpin = r.goalPitch = r.vSpin = r.vPitch = 0;
    }

    // Slices ease up when hovered
    let lifting = false;
    for (const s of this.segs) {
      s.lift = MathUtils.damp(s.lift, s.goal, 10, step);
      if (Math.abs(s.lift - s.goal) < 0.01) s.lift = s.goal;
      else lifting = true;
    }

    this.applyPhase();

    // Fixed camera, straight above the chart. Narrow screens get a little
    // more room for the tilted scene.
    const narrow = kind !== "donut" && this.w < 520 ? 1.35 : 1;
    const zoom = cfg.zoom * narrow;
    const high = kind === "donut" ? 200 : this.h; // donut is in SVG units
    const D =
      (high / 2 / Math.tan(MathUtils.degToRad(FOV / 2))) * (1 + (zoom - 1) * k);
    this.camera.position.set(0, D, 0);
    this.camera.up.set(0, 0, -1);
    this.camera.lookAt(0, 0, 0);

    // While flat, keep the chart aligned with the top of the 2D version
    const flatH = this.flatRef.current?.offsetHeight ?? this.h;
    const offY = Math.max(0, (this.h - flatH) / 2);
    this.lift.position.z = -offY * (1 - k);

    this.tilt.rotation.set(
      -k * (cfg.tilt + r.pitch),
      -k * cfg.yaw + k * r.spin,
      0
    );

    this.renderer.render(this.scene, this.camera);

    if (!this.readyReported) {
      this.readyReported = true;
      this.cb.onReady();
    }
    if (isFlat && !this.flatReported) {
      this.flatReported = true;
      this.cb.onFlat();
    }

    const moving =
      this.ease !== target ||
      lifting ||
      r.down ||
      r.vSpin !== 0 ||
      r.vPitch !== 0 ||
      r.spin !== r.goalSpin ||
      r.pitch !== r.goalPitch;

    if (moving) this.request();
    else this.last = 0;
  };

  /* ---------- pointer: hover, click, drag to rotate ---------- */

  private pick(e: { clientX: number; clientY: number }): Pick | undefined {
    const rect = this.canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return undefined;
    this.ndc.set(
      ((e.clientX - rect.left) / rect.width) * 2 - 1,
      -((e.clientY - rect.top) / rect.height) * 2 + 1
    );
    this.raycaster.setFromCamera(this.ndc, this.camera);
    const hit = this.raycaster.intersectObjects(this.pickables, false)[0];
    return hit?.object.userData.pick as Pick | undefined;
  }

  private setHover(pick: Pick | undefined) {
    const key = pick?.hoverKey ?? null;
    this.hoverClickable = !!pick?.clickable;
    if (key !== this.hoverKey) {
      this.hoverKey = key;
      if (this.spec?.kind === "donut") this.spec.onHover?.(key);
    }
    this.updateCursor();
  }

  private updateCursor() {
    this.canvas.style.cursor =
      this.drag.id !== -1
        ? "grabbing"
        : this.hoverClickable
          ? "pointer"
          : this.target === 1
            ? "grab"
            : "";
  }

  private onHover = (e: PointerEvent) => {
    if (this.drag.id !== -1 || this.target !== 1) return;
    this.setHover(this.pick(e));
  };

  private onLeave = () => {
    if (this.drag.id === -1) this.setHover(undefined);
  };

  private onDown = (e: PointerEvent) => {
    const d = this.drag;
    if (this.target !== 1 || d.id !== -1) return;
    if (e.pointerType === "mouse" && e.button !== 0) return;
    d.id = e.pointerId;
    d.x = d.sx = e.clientX;
    d.y = d.sy = e.clientY;
    d.t = performance.now();
    this.rot.down = true;
    this.rot.vSpin = 0;
    this.rot.vPitch = 0;
    this.updateCursor();
    window.addEventListener("pointermove", this.onMove);
    window.addEventListener("pointerup", this.onEnd);
    window.addEventListener("pointercancel", this.onEnd);
    this.request();
  };

  private onMove = (e: PointerEvent) => {
    const d = this.drag;
    const r = this.rot;
    if (e.pointerId !== d.id || !this.spec) return;
    const kind = this.spec.kind;

    const now = performance.now();
    const dt = Math.max(1, now - d.t) / 1000;
    const dSpin = (e.clientX - d.x) * 0.008;
    // touch only spins, so the page can still scroll vertically
    const dPitch = e.pointerType === "touch" ? 0 : -(e.clientY - d.y) * 0.006;
    d.x = e.clientX;
    d.y = e.clientY;
    d.t = now;

    r.goalSpin = clampSpin(kind, r.goalSpin + dSpin);
    r.goalPitch = clampPitch(kind, r.goalPitch + dPitch);
    // remember how fast the pointer moved, for the glide
    r.vSpin = MathUtils.clamp(0.5 * r.vSpin + 0.5 * (dSpin / dt), -8, 8);
    r.vPitch = MathUtils.clamp(0.5 * r.vPitch + 0.5 * (dPitch / dt), -6, 6);
    this.request();
  };

  private onEnd = (e: PointerEvent) => {
    const d = this.drag;
    const r = this.rot;
    if (e.pointerId !== d.id) return;
    const moved = Math.hypot(e.clientX - d.sx, e.clientY - d.sy);
    d.id = -1;
    r.down = false;
    // paused before letting go: no glide
    if (performance.now() - d.t > 90) {
      r.vSpin = 0;
      r.vPitch = 0;
    }
    window.removeEventListener("pointermove", this.onMove);
    window.removeEventListener("pointerup", this.onEnd);
    window.removeEventListener("pointercancel", this.onEnd);

    // a press that barely moved is a click, not a drag
    if (e.type === "pointerup" && moved <= 5) {
      this.pick(e)?.click?.();
    }
    this.updateCursor();
    this.request();
  };

  // double-click puts the chart back to its default angle
  private onReset = () => {
    const r = this.rot;
    r.goalSpin = 0;
    r.goalPitch = 0;
    r.vSpin = 0;
    r.vPitch = 0;
    this.request();
  };

  /* ---------- clean up ---------- */

  dispose() {
    this.disposed = true;
    if (this.raf) cancelAnimationFrame(this.raf);
    this.ro.disconnect();
    this.canvas.removeEventListener("pointerdown", this.onDown);
    this.canvas.removeEventListener("pointermove", this.onHover);
    this.canvas.removeEventListener("pointerleave", this.onLeave);
    this.canvas.removeEventListener("dblclick", this.onReset);
    window.removeEventListener("pointermove", this.onMove);
    window.removeEventListener("pointerup", this.onEnd);
    window.removeEventListener("pointercancel", this.onEnd);
    this.clearContent(true);
    this.edgeMat.dispose();
    this.renderer.dispose();
    this.renderer.forceContextLoss();
    this.canvas.remove();
  }
}

export type StageProps = {
  spec: SceneSpec;
  dark: boolean;
  target: 0 | 1;
  flatRef: { current: HTMLElement | null };
  onReady: () => void;
  onFlat: () => void;
};

export default function Stage3D({
  spec,
  dark,
  target,
  flatRef,
  onReady,
  onFlat,
}: StageProps) {
  const host = useRef<HTMLDivElement>(null);
  const engine = useRef<Engine | null>(null);
  const [failure, setFailure] = useState<Error | null>(null);

  // Lets View3D's error boundary show the 2D chart if WebGL isn't available
  if (failure) throw failure;

  useEffect(() => {
    const el = host.current;
    if (!el) return undefined;
    try {
      const e = new Engine(el, flatRef, { onReady, onFlat });
      engine.current = e;
      return () => {
        e.dispose();
        engine.current = null;
      };
    } catch (err) {
      setFailure(err instanceof Error ? err : new Error(String(err)));
      return undefined;
    }
    // created once; later changes are pushed in by the effect below
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const e = engine.current;
    if (!e) return;
    e.cb = { onReady, onFlat };
    e.update(spec, dark, target);
  });

  return <div ref={host} className="h-full w-full" />;
}