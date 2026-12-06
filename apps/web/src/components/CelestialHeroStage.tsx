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
 * CelestialHeroStage — On-Demand Interactive 3D Three.js Celestial Bot Viewer
 *
 * Lazy-loaded ONLY when an operator opens the 3D Avatar preview (0% idle GPU).
 * Uses procedural canvas surface maps (zero external CDNs), cybernetic visor
 * & orbital rig geometry, drag-to-orbit pointer controls, visibility/reduced-
 * motion pause, strict GPU resource disposal, and automatic WebGL fallback.
 * ------------------------------------------------------------------------ */

export interface CelestialHeroStageProps {
  role: BotRoleKind;
  status?: CelestialAvatarStatus;
  botName?: string;
  height?: number;
}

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
    g.addColorStop(0, "#38bdf8");
    g.addColorStop(0.5, "#1d4ed8");
    g.addColorStop(1, "#0f172a");
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, w, h);
    ctx.fillStyle = "#16a34a";
    ctx.beginPath();
    ctx.ellipse(68, 56, 32, 22, 0.2, 0, Math.PI * 2);
    ctx.ellipse(174, 52, 40, 26, -0.3, 0, Math.PI * 2);
    ctx.ellipse(122, 92, 26, 14, 0.1, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = "rgba(255,255,255,0.45)";
    ctx.fillRect(0, 0, w, 12);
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
    ctx.fillStyle = "rgba(241,245,249,0.62)";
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
    ctx.fillStyle = "#1e293b";
    ctx.fillRect(0, 0, w, h);
    ctx.strokeStyle = "#fb7185";
    ctx.lineWidth = 3;
    for (let i = 0; i < 9; i++) {
      ctx.beginPath();
      ctx.moveTo((i * 31) % w, 8);
      ctx.lineTo(((i * 43) + 25) % w, 64);
      ctx.lineTo(((i * 59) + 12) % w, 120);
      ctx.stroke();
    }
  } else {
    // Moon
    ctx.fillStyle = "#cbd5e1";
    ctx.fillRect(0, 0, w, h);
    for (let i = 0; i < 30; i++) {
      ctx.fillStyle = i % 2 === 0 ? "rgba(71,85,105,0.34)" : "rgba(100,116,139,0.25)";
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

export function CelestialHeroStage({
  role,
  status = "working",
  botName,
  height = 176,
}: CelestialHeroStageProps): JSX.Element {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const triggerRenderRef = useRef<(() => void) | null>(null);
  const dragRef = useRef<{ active: boolean; lastX: number; lastY: number; rotY: number; rotX: number }>({
    active: false,
    lastX: 0,
    lastY: 0,
    rotY: 0.25,
    rotX: 0.14,
  });
  const [webglFailed, setWebglFailed] = useState(false);

  const meta = ROLE_META[role];
  const archetype = CELESTIAL_ARCHETYPES[role];

  useEffect(() => {
    const container = hostRef.current;
    if (!container) return;

    let renderer: THREE.WebGLRenderer | null = null;
    try {
      renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, powerPreference: "low-power" });
    } catch {
      setWebglFailed(true);
      return;
    }

    const width = Math.max(180, container.clientWidth || 260);
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.setSize(width, height);
    container.innerHTML = "";
    container.appendChild(renderer.domElement);
    renderer.domElement.className = "celestial-hero-canvas";

    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(36, width / height, 0.1, 100);
    camera.position.set(0, 0.25, 4.3);

    const ambient = new THREE.AmbientLight(0xdbeafe, 0.85);
    const keyLight = new THREE.DirectionalLight(0xffffff, 1.55);
    keyLight.position.set(3.2, 2.8, 4.2);
    const rimLight = new THREE.PointLight(new THREE.Color(archetype.rimColor), 2.1, 12);
    rimLight.position.set(-2.8, -1.2, -2.5);
    scene.add(ambient, keyLight, rimLight);

    const rootGroup = new THREE.Group();
    scene.add(rootGroup);

    const disposables: Array<{ dispose: () => void }> = [];

    const tex = createProceduralSurfaceTexture(archetype.body);
    if (tex) disposables.push(tex);

    const bodyGeo =
      archetype.body === "meteorite"
        ? new THREE.DodecahedronGeometry(1.06, 1)
        : new THREE.SphereGeometry(1.04, 36, 28);
    const bodyMat = new THREE.MeshStandardMaterial({
      map: tex ?? undefined,
      color: tex ? 0xffffff : new THREE.Color(archetype.sphereStops[1]),
      roughness: archetype.body === "sun" ? 0.35 : archetype.body === "meteorite" ? 0.82 : 0.58,
      metalness: archetype.body === "meteorite" ? 0.36 : 0.08,
      emissive: archetype.body === "sun" ? new THREE.Color("#f59e0b") : new THREE.Color("#000000"),
      emissiveIntensity: archetype.body === "sun" ? 0.42 : 0,
    });
    const bodyMesh = new THREE.Mesh(bodyGeo, bodyMat);
    rootGroup.add(bodyMesh);
    disposables.push(bodyGeo, bodyMat);

    // Cybernetic Visor arc across front equator
    const visorGeo = new THREE.CylinderGeometry(1.12, 1.12, 0.34, 28, 1, true, -0.78, 1.56);
    const visorMat = new THREE.MeshStandardMaterial({
      color: new THREE.Color("#0b1220"),
      emissive: new THREE.Color(status === "error" ? "#f43f5e" : status === "waiting" ? "#f59e0b" : archetype.visorGlow),
      emissiveIntensity: 0.48,
      roughness: 0.22,
      metalness: 0.65,
      side: THREE.DoubleSide,
    });
    const visorMesh = new THREE.Mesh(visorGeo, visorMat);
    visorMesh.position.y = 0.04;
    rootGroup.add(visorMesh);
    disposables.push(visorGeo, visorMat);

    // Dual luminous ocular optics inside visor
    const eyeGeo = new THREE.SphereGeometry(0.11, 14, 12);
    const eyeMat = new THREE.MeshBasicMaterial({
      color: new THREE.Color(status === "error" ? "#fb7185" : status === "waiting" ? "#fef08a" : archetype.eyeColor),
    });
    const leftEye = new THREE.Mesh(eyeGeo, eyeMat);
    const rightEye = new THREE.Mesh(eyeGeo, eyeMat);
    leftEye.position.set(-0.34, 0.05, 1.09);
    rightEye.position.set(0.34, 0.05, 1.09);
    rootGroup.add(leftEye, rightEye);
    disposables.push(eyeGeo, eyeMat);

    // Role-specific orbital ring / accessory rig
    const orbitPivot = new THREE.Group();
    rootGroup.add(orbitPivot);

    const ringGeo =
      archetype.body === "saturn"
        ? new THREE.RingGeometry(1.36, 1.92, 48)
        : new THREE.TorusGeometry(1.52, 0.025, 10, 56);
    const ringMat = new THREE.MeshBasicMaterial({
      color: new THREE.Color(archetype.body === "saturn" ? "#fde68a" : archetype.visorColor),
      transparent: true,
      opacity: archetype.body === "saturn" ? 0.56 : 0.45,
      side: THREE.DoubleSide,
    });
    const ringMesh = new THREE.Mesh(ringGeo, ringMat);
    ringMesh.rotation.x = Math.PI * 0.42;
    ringMesh.rotation.y = archetype.body === "saturn" ? -0.22 : 0.3;
    orbitPivot.add(ringMesh);
    disposables.push(ringGeo, ringMat);

    // Orbiting probe / satellite
    const probeGeo =
      archetype.body === "sun"
        ? new THREE.BoxGeometry(0.32, 0.16, 0.06)
        : new THREE.OctahedronGeometry(0.14, 0);
    const probeMat = new THREE.MeshStandardMaterial({
      color: new THREE.Color(archetype.visorColor),
      emissive: new THREE.Color(archetype.visorGlow),
      emissiveIntensity: 0.55,
      metalness: 0.7,
      roughness: 0.25,
    });
    const probeMesh = new THREE.Mesh(probeGeo, probeMat);
    probeMesh.position.set(1.52, 0.18, 0);
    orbitPivot.add(probeMesh);
    disposables.push(probeGeo, probeMat);

    const reducedMotion =
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;

    let rafId = 0;
    let disposed = false;
    const startTs = performance.now();

    const renderFrame = (now: number) => {
      if (disposed || !renderer) return;
      const t = (now - startTs) / 1000;
      const activeMotion = !reducedMotion && !document.hidden && status !== "idle";

      rootGroup.rotation.y = dragRef.current.rotY + (activeMotion ? t * 0.28 : 0);
      rootGroup.rotation.x = dragRef.current.rotX;

      if (activeMotion) {
        orbitPivot.rotation.y = t * (status === "working" ? 0.95 : 0.45);
        const scan = Math.sin(t * 2.8) * 0.06;
        leftEye.position.x = -0.34 + scan;
        rightEye.position.x = 0.34 + scan;
      } else {
        leftEye.position.x = -0.34;
        rightEye.position.x = 0.34;
      }

      renderer.render(scene, camera);

      if (activeMotion || dragRef.current.active) {
        rafId = requestAnimationFrame(renderFrame);
      }
    };

    renderFrame(performance.now());
    triggerRenderRef.current = () => {
      if (!disposed) {
        cancelAnimationFrame(rafId);
        rafId = requestAnimationFrame(renderFrame);
      }
    };

    const handleVisibility = () => {
      if (!document.hidden && !reducedMotion && status !== "idle" && !disposed) {
        cancelAnimationFrame(rafId);
        rafId = requestAnimationFrame(renderFrame);
      }
    };
    document.addEventListener("visibilitychange", handleVisibility);

    return () => {
      disposed = true;
      triggerRenderRef.current = null;
      cancelAnimationFrame(rafId);
      document.removeEventListener("visibilitychange", handleVisibility);
      for (const item of disposables) {
        try {
          item.dispose();
        } catch {
          // ignore teardown errors
        }
      }
      try {
        renderer?.dispose();
      } catch {
        // ignore teardown errors
      }
      if (container) {
        container.innerHTML = "";
      }
    };
  }, [archetype, height, status]);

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
    triggerRenderRef.current?.();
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
