import { useEffect, useRef, useState, type JSX, type PointerEvent as ReactPointerEvent } from "react";
import * as THREE from "three";
import {
  BotAvatar,
  CELESTIAL_ARCHETYPES,
  ROLE_META,
  type BotRoleKind,
  type CelestialAvatarStatus,
  type CelestialBodyKind,
} from "./BotAvatars";

/* --------------------------------------------------------------------------
 * CelestialHeroStage - on-demand Three.js studio stage for a celestial bot
 *
 * Lazy-loaded only when an operator opens a 3D preview (0% idle GPU). The scene
 * is built once per role; a status change mutates the existing materials and
 * lights through a ref, so working -> waiting -> done never rebuilds a renderer
 * and never resets the pose.
 *
 * Visual Calm: idle and prefers-reduced-motion render one crisp static frame.
 * Only working and waiting advance the rig.
 *
 * Studio hardware: warm key + cool-neutral fill + role-accent rim, a procedural
 * micro-bump on the body, an additive Fresnel rim shell instead of a post pass,
 * and one role-specific piece of orbital precision hardware.
 * ------------------------------------------------------------------------ */

export interface CelestialHeroStageProps {
  role: BotRoleKind;
  status?: CelestialAvatarStatus;
  botName?: string;
  height?: number;
}

/* --------------------------------------------------------------------------
 * WebGL budget. Two stages can legitimately be open at once (the BotsTab 3D
 * drawer and the BotSpawnModal preview), so the page keeps at most two live
 * contexts: a third mount evicts the least recently touched stage, which drops
 * to its SVG avatar instead of exhausting the browser context limit.
 * ------------------------------------------------------------------------ */

const MAX_LIVE_STAGES = 2;
const liveStages = new Map<number, () => void>();
let stageSeq = 0;

function acquireStageSlot(evict: () => void): number {
  while (liveStages.size >= MAX_LIVE_STAGES) {
    const oldest = liveStages.entries().next();
    if (oldest.done) break;
    const [oldestId, oldestDispose] = oldest.value;
    liveStages.delete(oldestId);
    try {
      oldestDispose();
    } catch {
      // the evicted stage owns its own teardown
    }
  }
  stageSeq += 1;
  liveStages.set(stageSeq, evict);
  return stageSeq;
}

function touchStageSlot(id: number): void {
  const evict = liveStages.get(id);
  if (!evict) return;
  liveStages.delete(id);
  liveStages.set(id, evict);
}

function releaseStageSlot(id: number): void {
  liveStages.delete(id);
}

function shouldAnimate(status: CelestialAvatarStatus, reducedMotion: boolean): boolean {
  if (reducedMotion) return false;
  return status === "working" || status === "waiting";
}

function usePrefersReducedMotion(): boolean {
  const [reduced, setReduced] = useState(false);
  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const query = window.matchMedia("(prefers-reduced-motion: reduce)");
    setReduced(query.matches);
    const onChange = (event: MediaQueryListEvent) => setReduced(event.matches);
    query.addEventListener("change", onChange);
    return () => query.removeEventListener("change", onChange);
  }, []);
  return reduced;
}

/* Warm-only procedural surface maps. Every stop stays on the ember, amber,
 * emerald, ice or titanium axis; no sky, navy or slate ramp reaches the GPU. */
function createProceduralSurfaceTexture(body: CelestialBodyKind): THREE.CanvasTexture | null {
  if (typeof document === "undefined") return null;
  const canvas = document.createElement("canvas");
  canvas.width = 256;
  canvas.height = 128;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;

  const w = canvas.width;
  const h = canvas.height;

  if (body === "sun") {
    const g = ctx.createLinearGradient(0, 0, 0, h);
    g.addColorStop(0, "#fef08a");
    g.addColorStop(0.5, "#f59e0b");
    g.addColorStop(1, "#c2410c");
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, w, h);
    for (let i = 0; i < 42; i++) {
      const x = (i * 53) % w;
      const y = (i * 29) % h;
      ctx.fillStyle = i % 2 === 0 ? "rgba(255,251,210,0.34)" : "rgba(180,50,10,0.26)";
      ctx.beginPath();
      ctx.ellipse(x, y, 16 + (i % 12), 7 + (i % 6), 0, 0, Math.PI * 2);
      ctx.fill();
    }
  } else if (body === "earth") {
    const g = ctx.createLinearGradient(0, 0, 0, h);
    g.addColorStop(0, "#48C6DE");
    g.addColorStop(0.5, "#1A5C74");
    g.addColorStop(1, "#08202B");
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, w, h);
    ctx.fillStyle = "#2E9E6B";
    ctx.beginPath();
    ctx.ellipse(68, 56, 32, 22, 0.2, 0, Math.PI * 2);
    ctx.ellipse(174, 52, 40, 26, -0.3, 0, Math.PI * 2);
    ctx.ellipse(122, 92, 26, 14, 0.1, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = "#3BB87C";
    ctx.beginPath();
    ctx.ellipse(206, 88, 22, 13, 0.4, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = "rgba(255,252,246,0.42)";
    ctx.fillRect(0, 0, w, 11);
    ctx.fillRect(0, h - 10, w, 10);
    for (let i = 0; i < 14; i++) {
      ctx.beginPath();
      ctx.ellipse((i * 37) % w, 24 + ((i * 19) % 80), 26, 4.5, 0, 0, Math.PI * 2);
      ctx.fill();
    }
  } else if (body === "mars") {
    const g = ctx.createLinearGradient(0, 0, 0, h);
    g.addColorStop(0, "#fb923c");
    g.addColorStop(0.5, "#c2410c");
    g.addColorStop(1, "#7c2d12");
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, w, h);
    ctx.fillStyle = "rgba(255,250,242,0.58)";
    ctx.fillRect(0, 0, w, 9);
    ctx.fillStyle = "rgba(67,20,7,0.45)";
    ctx.fillRect(36, 62, 130, 8);
    for (let i = 0; i < 24; i++) {
      ctx.beginPath();
      ctx.arc((i * 47) % w, 22 + ((i * 31) % 90), 5 + (i % 7), 0, Math.PI * 2);
      ctx.fill();
    }
  } else if (body === "jupiter") {
    const bands = ["#f5e1c0", "#c97e4a", "#e8c49b", "#9a4420", "#f4dfc2", "#8a4224", "#e2be94"];
    const bandH = h / bands.length;
    bands.forEach((c, idx) => {
      ctx.fillStyle = c;
      ctx.fillRect(0, idx * bandH, w, bandH + 1);
    });
    ctx.fillStyle = "#c2410c";
    ctx.beginPath();
    ctx.ellipse(158, 76, 22, 11, 0, 0, Math.PI * 2);
    ctx.fill();
  } else if (body === "saturn") {
    const bands = ["#fef3c7", "#d4b47c", "#f3dfa2", "#a5834b", "#e8cf91", "#8d6d3b"];
    const bandH = h / bands.length;
    bands.forEach((c, idx) => {
      ctx.fillStyle = c;
      ctx.fillRect(0, idx * bandH, w, bandH + 1);
    });
  } else if (body === "meteorite") {
    ctx.fillStyle = "#171513";
    ctx.fillRect(0, 0, w, h);
    ctx.strokeStyle = "#E0453A";
    ctx.lineWidth = 3;
    for (let i = 0; i < 9; i++) {
      ctx.beginPath();
      ctx.moveTo((i * 31) % w, 8);
      ctx.lineTo((i * 43 + 25) % w, 64);
      ctx.lineTo((i * 59 + 12) % w, 120);
      ctx.stroke();
    }
  } else {
    // Moon
    ctx.fillStyle = "#C9C4BD";
    ctx.fillRect(0, 0, w, h);
    for (let i = 0; i < 30; i++) {
      ctx.fillStyle = i % 2 === 0 ? "rgba(58,52,46,0.34)" : "rgba(168,162,154,0.25)";
      ctx.beginPath();
      ctx.arc((i * 41) % w, 14 + ((i * 23) % 100), 4 + (i % 9), 0, Math.PI * 2);
      ctx.fill();
    }
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.needsUpdate = true;
  return tex;
}

/* A 128px dead-flat grey tile is not what makes a planet read as a machined
 * body; the micro-bump is. Deterministic so every mount looks identical. */
function createMicroBumpTexture(): THREE.CanvasTexture | null {
  if (typeof document === "undefined") return null;
  const size = 128;
  const canvas = document.createElement("canvas");
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;

  const image = ctx.createImageData(size, size);
  let seed = 0x9e3779b9;
  for (let i = 0; i < size * size; i += 1) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    const value = 118 + ((seed >>> 16) % 21);
    image.data[i * 4] = value;
    image.data[i * 4 + 1] = value;
    image.data[i * 4 + 2] = value;
    image.data[i * 4 + 3] = 255;
  }
  ctx.putImageData(image, 0, 0);

  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(4, 2);
  return tex;
}

/* Without an environment a metalness of 0.9 renders as black plastic. A 64x32
 * warm equirect gradient costs one texture upload and gives every brushed part
 * a warm studio sheen with a cool-neutral counter light. */
function createStudioEnvironment(): THREE.CanvasTexture | null {
  if (typeof document === "undefined") return null;
  const canvas = document.createElement("canvas");
  canvas.width = 64;
  canvas.height = 32;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;

  const g = ctx.createLinearGradient(0, 0, 0, canvas.height);
  g.addColorStop(0, "#FFF1E0");
  g.addColorStop(0.42, "#6E6862");
  g.addColorStop(0.62, "#332F2B");
  g.addColorStop(1, "#14100E");
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.fillStyle = "rgba(255, 233, 210, 0.85)";
  ctx.fillRect(6, 2, 18, 7);
  ctx.fillStyle = "rgba(217, 210, 199, 0.55)";
  ctx.fillRect(40, 6, 16, 6);

  const tex = new THREE.CanvasTexture(canvas);
  tex.mapping = THREE.EquirectangularReflectionMapping;
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.needsUpdate = true;
  return tex;
}

const FRESNEL_VERTEX = `
varying vec3 vNormalView;
varying vec3 vViewDir;
void main() {
  vec4 viewPosition = modelViewMatrix * vec4(position, 1.0);
  vNormalView = normalize(normalMatrix * normal);
  vViewDir = normalize(-viewPosition.xyz);
  gl_Position = projectionMatrix * viewPosition;
}
`;

const FRESNEL_FRAGMENT = `
uniform vec3 uColor;
uniform float uPower;
uniform float uGain;
varying vec3 vNormalView;
varying vec3 vViewDir;
void main() {
  float rim = pow(1.0 - abs(dot(vNormalView, vViewDir)), uPower);
  gl_FragColor = vec4(uColor, rim * uGain);
}
`;

interface StageTone {
  visorColor: string;
  visorIntensity: number;
  eyeColor: string;
  rimColor: string;
  rimIntensity: number;
  glowIntensity: number;
  motionRate: number;
}

interface OrbitNode {
  pivot: THREE.Group;
  speed: number;
  phase: number;
}

export function CelestialHeroStage({
  role,
  status = "idle",
  botName,
  height = 176,
}: CelestialHeroStageProps): JSX.Element {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const runtimeRef = useRef<{
    setStatus: (next: CelestialAvatarStatus) => void;
    setMotion: (next: boolean) => void;
    requestFrame: () => void;
  } | null>(null);
  const dragRef = useRef<{ active: boolean; lastX: number; lastY: number; rotY: number; rotX: number }>({
    active: false,
    lastX: 0,
    lastY: 0,
    rotY: 0.25,
    rotX: 0.14,
  });
  const [webglFailed, setWebglFailed] = useState(false);

  const statusRef = useRef(status);
  statusRef.current = status;
  const reducedMotion = usePrefersReducedMotion();
  const reducedMotionRef = useRef(reducedMotion);
  reducedMotionRef.current = reducedMotion;

  const meta = ROLE_META[role];
  const archetype = CELESTIAL_ARCHETYPES[role];

  // Build effect: renderer, scene, studio rig and every resource. Status and
  // motion are deliberately absent from these dependencies.
  useEffect(() => {
    const container = hostRef.current;
    if (!container) return;

    let disposeRuntime: () => void = () => {};
    const slotId = acquireStageSlot(() => disposeRuntime());

    let renderer: THREE.WebGLRenderer | null = null;
    try {
      renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, powerPreference: "low-power" });
    } catch {
      releaseStageSlot(slotId);
      setWebglFailed(true);
      return;
    }
    const gl: THREE.WebGLRenderer = renderer;

    const width = Math.max(180, container.clientWidth || 260);
    gl.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    gl.setSize(width, height);
    gl.toneMapping = THREE.ACESFilmicToneMapping;
    gl.toneMappingExposure = 1.04;

    const canvasEl = gl.domElement;
    canvasEl.className = "celestial-hero-canvas";
    container.appendChild(canvasEl);

    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(34, width / height, 0.1, 100);
    camera.position.set(0, 0.22, 4.2);
    camera.lookAt(0, 0, 0);

    const disposables: Array<{ dispose: () => void }> = [];
    const track = <T extends { dispose: () => void }>(item: T): T => {
      disposables.push(item);
      return item;
    };

    const accent = new THREE.Color(archetype.visorGlow);
    const rimAccent = new THREE.Color(archetype.rimColor);

    const environment = createStudioEnvironment();
    if (environment) {
      scene.environment = track(environment);
      scene.environmentIntensity = 0.6;
    }

    // ---- three-point studio rig: warm key, cool-neutral fill, accent rim ----
    const hemisphere = new THREE.HemisphereLight(0xffe9d2, 0x14100e, 0.55);
    const keyLight = new THREE.DirectionalLight(0xfff1e0, 1.55);
    keyLight.position.set(3.2, 2.8, 4.2);
    const fillLight = new THREE.DirectionalLight(0xd9d2c7, 0.4);
    fillLight.position.set(-3.4, 1.2, 2.0);
    const rimLight = new THREE.DirectionalLight(rimAccent.clone(), 1.15);
    rimLight.position.set(-2.6, 1.6, -3.8);
    const plinthGlow = new THREE.PointLight(accent.clone(), 0.5, 9);
    plinthGlow.position.set(0, -1.4, -1.2);
    scene.add(hemisphere, keyLight, fillLight, rimLight, plinthGlow);

    const rootGroup = new THREE.Group();
    scene.add(rootGroup);

    // ---- body: physical surface + micro bump ----
    const surfaceTexture = createProceduralSurfaceTexture(archetype.body);
    if (surfaceTexture) track(surfaceTexture);
    const microBump = createMicroBumpTexture();
    if (microBump) track(microBump);

    const bodyGeometry =
      archetype.body === "meteorite"
        ? new THREE.DodecahedronGeometry(1.06, 1)
        : new THREE.SphereGeometry(1.04, 48, 36);
    const bodyMaterial = new THREE.MeshPhysicalMaterial({
      map: surfaceTexture ?? undefined,
      color: surfaceTexture ? 0xffffff : new THREE.Color(archetype.sphereStops[1]),
      bumpMap: microBump ?? undefined,
      bumpScale: 0.022,
      roughness: archetype.body === "sun" ? 0.38 : archetype.body === "meteorite" ? 0.78 : 0.55,
      metalness: archetype.body === "meteorite" ? 0.42 : 0.1,
      clearcoat: archetype.body === "meteorite" ? 0.1 : 0.35,
      clearcoatRoughness: 0.4,
      emissive:
        archetype.body === "sun" ? new THREE.Color("#f59e0b") : new THREE.Color("#000000"),
      emissiveIntensity: archetype.body === "sun" ? 0.42 : 0,
    });
    const bodyMesh = new THREE.Mesh(bodyGeometry, bodyMaterial);
    rootGroup.add(bodyMesh);
    track(bodyGeometry);
    track(bodyMaterial);

    // ---- Fresnel rim shell: additive, backwards-facing, no post pass ----
    const shellBaseGain = archetype.body === "sun" ? 0.5 : archetype.body === "meteorite" ? 0.3 : 0.38;
    const buildShell = (radius: number, power: number, gainRatio: number): THREE.Mesh => {
      const geometry = track(new THREE.SphereGeometry(radius, 48, 32));
      const material = track(
        new THREE.ShaderMaterial({
          uniforms: {
            uColor: { value: accent.clone() },
            uPower: { value: power },
            uGain: { value: shellBaseGain * gainRatio },
          },
          vertexShader: FRESNEL_VERTEX,
          fragmentShader: FRESNEL_FRAGMENT,
          transparent: true,
          side: THREE.BackSide,
          blending: THREE.AdditiveBlending,
          depthWrite: false,
        }),
      );
      const shell = new THREE.Mesh(geometry, material);
      rootGroup.add(shell);
      return shell;
    };
    const outerShell = buildShell(1.16, 2.6, 1);
    const innerShell = buildShell(1.05, 3.4, 0.58);
    const shells = [outerShell, innerShell];

    // ---- cybernetic visor band + luminous optics ----
    const visorGeometry = track(
      new THREE.CylinderGeometry(1.09, 1.09, 0.3, 40, 1, true, -0.82, 1.64),
    );
    const visorMaterial = track(
      new THREE.MeshStandardMaterial({
        color: new THREE.Color("#14110F"),
        emissive: accent.clone(),
        emissiveIntensity: 0.3,
        roughness: 0.2,
        metalness: 0.62,
        side: THREE.DoubleSide,
      }),
    );
    const visorMesh = new THREE.Mesh(visorGeometry, visorMaterial);
    visorMesh.position.y = 0.03;
    rootGroup.add(visorMesh);

    const eyeGeometry = track(new THREE.SphereGeometry(0.1, 16, 14));
    const eyeMaterial = track(new THREE.MeshBasicMaterial({ color: new THREE.Color(archetype.eyeColor) }));
    const leftEye = new THREE.Mesh(eyeGeometry, eyeMaterial);
    const rightEye = new THREE.Mesh(eyeGeometry, eyeMaterial);
    leftEye.position.set(-0.33, 0.05, 1.02);
    rightEye.position.set(0.33, 0.05, 1.02);
    rootGroup.add(leftEye, rightEye);

    // ---- brushed titanium hardware, role-specific orbital rig ----
    const hardwareMaterial = track(
      new THREE.MeshStandardMaterial({
        color: new THREE.Color("#26231F"),
        metalness: 0.92,
        roughness: 0.3,
      }),
    );
    const accentMaterial = track(
      new THREE.MeshStandardMaterial({
        color: accent.clone(),
        emissive: accent.clone(),
        emissiveIntensity: 0.65,
        metalness: 0.6,
        roughness: 0.3,
      }),
    );
    const beamMaterial = track(
      new THREE.MeshBasicMaterial({
        color: rimAccent.clone(),
        transparent: true,
        opacity: 0.4,
        side: THREE.DoubleSide,
      }),
    );

    const rig = new THREE.Group();
    rootGroup.add(rig);
    const orbits: OrbitNode[] = [];
    const beacons: THREE.Mesh[] = [];

    const addOrbitNode = (
      node: THREE.Object3D,
      options: { radius: number; speed: number; phase: number; tilt: number },
    ): void => {
      const pivot = new THREE.Group();
      pivot.rotation.z = options.tilt;
      node.position.set(options.radius, 0, 0);
      pivot.add(node);
      rig.add(pivot);
      orbits.push({ pivot, speed: options.speed, phase: options.phase });
    };

    // One thin precision ring for every role. Saturn reads it as its own ring.
    const ringGeometry =
      archetype.body === "saturn"
        ? track(new THREE.RingGeometry(1.34, 1.9, 72))
        : track(new THREE.TorusGeometry(1.54, 0.008, 8, 96));
    const ringMaterial =
      archetype.body === "saturn"
        ? track(
            new THREE.MeshBasicMaterial({
              color: new THREE.Color("#E9E4DC"),
              transparent: true,
              opacity: 0.26,
              side: THREE.DoubleSide,
            }),
          )
        : beamMaterial;
    const precisionRing = new THREE.Mesh(ringGeometry, ringMaterial);
    precisionRing.rotation.x = Math.PI * 0.42;
    precisionRing.rotation.y = archetype.body === "saturn" ? -0.22 : 0.3;
    rig.add(precisionRing);

    if (role === "orchestrator") {
      const trussGeometry = track(new THREE.CylinderGeometry(0.014, 0.014, 1.16, 8));
      const wingGeometry = track(new THREE.BoxGeometry(0.32, 0.018, 0.2));
      const truss = new THREE.Mesh(trussGeometry, hardwareMaterial);
      truss.rotation.z = Math.PI / 2;
      const wingA = new THREE.Mesh(wingGeometry, hardwareMaterial);
      wingA.position.set(-0.34, 0, 0);
      const wingB = new THREE.Mesh(wingGeometry, hardwareMaterial);
      wingB.position.set(0.34, 0, 0);
      const array = new THREE.Group();
      array.add(truss, wingA, wingB);
      addOrbitNode(array, { radius: 1.5, speed: 0.12, phase: 0.2, tilt: 0.36 });
    } else if (role === "team_lead") {
      const arcGeometry = track(new THREE.TorusGeometry(1.42, 0.016, 8, 64, Math.PI * 0.62));
      const arc = new THREE.Mesh(arcGeometry, beamMaterial);
      arc.rotation.x = Math.PI * 0.42;
      arc.rotation.z = 0.18;
      rig.add(arc);
      const pipGeometry = track(new THREE.SphereGeometry(0.05, 12, 10));
      addOrbitNode(new THREE.Mesh(pipGeometry, accentMaterial), {
        radius: 1.42,
        speed: 0.5,
        phase: 0.9,
        tilt: 0.24,
      });
    } else if (role === "builder") {
      const mastGeometry = track(new THREE.CylinderGeometry(0.012, 0.012, 0.54, 6));
      const mast = new THREE.Mesh(mastGeometry, hardwareMaterial);
      mast.position.set(0.6, 0.8, 0.26);
      mast.rotation.z = -0.6;
      mast.rotation.x = 0.3;
      rig.add(mast);
      const beaconGeometry = track(new THREE.SphereGeometry(0.048, 12, 10));
      const beacon = new THREE.Mesh(beaconGeometry, accentMaterial);
      beacon.position.set(0.76, 1.04, 0.3);
      rig.add(beacon);
      beacons.push(beacon);
      const pipGeometry = track(new THREE.OctahedronGeometry(0.05, 0));
      addOrbitNode(new THREE.Mesh(pipGeometry, accentMaterial), {
        radius: 1.46,
        speed: 0.38,
        phase: 3.4,
        tilt: 0.5,
      });
    } else if (role === "artist_3d") {
      const satelliteGeometry = track(new THREE.BoxGeometry(0.18, 0.1, 0.06));
      const panelGeometry = track(new THREE.BoxGeometry(0.3, 0.004, 0.1));
      const satellite = new THREE.Group();
      satellite.add(new THREE.Mesh(satelliteGeometry, hardwareMaterial));
      const panelA = new THREE.Mesh(panelGeometry, accentMaterial);
      panelA.position.set(-0.24, 0, 0);
      const panelB = new THREE.Mesh(panelGeometry, accentMaterial);
      panelB.position.set(0.24, 0, 0);
      satellite.add(panelA, panelB);
      addOrbitNode(satellite, { radius: 1.42, speed: 0.55, phase: 0.4, tilt: 0.42 });
    } else if (role === "research") {
      const dishGeometry = track(
        new THREE.SphereGeometry(0.11, 18, 12, 0, Math.PI * 2, 0, Math.PI * 0.5),
      );
      const stalkGeometry = track(new THREE.CylinderGeometry(0.008, 0.008, 0.16, 6));
      const dish = new THREE.Mesh(dishGeometry, hardwareMaterial);
      dish.position.y = 0.07;
      dish.rotation.x = Math.PI * 0.34;
      const stalk = new THREE.Mesh(stalkGeometry, hardwareMaterial);
      stalk.position.y = -0.04;
      const probe = new THREE.Group();
      probe.add(dish, stalk);
      addOrbitNode(probe, { radius: 1.36, speed: 0.34, phase: 2.4, tilt: 0.42 });
    } else if (role === "verifier") {
      const probeGeometry = track(new THREE.OctahedronGeometry(0.055, 0));
      addOrbitNode(new THREE.Mesh(probeGeometry, accentMaterial), {
        radius: 1.28,
        speed: 0.7,
        phase: 0,
        tilt: 0.5,
      });
      addOrbitNode(new THREE.Mesh(probeGeometry, accentMaterial), {
        radius: 1.46,
        speed: 0.5,
        phase: 2.1,
        tilt: -0.34,
      });
      addOrbitNode(new THREE.Mesh(probeGeometry, accentMaterial), {
        radius: 1.34,
        speed: 0.62,
        phase: 4.2,
        tilt: 0.12,
      });
    } else {
      const podGeometry = track(new THREE.CapsuleGeometry(0.05, 0.1, 6, 12));
      addOrbitNode(new THREE.Mesh(podGeometry, hardwareMaterial), {
        radius: 1.34,
        speed: 0.24,
        phase: 0.6,
        tilt: 0.1,
      });
      addOrbitNode(new THREE.Mesh(podGeometry, hardwareMaterial), {
        radius: 1.34,
        speed: 0.24,
        phase: 0.6 + Math.PI,
        tilt: 0.1,
      });
    }

    // ---- status owns tone, motion owns time. Neither owns a resource. ----
    const toneFor = (next: CelestialAvatarStatus): StageTone => {
      switch (next) {
        case "working":
          return {
            visorColor: archetype.visorGlow,
            visorIntensity: 0.62,
            eyeColor: archetype.eyeColor,
            rimColor: archetype.rimColor,
            rimIntensity: 1.9,
            glowIntensity: 1,
            motionRate: 1,
          };
        case "waiting":
          return {
            visorColor: "#F5B041",
            visorIntensity: 0.72,
            eyeColor: "#FFF2A6",
            rimColor: "#F5B041",
            rimIntensity: 1.7,
            glowIntensity: 0.8,
            motionRate: 0.42,
          };
        case "done":
          return {
            visorColor: "#34D399",
            visorIntensity: 0.7,
            eyeColor: "#EFFBF4",
            rimColor: "#34D399",
            rimIntensity: 1.5,
            glowIntensity: 0.6,
            motionRate: 0,
          };
        case "error":
          return {
            visorColor: "#E0453A",
            visorIntensity: 0.78,
            eyeColor: "#FFE3DC",
            rimColor: "#E0453A",
            rimIntensity: 2,
            glowIntensity: 1.2,
            motionRate: 0,
          };
        default:
          return {
            visorColor: archetype.visorGlow,
            visorIntensity: 0.3,
            eyeColor: archetype.eyeColor,
            rimColor: archetype.rimColor,
            rimIntensity: 1.15,
            glowIntensity: 0.5,
            motionRate: 0,
          };
      }
    };

    let motionRate = 0;
    const applyTone = (next: CelestialAvatarStatus): void => {
      const tone = toneFor(next);
      motionRate = tone.motionRate;
      visorMaterial.emissive.set(tone.visorColor);
      visorMaterial.emissiveIntensity = tone.visorIntensity;
      eyeMaterial.color.set(tone.eyeColor);
      rimLight.color.set(tone.rimColor);
      rimLight.intensity = tone.rimIntensity;
      plinthGlow.color.set(tone.rimColor);
      plinthGlow.intensity = tone.glowIntensity;
      for (const shell of shells) {
        const material = shell.material as THREE.ShaderMaterial;
        material.uniforms.uColor.value.set(tone.rimColor);
      }
    };

    let disposed = false;
    let animating = false;
    let rafId = 0;
    let elapsed = 0;
    let spin = 0;
    let lastTs = 0;

    const applyPose = (): void => {
      rootGroup.rotation.y = dragRef.current.rotY + spin;
      rootGroup.rotation.x = dragRef.current.rotX;
      for (const orbit of orbits) {
        orbit.pivot.rotation.y = orbit.phase + elapsed * orbit.speed;
      }
      const scan = motionRate > 0 ? Math.sin(elapsed * 2.6) * 0.055 : 0;
      leftEye.position.x = -0.33 + scan;
      rightEye.position.x = 0.33 + scan;
      if (motionRate > 0) {
        for (const beacon of beacons) {
          beacon.scale.setScalar(1 + Math.sin(elapsed * 3.1) * 0.14);
        }
      }
    };

    const tick = (now: number): void => {
      rafId = 0;
      if (disposed) return;
      const dt = lastTs === 0 ? 0 : Math.min(0.05, (now - lastTs) / 1000);
      lastTs = now;
      if (animating) {
        elapsed += dt * motionRate;
        spin += dt * (0.16 + 0.18 * motionRate);
      }
      applyPose();
      gl.render(scene, camera);
      if (animating && !document.hidden) {
        rafId = requestAnimationFrame(tick);
      } else {
        lastTs = 0;
      }
    };

    const requestFrame = (): void => {
      if (disposed || rafId !== 0) return;
      lastTs = 0;
      rafId = requestAnimationFrame(tick);
    };

    const setMotion = (next: boolean): void => {
      if (disposed) return;
      animating = next;
      if (rafId !== 0) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
      requestFrame();
    };

    const handleVisibility = (): void => {
      if (disposed) return;
      if (document.hidden) {
        if (rafId !== 0) {
          cancelAnimationFrame(rafId);
          rafId = 0;
        }
        return;
      }
      if (animating) requestFrame();
    };
    document.addEventListener("visibilitychange", handleVisibility);

    const resizeObserver =
      typeof ResizeObserver === "undefined"
        ? null
        : new ResizeObserver(() => {
            if (disposed) return;
            const nextWidth = Math.max(140, container.clientWidth || width);
            gl.setSize(nextWidth, height);
            camera.aspect = nextWidth / height;
            camera.updateProjectionMatrix();
            requestFrame();
          });
    resizeObserver?.observe(container);

    // The slot is touched on both build and pointer use, so eviction is LRU.
    touchStageSlot(slotId);

    const dispose = (): void => {
      if (disposed) return;
      disposed = true;
      if (rafId !== 0) cancelAnimationFrame(rafId);
      rafId = 0;
      document.removeEventListener("visibilitychange", handleVisibility);
      resizeObserver?.disconnect();
      runtimeRef.current = null;
      scene.environment = null;
      for (const item of disposables) {
        try {
          item.dispose();
        } catch {
          // ignore teardown errors
        }
      }
      try {
        renderer?.renderLists.dispose();
      } catch {
        // ignore teardown errors
      }
      try {
        renderer?.forceContextLoss();
      } catch {
        // ignore teardown errors
      }
      try {
        renderer?.dispose();
      } catch {
        // ignore teardown errors
      }
      if (canvasEl.parentNode === container) container.removeChild(canvasEl);
      releaseStageSlot(slotId);
    };
    disposeRuntime = () => {
      dispose();
      setWebglFailed(true);
    };

    runtimeRef.current = {
      setStatus: (next) => {
        if (disposed) return;
        applyTone(next);
        requestFrame();
      },
      setMotion,
      requestFrame: () => {
        touchStageSlot(slotId);
        requestFrame();
      },
    };

    applyTone(statusRef.current);
    setMotion(shouldAnimate(statusRef.current, reducedMotionRef.current));

    return () => {
      dispose();
    };
  }, [archetype, role, height]);

  // Status changes mutate existing materials; no context, geometry or texture
  // churn, and no pose reset.
  useEffect(() => {
    statusRef.current = status;
    runtimeRef.current?.setStatus(status);
  }, [status]);

  // Only working and waiting advance the rig; idle, done and error stay crisp.
  useEffect(() => {
    reducedMotionRef.current = reducedMotion;
    runtimeRef.current?.setMotion(shouldAnimate(status, reducedMotion));
  }, [status, reducedMotion]);

  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    dragRef.current.active = true;
    dragRef.current.lastX = e.clientX;
    dragRef.current.lastY = e.clientY;
    e.currentTarget.setPointerCapture?.(e.pointerId);
  };

  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!dragRef.current.active) return;
    const dx = e.clientX - dragRef.current.lastX;
    const dy = e.clientY - dragRef.current.lastY;
    dragRef.current.lastX = e.clientX;
    dragRef.current.lastY = e.clientY;
    dragRef.current.rotY += dx * 0.012;
    dragRef.current.rotX = Math.max(-0.7, Math.min(0.7, dragRef.current.rotX + dy * 0.009));
    runtimeRef.current?.requestFrame();
  };

  const onPointerUp = (e: ReactPointerEvent<HTMLDivElement>) => {
    dragRef.current.active = false;
    e.currentTarget.releasePointerCapture?.(e.pointerId);
  };

  return (
    <div
      className="celestial-hero-stage"
      data-role={role}
      data-celestial={archetype.body}
      data-status={status}
    >
      {webglFailed ? (
        <div className="celestial-hero-fallback" style={{ height }}>
          <BotAvatar role={role} size={Math.min(116, height - 36)} status={status} seed={`hero-${role}`} />
        </div>
      ) : (
        <div
          ref={hostRef}
          className="celestial-hero-viewport"
          style={{ height }}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerCancel={onPointerUp}
          role="img"
          aria-roledescription="interactive 3D preview"
          aria-label={`Interactive 3D ${archetype.bodyLabel} avatar for ${botName ?? meta.displayName}`}
        />
      )}
      <div className="celestial-hero-meta">
        <div className="celestial-hero-title">
          <strong>{botName ?? meta.displayName}</strong>
          <span className="mono-tag">{archetype.bodyLabel}</span>
          <span className="mono-tag">{status}</span>
        </div>
        <div className="celestial-hero-subtitle">
          {archetype.visorLabel} · {archetype.accessoryLabel}
        </div>
      </div>
    </div>
  );
}

export default CelestialHeroStage;
