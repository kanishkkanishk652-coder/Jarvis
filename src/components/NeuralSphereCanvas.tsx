import { useEffect, useRef } from 'react';

interface NeuralSphereCanvasProps {
  listening: boolean;
  thinking: boolean;
  dictating: boolean;
  onToggleListening: () => void;
}

interface SphereNode {
  x: number;
  y: number;
  z: number;
  shell: number;
}

const SPHERE_NODES: SphereNode[] = Array.from({ length: 160 }, (_, i) => {
  const phi = Math.acos(1 - 2 * ((i + 0.5) / 160));
  const theta = Math.PI * (1 + Math.sqrt(5)) * i;
  const shell = i < 55 ? 0.45 : i < 115 ? 0.78 : 1.0;
  return {
    x: Math.sin(phi) * Math.cos(theta) * shell,
    y: Math.sin(phi) * Math.sin(theta) * shell,
    z: Math.cos(phi) * shell,
    shell,
  };
});

export function NeuralSphereCanvas({
  listening,
  thinking,
  dictating,
  onToggleListening,
}: NeuralSphereCanvasProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const angleRef = useRef(0);
  const pulseRef = useRef(0);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const size = 224;
    canvas.width = size * dpr;
    canvas.height = size * dpr;
    ctx.scale(dpr, dpr);

    const prefersReducedMotion =
      typeof window !== 'undefined' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;

    let rafId = 0;

    const draw = () => {
      const cx = size / 2;
      const cy = size / 2;
      const pulseOffset =
        thinking || dictating ? Math.sin(pulseRef.current) * 3 : 0;
      const R = 88 + pulseOffset;

      ctx.clearRect(0, 0, size, size);

      const coreAlpha = listening ? (thinking || dictating ? 0.42 : 0.28) : 0.14;
      const grad = ctx.createRadialGradient(cx, cy, 4, cx, cy, R);
      grad.addColorStop(0, `rgba(255, 209, 101, ${coreAlpha})`);
      grad.addColorStop(
        0.45,
        dictating ? 'rgba(79, 219, 200, 0.16)' : 'rgba(234, 179, 8, 0.08)'
      );
      grad.addColorStop(1, 'rgba(15, 14, 13, 0)');
      ctx.fillStyle = grad;
      ctx.beginPath();
      ctx.arc(cx, cy, R, 0, Math.PI * 2);
      ctx.fill();

      const cosA = Math.cos(angleRef.current);
      const sinA = Math.sin(angleRef.current);
      const tilt = 0.28;
      const cosT = Math.cos(tilt);
      const sinT = Math.sin(tilt);

      const projected = SPHERE_NODES.map((n) => {
        const rx = n.x * cosA - n.z * sinA;
        const rz = n.x * sinA + n.z * cosA;
        const ry = n.y * cosT - rz * sinT;
        const fz = n.y * sinT + rz * cosT;
        return {
          sx: cx + rx * R,
          sy: cy + ry * R,
          z: fz,
          shell: n.shell,
        };
      });

      const dimFactor = listening ? 1 : 0.45;

      // Interconnected neural filaments
      ctx.lineWidth = 0.75;
      for (let i = 0; i < projected.length; i++) {
        const a = projected[i];
        for (let j = i + 1; j < projected.length; j++) {
          const b = projected[j];
          const dx = a.sx - b.sx;
          const dy = a.sy - b.sy;
          const d2 = dx * dx + dy * dy;
          if (d2 < 780) {
            const alpha =
              (1 - d2 / 780) * (0.18 + (a.z + 1) * 0.18) * dimFactor;
            ctx.strokeStyle = dictating
              ? `rgba(79, 219, 200, ${alpha.toFixed(2)})`
              : `rgba(255, 209, 101, ${alpha.toFixed(2)})`;
            ctx.beginPath();
            ctx.moveTo(a.sx, a.sy);
            ctx.lineTo(b.sx, b.sy);
            ctx.stroke();
          }
        }
      }

      // Equatorial & diagonal holographic rings
      ctx.save();
      ctx.translate(cx, cy);
      ctx.rotate(-0.12);
      ctx.strokeStyle = `rgba(255, 209, 101, ${(0.55 * dimFactor).toFixed(2)})`;
      ctx.lineWidth = 1.4;
      ctx.beginPath();
      ctx.ellipse(0, 0, R * 1.06, R * 0.24, 0, 0, Math.PI * 2);
      ctx.stroke();

      ctx.rotate(1.05);
      ctx.strokeStyle = dictating
        ? `rgba(79, 219, 200, ${(0.52 * dimFactor).toFixed(2)})`
        : `rgba(234, 179, 8, ${(0.42 * dimFactor).toFixed(2)})`;
      ctx.lineWidth = 1.1;
      ctx.beginPath();
      ctx.ellipse(0, 0, R * 0.92, R * 0.16, 0, 0, Math.PI * 2);
      ctx.stroke();
      ctx.restore();

      // Neural nodes
      for (const p of projected) {
        const alpha = (0.28 + ((p.z + 1) / 2) * 0.72) * dimFactor;
        ctx.fillStyle =
          dictating && p.shell < 0.5
            ? `rgba(79, 219, 200, ${alpha.toFixed(2)})`
            : `rgba(255, 209, 101, ${alpha.toFixed(2)})`;
        ctx.beginPath();
        ctx.arc(p.sx, p.sy, p.shell < 0.5 ? 1.8 : 1.3, 0, Math.PI * 2);
        ctx.fill();
      }
    };

    draw();

    const animate = () => {
      if (listening && !prefersReducedMotion) {
        const speed = thinking ? 0.018 : dictating ? 0.013 : 0.006;
        angleRef.current += speed;
        pulseRef.current += 0.08;
        draw();
      }
      rafId = requestAnimationFrame(animate);
    };

    rafId = requestAnimationFrame(animate);
    return () => cancelAnimationFrame(rafId);
  }, [listening, thinking, dictating]);

  return (
    <button
      id="voice-core-btn"
      type="button"
      onClick={onToggleListening}
      aria-label={
        listening ? 'Mute Jarvis voice core' : 'Activate Jarvis voice core'
      }
      aria-pressed={listening}
      className="relative w-56 h-56 rounded-full flex items-center justify-center focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-primary cursor-pointer transition-transform duration-150 hover:scale-[1.02] active:scale-[0.99]"
    >
      <canvas
        ref={canvasRef}
        className="w-56 h-56 pointer-events-none"
        aria-hidden="true"
      />
    </button>
  );
}
