import { useEffect, useRef } from 'react';

type Node = {
  x: number;
  y: number;
  vx: number;
  vy: number;
  radius: number;
};

/**
 * Animasi "Jaringan TKJ" untuk latar hero publik saja.
 *
 * Canvas ini murni hiasan: ia tidak menerima klik, berada di belakang
 * navbar/teks/gambar, dan tidak membaca data kelas apa pun. Node
 * melayang pelan, node berdekatan tersambung garis tipis, lalu kursor
 * menjadi titik sambungan tambahan yang menerangkan node di dekatnya.
 * Gerak dihentikan saat tab tersembunyi atau hero keluar viewport;
 * pengguna prefers-reduced-motion hanya mendapat gambar statisnya.
 */
export const JaringanTKJBackground = () => {
  const canvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    const parent = canvas?.parentElement;
    const context = canvas?.getContext('2d');
    if (!canvas || !parent || !context) return;

    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
    let width = 0;
    let height = 0;
    let nodes: Node[] = [];
    let frame = 0;
    let lastTime = 0;
    let heroVisible = true;
    let cursor = { x: -999, y: -999, targetX: -999, targetY: -999, strength: 0, targetStrength: 0 };

    const makeNodes = () => {
      // Layar kecil sengaja jauh lebih sepi: cukup terasa hidup tanpa
      // bersaing dengan judul atau membebani ponsel.
      const count = width < 640
        ? 22
        : Math.min(56, Math.max(34, Math.round((width * height) / 19_000)));
      nodes = Array.from({ length: count }, () => ({
        x: Math.random() * width,
        y: Math.random() * height,
        vx: (Math.random() - 0.5) * 11,
        vy: (Math.random() - 0.5) * 11,
        radius: 1.2 + Math.random() * 1.3,
      }));
    };

    const draw = () => {
      context.clearRect(0, 0, width, height);
      if (!width || !height) return;

      // Hero tetap biru pada kedua tema, hanya lebih gelap di tema gelap;
      // sedikit penurunan alpha mencegah jaringan terasa menyilaukan.
      const themeAlpha = document.documentElement.classList.contains('dark') ? 0.82 : 1;
      const linkDistance = width < 640 ? 94 : 118;
      const cursorDistance = width < 640 ? 130 : 170;

      context.lineWidth = 1;
      for (let i = 0; i < nodes.length; i += 1) {
        for (let j = i + 1; j < nodes.length; j += 1) {
          const a = nodes[i];
          const b = nodes[j];
          const distance = Math.hypot(a.x - b.x, a.y - b.y);
          if (distance >= linkDistance) continue;
          const alpha = (1 - distance / linkDistance) * 0.2 * themeAlpha;
          context.strokeStyle = `rgba(165, 232, 255, ${alpha})`;
          context.beginPath();
          context.moveTo(a.x, a.y);
          context.lineTo(b.x, b.y);
          context.stroke();
        }
      }

      for (const node of nodes) {
        const cursorGap = Math.hypot(node.x - cursor.x, node.y - cursor.y);
        const nearCursor = Math.max(0, 1 - cursorGap / cursorDistance) * cursor.strength;

        if (nearCursor > 0.01) {
          context.strokeStyle = `rgba(225, 250, 255, ${nearCursor * 0.58 * themeAlpha})`;
          context.lineWidth = 1.2;
          context.beginPath();
          context.moveTo(node.x, node.y);
          context.lineTo(cursor.x, cursor.y);
          context.stroke();
        }

        context.fillStyle = nearCursor > 0.08
          ? `rgba(255, 255, 255, ${(0.62 + nearCursor * 0.38) * themeAlpha})`
          : `rgba(174, 234, 255, ${0.58 * themeAlpha})`;
        context.beginPath();
        context.arc(node.x, node.y, node.radius + nearCursor * 1.1, 0, Math.PI * 2);
        context.fill();
      }

      if (cursor.strength > 0.02) {
        const glow = context.createRadialGradient(cursor.x, cursor.y, 0, cursor.x, cursor.y, 34);
        glow.addColorStop(0, `rgba(220, 250, 255, ${0.24 * cursor.strength * themeAlpha})`);
        glow.addColorStop(1, 'rgba(220, 250, 255, 0)');
        context.fillStyle = glow;
        context.beginPath();
        context.arc(cursor.x, cursor.y, 34, 0, Math.PI * 2);
        context.fill();

        context.fillStyle = `rgba(255, 255, 255, ${0.9 * cursor.strength * themeAlpha})`;
        context.beginPath();
        context.arc(cursor.x, cursor.y, 2.4, 0, Math.PI * 2);
        context.fill();
      }
    };

    const shouldRun = () => !reducedMotion.matches && heroVisible && !document.hidden;

    const tick = (time: number) => {
      frame = 0;
      if (!shouldRun()) return;

      // Batasi langkah waktu supaya node tidak melompat sesudah tab atau
      // perangkat sempat tertidur.
      const seconds = lastTime ? Math.min((time - lastTime) / 1000, 0.05) : 0;
      lastTime = time;

      for (const node of nodes) {
        node.x += node.vx * seconds;
        node.y += node.vy * seconds;
        if (node.x < -12) node.x = width + 12;
        if (node.x > width + 12) node.x = -12;
        if (node.y < -12) node.y = height + 12;
        if (node.y > height + 12) node.y = -12;
      }

      const smoothing = 1 - Math.exp(-seconds * 12);
      cursor.x += (cursor.targetX - cursor.x) * smoothing;
      cursor.y += (cursor.targetY - cursor.y) * smoothing;
      cursor.strength += (cursor.targetStrength - cursor.strength) * (1 - Math.exp(-seconds * 7));

      draw();
      frame = window.requestAnimationFrame(tick);
    };

    const syncAnimation = () => {
      if (shouldRun()) {
        if (!frame) {
          lastTime = 0;
          frame = window.requestAnimationFrame(tick);
        }
      } else {
        if (frame) window.cancelAnimationFrame(frame);
        frame = 0;
        lastTime = 0;
        if (reducedMotion.matches) {
          cursor = { x: -999, y: -999, targetX: -999, targetY: -999, strength: 0, targetStrength: 0 };
          draw();
        }
      }
    };

    const resize = () => {
      const bounds = parent.getBoundingClientRect();
      const nextWidth = Math.round(bounds.width);
      const nextHeight = Math.round(bounds.height);
      if (!nextWidth || !nextHeight) return;
      const sizeChanged = nextWidth !== width || nextHeight !== height;
      width = nextWidth;
      height = nextHeight;

      // DPR dibatasi 2: garis tetap halus tanpa canvas raksasa di layar
      // berkerapatan sangat tinggi.
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
      context.setTransform(dpr, 0, 0, dpr, 0, 0);

      if (sizeChanged) makeNodes();
      draw();
      syncAnimation();
    };

    const onPointerMove = (event: PointerEvent) => {
      if (reducedMotion.matches) return;
      const bounds = parent.getBoundingClientRect();
      const x = event.clientX - bounds.left;
      const y = event.clientY - bounds.top;
      if (cursor.strength < 0.02) {
        cursor.x = x;
        cursor.y = y;
      }
      cursor.targetX = x;
      cursor.targetY = y;
      cursor.targetStrength = 1;
    };

    const onPointerLeave = () => {
      cursor.targetStrength = 0;
    };

    const resizeObserver = new ResizeObserver(resize);
    resizeObserver.observe(parent);

    const intersectionObserver = new IntersectionObserver(([entry]) => {
      heroVisible = entry.isIntersecting;
      syncAnimation();
    }, { threshold: 0.01 });
    intersectionObserver.observe(parent);

    parent.addEventListener('pointermove', onPointerMove, { passive: true });
    parent.addEventListener('pointerleave', onPointerLeave);
    document.addEventListener('visibilitychange', syncAnimation);
    reducedMotion.addEventListener('change', syncAnimation);
    resize();

    return () => {
      if (frame) window.cancelAnimationFrame(frame);
      resizeObserver.disconnect();
      intersectionObserver.disconnect();
      parent.removeEventListener('pointermove', onPointerMove);
      parent.removeEventListener('pointerleave', onPointerLeave);
      document.removeEventListener('visibilitychange', syncAnimation);
      reducedMotion.removeEventListener('change', syncAnimation);
    };
  }, []);

  return (
    <canvas
      ref={canvasRef}
      aria-hidden="true"
      className="pointer-events-none absolute inset-0 h-full w-full"
    />
  );
};
