import * as THREE from "three";
import {
  registerRenderBackend,
  type RenderBackend,
  type RenderBackendFrame,
  type RenderBackendProgress,
} from "./render-backend";
import { isViewOffsetCamera } from "./view-offset-camera";

/**
 * Progressive studio path-tracing backend for `ModelViewer3D`.
 *
 * When an external GPU BVH path-tracer factory (for example an optional
 * `three-gpu-pathtracer` or WebGPU add-on) is registered via
 * `registerExternalPathTracerFactory`, `StudioPathTracerBackend` delegates to
 * it transparently. Otherwise it runs a zero-dependency progressive Monte-Carlo
 * studio accumulator combining:
 * - Sub-pixel Halton (2, 3) camera frustum jitter for temporal anti-aliasing
 * - Stochastic solar-disk Halton (5, 7) penumbra jitter on the primary sun light
 * - Stochastic subtle Halton (11, 13) IBL environment rotation jitter
 * - Linear ping-pong `WebGLRenderTarget` accumulation (`mix(prev, curr, 1 / N)`)
 */

const MIN_TARGET_SAMPLES = 1;
const MAX_TARGET_SAMPLES = 256;
const DEFAULT_TARGET_SAMPLES = 64;
const DEFAULT_SUN_DISK_RADIUS_RAD = 0.014; // ~0.8 deg solar penumbra spread
const DEFAULT_ENV_ROTATION_JITTER_RAD = 0.018; // ~1.0 deg indirect IBL jitter
const DEFAULT_SUBPIXEL_JITTER_SCALE = 1.0;

/** Configuration options for `StudioPathTracerBackend`. */
export interface StudioPathTracerOptions {
  /** Target progressive sample count (clamped to `1..256`, default `64`). */
  readonly targetSamples?: number;
  /** Angular radius in radians for stochastic solar disk soft-shadow jitter. */
  readonly sunDiskRadiusRad?: number;
  /** Maximum Y-axis IBL environment rotation jitter in radians. */
  readonly envRotationJitterRad?: number;
  /** Sub-pixel camera jitter scale in device pixels (default `1.0`). */
  readonly subpixelJitterScale?: number;
}

/**
 * Optional external GPU BVH path-tracer factory. Registering one causes every
 * newly constructed `StudioPathTracerBackend` to delegate transparently to the
 * external implementation while keeping `"viewer.pathtracer"` as the canonical id.
 */
export type ExternalPathTracerFactory = (
  renderer: THREE.WebGLRenderer,
  scene: THREE.Scene,
  options?: StudioPathTracerOptions,
) => RenderBackend;

let registeredExternalFactory: ExternalPathTracerFactory | null = null;

/**
 * Register or clear an external GPU path-tracer factory used by
 * `StudioPathTracerBackend`. Pass `null` to restore the built-in progressive
 * studio accumulator.
 */
export function registerExternalPathTracerFactory(
  factory: ExternalPathTracerFactory | null,
): void {
  registeredExternalFactory = factory;
}

/**
 * Low-discrepancy Halton radical-inverse sequence in `(0, 1)` for `index >= 1`
 * and integer `base >= 2`. Returns `0` for non-positive indices or bases `< 2`.
 */
export function haltonSequence(index: number, base: number): number {
  const b = Math.floor(base);
  let i = Math.floor(index);
  if (!Number.isFinite(i) || !Number.isFinite(b) || i <= 0 || b < 2) return 0;
  let f = 1;
  let r = 0;
  while (i > 0) {
    f /= b;
    r += f * (i % b);
    i = Math.floor(i / b);
  }
  return r;
}

function clampTargetSamples(n: number): number {
  if (!Number.isFinite(n)) return DEFAULT_TARGET_SAMPLES;
  return Math.max(MIN_TARGET_SAMPLES, Math.min(MAX_TARGET_SAMPLES, Math.round(n)));
}

function isWebGL2Renderer(renderer: THREE.WebGLRenderer): boolean {
  try {
    return Boolean(renderer.capabilities && renderer.capabilities.isWebGL2);
  } catch {
    return false;
  }
}

interface TargetSamplesConfigurable {
  setTargetSamples(samples: number): void;
}

function hasSetTargetSamples(backend: RenderBackend): backend is RenderBackend & TargetSamplesConfigurable {
  return "setTargetSamples" in backend && typeof backend.setTargetSamples === "function";
}

function findPrimaryDirectionalLight(scene: THREE.Scene): THREE.DirectionalLight | null {
  let shadowSun: THREE.DirectionalLight | null = null;
  let fallbackSun: THREE.DirectionalLight | null = null;
  scene.traverse((obj) => {
    if (shadowSun) return;
    if (obj instanceof THREE.DirectionalLight && obj.intensity > 0) {
      if (obj.castShadow) {
        shadowSun = obj;
      } else if (!fallbackSun) {
        fallbackSun = obj;
      }
    }
  });
  return shadowSun ?? fallbackSun;
}

function hasEnvironmentRotation(scene: THREE.Scene): boolean {
  return scene.environmentRotation instanceof THREE.Euler;
}

const QUAD_VERTEX_SHADER = /* glsl */ `
  varying vec2 vUv;
  void main() {
    vUv = uv;
    gl_Position = vec4(position.xy, 0.0, 1.0);
  }
`;

const ACCUM_FRAGMENT_SHADER = /* glsl */ `
  uniform sampler2D tPrev;
  uniform sampler2D tCurrent;
  uniform float uWeight;
  varying vec2 vUv;
  void main() {
    vec4 prevCol = texture2D(tPrev, vUv);
    vec4 currCol = texture2D(tCurrent, vUv);
    gl_FragColor = mix(prevCol, currCol, uWeight);
  }
`;

const BLIT_DISPLAY_FRAGMENT_SHADER = /* glsl */ `
  uniform sampler2D tDiffuse;
  varying vec2 vUv;
  void main() {
    gl_FragColor = texture2D(tDiffuse, vUv);
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
  }
`;

const BLIT_LINEAR_FRAGMENT_SHADER = /* glsl */ `
  uniform sampler2D tDiffuse;
  varying vec2 vUv;
  void main() {
    gl_FragColor = texture2D(tDiffuse, vUv);
  }
`;

/** The buffers and full-screen passes the built-in accumulator draws with. */
interface PathTracerTargets {
  readonly sampleTarget: THREE.WebGLRenderTarget;
  /** The newest accumulated result; `accumB` takes the next one, then they swap. */
  accumA: THREE.WebGLRenderTarget;
  accumB: THREE.WebGLRenderTarget;
  readonly quadCamera: THREE.OrthographicCamera;
  readonly accumMaterial: THREE.ShaderMaterial;
  readonly accumScene: THREE.Scene;
  readonly blitDisplayMaterial: THREE.ShaderMaterial;
  readonly blitLinearMaterial: THREE.ShaderMaterial;
  readonly blitMesh: THREE.Mesh;
  readonly blitScene: THREE.Scene;
}

/**
 * Progressive Monte-Carlo studio path-tracer backend (`id = "viewer.pathtracer"`).
 * Delegates transparently to any factory registered via
 * `registerExternalPathTracerFactory`, or executes the built-in Halton-jittered
 * linear ping-pong accumulator with automatic GPU resource cleanup.
 */
export class StudioPathTracerBackend implements RenderBackend {
  readonly id = "viewer.pathtracer";
  readonly label = "Studio Path Tracer";
  readonly progressive = true;

  private readonly delegate: RenderBackend | null;
  private readonly sunDiskRadiusRad: number;
  private readonly envRotationJitterRad: number;
  private readonly subpixelJitterScale: number;

  private targets: PathTracerTargets | null = null;
  /** Everything in `targets` that holds GPU memory, listed as it is made so a failed setup is released too. */
  private readonly owned: { dispose(): void }[] = [];

  private width = 1;
  private height = 1;
  private pixelRatio = 1;
  private samples = 0;
  private targetSamples: number;
  private fallbackMode = false;
  private disposed = false;

  // Scratch vectors/eulers reused per frame to avoid GC churn and guarantee exact restore
  private readonly savedSunPos = new THREE.Vector3();
  private readonly sunDir = new THREE.Vector3();
  private readonly sunRefAxis = new THREE.Vector3();
  private readonly sunTangentA = new THREE.Vector3();
  private readonly sunTangentB = new THREE.Vector3();
  private readonly jitteredSunPos = new THREE.Vector3();
  private readonly savedEnvRot = new THREE.Euler();

  constructor(
    renderer: THREE.WebGLRenderer,
    scene: THREE.Scene,
    options?: StudioPathTracerOptions,
  ) {
    this.targetSamples = clampTargetSamples(options?.targetSamples ?? DEFAULT_TARGET_SAMPLES);
    this.sunDiskRadiusRad =
      options?.sunDiskRadiusRad !== undefined &&
      Number.isFinite(options.sunDiskRadiusRad) &&
      options.sunDiskRadiusRad >= 0
        ? options.sunDiskRadiusRad
        : DEFAULT_SUN_DISK_RADIUS_RAD;
    this.envRotationJitterRad =
      options?.envRotationJitterRad !== undefined &&
      Number.isFinite(options.envRotationJitterRad) &&
      options.envRotationJitterRad >= 0
        ? options.envRotationJitterRad
        : DEFAULT_ENV_ROTATION_JITTER_RAD;
    this.subpixelJitterScale =
      options?.subpixelJitterScale !== undefined &&
      Number.isFinite(options.subpixelJitterScale) &&
      options.subpixelJitterScale >= 0
        ? options.subpixelJitterScale
        : DEFAULT_SUBPIXEL_JITTER_SCALE;

    this.delegate = registeredExternalFactory
      ? registeredExternalFactory(renderer, scene, options)
      : null;

    if (this.delegate && hasSetTargetSamples(this.delegate)) {
      this.delegate.setTargetSamples(this.targetSamples);
    }
  }

  /** Set the progressive convergence target sample count (clamped `1..256`). */
  setTargetSamples(n: number): void {
    const clamped = clampTargetSamples(n);
    this.targetSamples = clamped;
    if (this.delegate && hasSetTargetSamples(this.delegate)) {
      this.delegate.setTargetSamples(clamped);
    }
  }

  /** Resize internal accumulation targets and reset accumulated samples. */
  resize(width: number, height: number, pixelRatio: number): void {
    if (this.disposed) return;
    if (this.delegate) {
      this.delegate.resize(width, height, pixelRatio);
      return;
    }
    const w = Math.max(1, Math.floor(width));
    const h = Math.max(1, Math.floor(height));
    const pr = Math.max(0.5, Number.isFinite(pixelRatio) && pixelRatio > 0 ? pixelRatio : 1);
    this.width = w;
    this.height = h;
    this.pixelRatio = pr;
    const pw = Math.max(1, Math.floor(w * pr));
    const ph = Math.max(1, Math.floor(h * pr));
    this.targets?.sampleTarget.setSize(pw, ph);
    this.targets?.accumA.setSize(pw, ph);
    this.targets?.accumB.setSize(pw, ph);
    this.resetAccumulation();
  }

  /** Discard accumulated samples so the next frame starts fresh at sample 1. */
  resetAccumulation(): void {
    if (this.delegate) {
      this.delegate.resetAccumulation();
      return;
    }
    this.samples = 0;
  }

  /** Report current progressive refinement status. */
  progress(): RenderBackendProgress {
    if (this.delegate) {
      return this.delegate.progress();
    }
    return {
      samples: this.samples,
      targetSamples: this.targetSamples,
      converged: this.samples >= this.targetSamples,
    };
  }

  private ensureTargets(
    renderer: THREE.WebGLRenderer,
    width: number,
    height: number,
    pixelRatio: number,
  ): PathTracerTargets | null {
    if (this.fallbackMode || this.disposed) return null;

    const w = Math.max(1, Math.floor(width));
    const h = Math.max(1, Math.floor(height));
    const pr = Math.max(0.5, Number.isFinite(pixelRatio) && pixelRatio > 0 ? pixelRatio : 1);
    const pw = Math.max(1, Math.floor(w * pr));
    const ph = Math.max(1, Math.floor(h * pr));

    if (!this.targets) {
      try {
        this.targets = this.createTargets(renderer, pw, ph);
        this.width = w;
        this.height = h;
        this.pixelRatio = pr;
      } catch {
        this.disposeInternalResources();
        this.fallbackMode = true;
        return null;
      }
    } else if (w !== this.width || h !== this.height || pr !== this.pixelRatio) {
      this.resize(w, h, pr);
    }

    return this.targets;
  }

  private own<T extends { dispose(): void }>(resource: T): T {
    this.owned.push(resource);
    return resource;
  }

  private createTargets(renderer: THREE.WebGLRenderer, pw: number, ph: number): PathTracerTargets {
    const bufferType: THREE.TextureDataType = isWebGL2Renderer(renderer)
      ? THREE.HalfFloatType
      : THREE.UnsignedByteType;

    const sampleOpts: THREE.RenderTargetOptions = {
      type: bufferType,
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      depthBuffer: true,
      stencilBuffer: false,
    };
    const accumOpts: THREE.RenderTargetOptions = {
      type: bufferType,
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      depthBuffer: false,
      stencilBuffer: false,
    };

    const sampleTarget = this.own(new THREE.WebGLRenderTarget(pw, ph, sampleOpts));
    const accumA = this.own(new THREE.WebGLRenderTarget(pw, ph, accumOpts));
    const accumB = this.own(new THREE.WebGLRenderTarget(pw, ph, accumOpts));

    const quadGeometry = this.own(new THREE.PlaneGeometry(2, 2));
    const quadCamera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);

    const accumMaterial = this.own(new THREE.ShaderMaterial({
      uniforms: {
        tPrev: { value: null },
        tCurrent: { value: null },
        uWeight: { value: 1.0 },
      },
      vertexShader: QUAD_VERTEX_SHADER,
      fragmentShader: ACCUM_FRAGMENT_SHADER,
      depthTest: false,
      depthWrite: false,
      toneMapped: false,
    }));
    const accumMesh = new THREE.Mesh(quadGeometry, accumMaterial);
    accumMesh.frustumCulled = false;
    const accumScene = new THREE.Scene();
    accumScene.add(accumMesh);

    const blitDisplayMaterial = this.own(new THREE.ShaderMaterial({
      uniforms: {
        tDiffuse: { value: null },
      },
      vertexShader: QUAD_VERTEX_SHADER,
      fragmentShader: BLIT_DISPLAY_FRAGMENT_SHADER,
      depthTest: false,
      depthWrite: false,
      toneMapped: true,
    }));
    const blitLinearMaterial = this.own(new THREE.ShaderMaterial({
      uniforms: {
        tDiffuse: { value: null },
      },
      vertexShader: QUAD_VERTEX_SHADER,
      fragmentShader: BLIT_LINEAR_FRAGMENT_SHADER,
      depthTest: false,
      depthWrite: false,
      toneMapped: false,
    }));
    const blitMesh = new THREE.Mesh(quadGeometry, blitDisplayMaterial);
    blitMesh.frustumCulled = false;
    const blitScene = new THREE.Scene();
    blitScene.add(blitMesh);

    return { sampleTarget, accumA, accumB, quadCamera, accumMaterial, accumScene, blitDisplayMaterial, blitLinearMaterial, blitMesh, blitScene };
  }

  private blitAccumulated(
    targets: PathTracerTargets,
    renderer: THREE.WebGLRenderer,
    target: THREE.WebGLRenderTarget | null,
    texture: THREE.Texture,
  ): void {
    const mat = target === null ? targets.blitDisplayMaterial : targets.blitLinearMaterial;
    const uDiffuse = mat.uniforms["tDiffuse"];
    if (uDiffuse) uDiffuse.value = texture;
    targets.blitMesh.material = mat;
    renderer.setRenderTarget(target);
    renderer.render(targets.blitScene, targets.quadCamera);
  }

  private applySunDiskJitter(sun: THREE.DirectionalLight, sampleIndex: number): boolean {
    if (this.sunDiskRadiusRad <= 0 || this.targetSamples <= 1) return false;
    this.savedSunPos.copy(sun.position);
    const radius = this.savedSunPos.length();
    if (!Number.isFinite(radius) || radius <= 1e-3) return false;

    this.sunDir.copy(this.savedSunPos).divideScalar(radius);
    if (Math.abs(this.sunDir.y) < 0.95) {
      this.sunRefAxis.set(0, 1, 0);
    } else {
      this.sunRefAxis.set(1, 0, 0);
    }
    this.sunTangentA.crossVectors(this.sunDir, this.sunRefAxis).normalize();
    this.sunTangentB.crossVectors(this.sunDir, this.sunTangentA).normalize();

    const u1 = haltonSequence(sampleIndex, 5);
    const u2 = haltonSequence(sampleIndex, 7);
    const diskR = Math.sqrt(u1) * this.sunDiskRadiusRad;
    const diskTheta = u2 * Math.PI * 2;
    const dx = Math.cos(diskTheta) * diskR * radius;
    const dy = Math.sin(diskTheta) * diskR * radius;

    this.jitteredSunPos
      .copy(this.savedSunPos)
      .addScaledVector(this.sunTangentA, dx)
      .addScaledVector(this.sunTangentB, dy)
      .normalize()
      .multiplyScalar(radius);

    sun.position.copy(this.jitteredSunPos);
    sun.updateMatrixWorld();
    return true;
  }

  private applyEnvironmentRotationJitter(scene: THREE.Scene, sampleIndex: number): boolean {
    if (this.envRotationJitterRad <= 0 || this.targetSamples <= 1) return false;
    if (!hasEnvironmentRotation(scene)) return false;

    this.savedEnvRot.copy(scene.environmentRotation);
    const rotY = (haltonSequence(sampleIndex, 11) - 0.5) * 2 * this.envRotationJitterRad;
    const rotX = (haltonSequence(sampleIndex, 13) - 0.5) * 0.5 * this.envRotationJitterRad;
    scene.environmentRotation.set(
      this.savedEnvRot.x + rotX,
      this.savedEnvRot.y + rotY,
      this.savedEnvRot.z,
      this.savedEnvRot.order,
    );
    return true;
  }

  /** Render one progressive path-traced sample and composite the accumulated buffer. */
  render(frame: RenderBackendFrame): boolean {
    if (this.disposed) return false;
    if (this.delegate) {
      return this.delegate.render(frame);
    }

    if (frame.dirty) {
      this.resetAccumulation();
    }

    const targets = this.ensureTargets(frame.renderer, frame.width, frame.height, frame.pixelRatio);
    if (!targets) {
      frame.renderer.render(frame.scene, frame.camera);
      this.samples = this.targetSamples;
      return true;
    }

    const { sampleTarget, accumA, accumB, accumMaterial: accumMat, accumScene, quadCamera } = targets;
    const prevTarget = frame.renderer.getRenderTarget();

    // Already converged: re-blit accumulated buffer directly without re-rendering scene.
    if (this.samples >= this.targetSamples) {
      this.blitAccumulated(targets, frame.renderer, prevTarget, accumA.texture);
      return true;
    }

    const sampleIndex = this.samples + 1;
    const pr = Math.max(0.5, Number.isFinite(frame.pixelRatio) && frame.pixelRatio > 0 ? frame.pixelRatio : 1);
    const fullW = Math.max(1, Math.floor(frame.width * pr));
    const fullH = Math.max(1, Math.floor(frame.height * pr));

    const canJitterCam =
      this.targetSamples > 1 && this.subpixelJitterScale > 0 && isViewOffsetCamera(frame.camera);
    const sun = findPrimaryDirectionalLight(frame.scene);

    let camJittered = false;
    let sunJittered = false;
    let envJittered = false;

    try {
      if (canJitterCam) {
        const jx = (haltonSequence(sampleIndex, 2) - 0.5) * this.subpixelJitterScale;
        const jy = (haltonSequence(sampleIndex, 3) - 0.5) * this.subpixelJitterScale;
        frame.camera.setViewOffset(fullW, fullH, jx, jy, fullW, fullH);
        camJittered = true;
      }
      if (sun) {
        sunJittered = this.applySunDiskJitter(sun, sampleIndex);
      }
      envJittered = this.applyEnvironmentRotationJitter(frame.scene, sampleIndex);

      frame.renderer.setRenderTarget(sampleTarget);
      frame.renderer.render(frame.scene, frame.camera);
    } finally {
      if (camJittered && isViewOffsetCamera(frame.camera)) {
        frame.camera.clearViewOffset();
      }
      if (sun && sunJittered) {
        sun.position.copy(this.savedSunPos);
        sun.updateMatrixWorld();
      }
      if (envJittered && hasEnvironmentRotation(frame.scene)) {
        frame.scene.environmentRotation.copy(this.savedEnvRot);
      }
    }

    try {
      const weight = 1 / sampleIndex;
      const uPrev = accumMat.uniforms["tPrev"];
      const uCurr = accumMat.uniforms["tCurrent"];
      const uWeight = accumMat.uniforms["uWeight"];
      if (uPrev) uPrev.value = accumA.texture;
      if (uCurr) uCurr.value = sampleTarget.texture;
      if (uWeight) uWeight.value = weight;

      frame.renderer.setRenderTarget(accumB);
      frame.renderer.render(accumScene, quadCamera);

      // Swap ping-pong buffers so `targets.accumA` always holds the newest accumulated result.
      targets.accumA = accumB;
      targets.accumB = accumA;
      this.samples = sampleIndex;

      this.blitAccumulated(targets, frame.renderer, prevTarget, targets.accumA.texture);
      return true;
    } catch {
      frame.renderer.setRenderTarget(prevTarget);
      this.disposeInternalResources();
      this.fallbackMode = true;
      frame.renderer.render(frame.scene, frame.camera);
      this.samples = this.targetSamples;
      return true;
    }
  }

  private disposeInternalResources(): void {
    for (const resource of this.owned) resource.dispose();
    this.owned.length = 0;
    this.targets = null;
  }

  /** Release all GPU render targets, geometries, materials, or delegated resources. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.delegate) {
      this.delegate.dispose();
      return;
    }
    this.disposeInternalResources();
  }
}

// Register the studio path-tracer backend in the shared viewer backend registry.
registerRenderBackend(
  "viewer.pathtracer",
  (renderer, scene) => new StudioPathTracerBackend(renderer, scene),
);
