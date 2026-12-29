/* Elysee · 星光手写与群星点亮开场动画（零依赖、60fps Canvas 真实手写原稿笔迹揭幕） */
(function () {
  'use strict';

  // 基于 elysee-wordmark.png (680x443) 实测归一化笔顺坐标（0..1）
  const STROKE_E = [
    [0.525, 0.175], [0.558, 0.128], [0.495, 0.095], [0.415, 0.135],
    [0.372, 0.235], [0.382, 0.330], [0.455, 0.335], [0.522, 0.312],
    [0.440, 0.342], [0.365, 0.405], [0.346, 0.495], [0.388, 0.542],
    [0.462, 0.495], [0.525, 0.410]
  ];

  const STROKE_LYSEE = [
    [0.328, 0.655], [0.465, 0.535], [0.605, 0.355], [0.730, 0.168],
    [0.655, 0.275], [0.565, 0.445], [0.526, 0.555], [0.585, 0.472],
    [0.598, 0.535], [0.625, 0.498], [0.575, 0.610], [0.465, 0.755],
    [0.355, 0.880], [0.415, 0.845], [0.535, 0.695], [0.625, 0.560],
    [0.678, 0.490], [0.662, 0.545], [0.728, 0.492], [0.715, 0.532],
    [0.798, 0.490], [0.855, 0.495], [0.928, 0.450]
  ];

  // 左侧三枚几何星晶菱片中心与半径（归一化）
  const SHARDS = [
    { x: 0.300, y: 0.215, r: 0.105 },
    { x: 0.175, y: 0.392, r: 0.145 },
    { x: 0.158, y: 0.690, r: 0.195 }
  ];

  function lerp(a, b, t) { return a + (b - a) * t; }
  function clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; }
  function easeOutCubic(t) { return 1 - Math.pow(1 - t, 3); }
  function easeInOutQuad(t) { return t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2; }

  // 将折线按弧长重采样，确保笔尖移动速度平滑自然
  function buildArcPath(pts) {
    const segs = [];
    let total = 0;
    for (let i = 1; i < pts.length; i++) {
      const dx = pts[i][0] - pts[i - 1][0];
      const dy = pts[i][1] - pts[i - 1][1];
      const len = Math.hypot(dx, dy);
      segs.push({ x0: pts[i - 1][0], y0: pts[i - 1][1], x1: pts[i][0], y1: pts[i][1], len, start: total });
      total += len;
    }
    return { segs, total };
  }

  function sampleArc(pathObj, progress) {
    const dist = clamp(progress, 0, 1) * pathObj.total;
    for (let i = 0; i < pathObj.segs.length; i++) {
      const s = pathObj.segs[i];
      if (dist <= s.start + s.len || i === pathObj.segs.length - 1) {
        const local = s.len > 1e-6 ? clamp((dist - s.start) / s.len, 0, 1) : 1;
        return [lerp(s.x0, s.x1, local), lerp(s.y0, s.y1, local)];
      }
    }
    return [0, 0];
  }

  function strokeArcTo(ctx, pathObj, progress, w, h, brushPx) {
    if (progress <= 0) return;
    const dist = clamp(progress, 0, 1) * pathObj.total;
    ctx.beginPath();
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.lineWidth = brushPx;
    ctx.strokeStyle = '#ffffff';
    let started = false;
    for (let i = 0; i < pathObj.segs.length; i++) {
      const s = pathObj.segs[i];
      if (!started) {
        ctx.moveTo(s.x0 * w, s.y0 * h);
        started = true;
      }
      if (dist >= s.start + s.len) {
        ctx.lineTo(s.x1 * w, s.y1 * h);
      } else {
        const local = s.len > 1e-6 ? clamp((dist - s.start) / s.len, 0, 1) : 0;
        ctx.lineTo(lerp(s.x0, s.x1, local) * w, lerp(s.y0, s.y1, local) * h);
        break;
      }
    }
    ctx.stroke();
  }

  function drawFourPointStar(ctx, x, y, r, color, alpha) {
    if (alpha <= 0.01 || r <= 0.2) return;
    ctx.save();
    ctx.globalAlpha = alpha;
    ctx.translate(x, y);
    ctx.fillStyle = color;
    ctx.beginPath();
    const inner = r * 0.22;
    for (let i = 0; i < 8; i++) {
      const rad = (i % 2 === 0) ? r : inner;
      const a = (i * Math.PI) / 4;
      const px = Math.cos(a) * rad;
      const py = Math.sin(a) * rad;
      if (i === 0) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
    }
    ctx.closePath();
    ctx.fill();
    ctx.restore();
  }

  function loadImage(src) {
    return new Promise((resolve) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => resolve(null);
      img.src = src;
    });
  }

  const ARC_E = buildArcPath(STROKE_E);
  const ARC_LYSEE = buildArcPath(STROKE_LYSEE);

  let activeCleanup = null;

  function play(opts) {
    const options = opts || {};
    const mode = options.mode || 'app'; // 'app' | 'cinema' | 'fast'
    const baseAsset = options.assetBase || '';
    const autoDismiss = options.autoDismiss !== undefined ? options.autoDismiss : (mode !== 'cinema');
    const onDone = typeof options.onDone === 'function' ? options.onDone : null;

    if (activeCleanup) {
      activeCleanup();
      activeCleanup = null;
    }

    // 速度倍率：fast 约 1.5s，app 约 1.95s，cinema 约 2.75s（且留驻星空）
    const speed = mode === 'fast' ? 1.38 : (mode === 'cinema' ? 0.88 : 1.12);
    const T_CREST_END = 0.35 / speed;
    const T_E_START = 0.16 / speed;
    const T_E_END = 0.68 / speed;
    const T_LY_START = 0.64 / speed;
    const T_LY_END = 1.48 / speed;
    const T_SHARD_START = 1.38 / speed;
    const T_SHARD_END = 1.66 / speed;
    const T_IGNITE = 1.52 / speed;
    const T_FADE_START = (mode === 'fast' ? 1.42 : 1.88);
    const T_FADE_DUR = 0.42;

    const overlay = document.createElement('div');
    overlay.id = 'elysee-splash-overlay';
    overlay.setAttribute('aria-hidden', 'true');
    Object.assign(overlay.style, {
      position: 'fixed',
      inset: '0',
      zIndex: '99999',
      background: 'radial-gradient(ellipse at 50% 48%, #171327 0%, #0d0e15 58%, #07080d 100%)',
      overflow: 'hidden',
      opacity: '1',
      transition: `opacity ${T_FADE_DUR}s ease-out`,
      cursor: autoDismiss ? 'pointer' : 'default',
      userSelect: 'none'
    });

    const canvas = document.createElement('canvas');
    Object.assign(canvas.style, {
      position: 'absolute',
      inset: '0',
      width: '100%',
      height: '100%',
      display: 'block'
    });
    overlay.appendChild(canvas);

    if (autoDismiss) {
      const hint = document.createElement('div');
      hint.textContent = '点击任意处跳过';
      Object.assign(hint.style, {
        position: 'absolute',
        bottom: '22px',
        left: '50%',
        transform: 'translateX(-50%)',
        fontFamily: 'system-ui, -apple-system, "Segoe UI", sans-serif',
        fontSize: '11px',
        letterSpacing: '0.16em',
        color: 'rgba(214, 198, 245, 0.36)',
        pointerEvents: 'none'
      });
      overlay.appendChild(hint);
    }

    document.body.appendChild(overlay);

    const ctx = canvas.getContext('2d');
    const offMask = document.createElement('canvas');
    const mctx = offMask.getContext('2d');

    let vw = window.innerWidth || 1280;
    let vh = window.innerHeight || 720;
    let dpr = Math.min(window.devicePixelRatio || 1, 2);

    function resize() {
      vw = window.innerWidth || 1280;
      vh = window.innerHeight || 720;
      dpr = Math.min(window.devicePixelRatio || 1, 2);
      canvas.width = Math.round(vw * dpr);
      canvas.height = Math.round(vh * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    }
    resize();

    // 生成 190 颗群星（按离中心距离排好涟漪点亮延迟）
    const stars = [];
    const starPalette = ['#ffffff', '#f8d8ff', '#d4b4ff', '#f472d0', '#c7e2ff', '#ffe9b8'];
    for (let i = 0; i < 190; i++) {
      const nx = Math.random();
      const ny = Math.random();
      const dist = Math.hypot((nx - 0.5) * 1.45, ny - 0.48);
      const isHero = i < 28;
      stars.push({
        nx,
        ny,
        dist,
        size: isHero ? (3.6 + Math.random() * 4.6) : (0.7 + Math.random() * 1.8),
        hero: isHero,
        color: starPalette[i % starPalette.length],
        phase: Math.random() * Math.PI * 2,
        twinkle: 1.8 + Math.random() * 3.0,
        delay: dist * 0.42 + Math.random() * 0.14
      });
    }

    // 挑选几对相近亮星，点亮后画极轻星座连线
    const heroStars = stars.filter((s) => s.hero);
    const links = [];
    for (let i = 0; i < heroStars.length; i++) {
      for (let j = i + 1; j < heroStars.length; j++) {
        const d = Math.hypot(heroStars[i].nx - heroStars[j].nx, heroStars[i].ny - heroStars[j].ny);
        if (d > 0.08 && d < 0.21 && links.length < 18) {
          links.push([heroStars[i], heroStars[j]]);
        }
      }
    }

    // 笔尖星尘粒子
    const sparks = [];
    function spawnSpark(x, y, boost) {
      const count = boost ? 4 : 2;
      for (let i = 0; i < count; i++) {
        const ang = Math.random() * Math.PI * 2;
        const spd = (boost ? 18 : 8) + Math.random() * (boost ? 48 : 26);
        sparks.push({
          x,
          y,
          vx: Math.cos(ang) * spd,
          vy: Math.sin(ang) * spd - 6,
          life: 0,
          maxLife: 0.45 + Math.random() * 0.55,
          size: 1.1 + Math.random() * 2.2,
          color: Math.random() < 0.45 ? '#ffffff' : (Math.random() < 0.5 ? '#f59ee8' : '#b794ff')
        });
      }
    }

    let wordImg = null;
    let crestImg = null;
    let rafId = 0;
    let finished = false;
    let startTs = 0;
    let lastTs = 0;
    let didBurst = false;

    function finish(immediate) {
      if (finished) return;
      finished = true;
      if (rafId) cancelAnimationFrame(rafId);
      window.removeEventListener('resize', resize);
      window.removeEventListener('keydown', onKey);
      overlay.removeEventListener('click', onClick);
      if (immediate) {
        if (overlay.parentNode) overlay.parentNode.removeChild(overlay);
        if (onDone) onDone();
      } else {
        overlay.style.opacity = '0';
        setTimeout(() => {
          if (overlay.parentNode) overlay.parentNode.removeChild(overlay);
          if (onDone) onDone();
        }, Math.round(T_FADE_DUR * 1000) + 40);
      }
      if (activeCleanup === cleanup) activeCleanup = null;
    }

    function onClick() {
      if (autoDismiss) finish(true);
    }
    function onKey(e) {
      if (!autoDismiss) return;
      if (e.key === 'Escape' || e.key === ' ' || e.key === 'Enter') finish(true);
    }

    function cleanup() { finish(true); }
    activeCleanup = cleanup;

    window.addEventListener('resize', resize);
    if (autoDismiss) {
      overlay.addEventListener('click', onClick);
      window.addEventListener('keydown', onKey);
    }

    function frame(ts) {
      if (finished) return;
      if (!startTs) {
        startTs = ts;
        lastTs = ts;
      }
      const dt = Math.min((ts - lastTs) / 1000, 0.05);
      lastTs = ts;
      const t = (ts - startTs) / 1000;

      ctx.clearRect(0, 0, vw, vh);

      const cx = vw * 0.5;
      const cy = vh * 0.51;

      // 1. 底层极微弱星云呼吸与点阵
      const nebulaAlpha = 0.22 + 0.12 * Math.sin(t * 1.4) + (t >= T_IGNITE ? 0.18 * easeOutCubic(clamp((t - T_IGNITE) / 0.7, 0, 1)) : 0);
      const neb = ctx.createRadialGradient(cx, cy - 20, 10, cx, cy - 20, Math.max(vw, vh) * 0.56);
      neb.addColorStop(0, `rgba(198, 120, 245, ${nebulaAlpha.toFixed(3)})`);
      neb.addColorStop(0.45, `rgba(104, 72, 188, ${(nebulaAlpha * 0.42).toFixed(3)})`);
      neb.addColorStop(1, 'rgba(7, 8, 13, 0)');
      ctx.fillStyle = neb;
      ctx.fillRect(0, 0, vw, vh);

      // 2. 群星点亮（点火前只有极淡底星，点火瞬间涟漪绽放）
      const igT = t - T_IGNITE;
      if (igT >= 0) {
        const waveR = easeOutCubic(clamp(igT / 0.95, 0, 1)) * Math.hypot(vw, vh) * 0.62;
        const waveAlpha = (1 - clamp(igT / 0.95, 0, 1)) * 0.42;
        if (waveAlpha > 0.01) {
          ctx.save();
          ctx.beginPath();
          ctx.arc(cx, cy, waveR, 0, Math.PI * 2);
          ctx.strokeStyle = `rgba(242, 178, 255, ${waveAlpha.toFixed(3)})`;
          ctx.lineWidth = 2.2;
          ctx.shadowColor = '#f472d0';
          ctx.shadowBlur = 18;
          ctx.stroke();
          ctx.restore();
        }
        // 星座微弱连线
        const linkProg = easeOutCubic(clamp((igT - 0.18) / 0.85, 0, 1));
        if (linkProg > 0.01) {
          ctx.save();
          ctx.strokeStyle = `rgba(216, 186, 255, ${(0.11 * linkProg).toFixed(3)})`;
          ctx.lineWidth = 0.8;
          for (let i = 0; i < links.length; i++) {
            const [a, b] = links[i];
            ctx.beginPath();
            ctx.moveTo(a.nx * vw, a.ny * vh);
            ctx.lineTo(b.nx * vw, b.ny * vh);
            ctx.stroke();
          }
          ctx.restore();
        }
      }

      for (let i = 0; i < stars.length; i++) {
        const s = stars[i];
        const sx = s.nx * vw;
        const sy = s.ny * vh;
        const baseGlow = 0.04 + 0.03 * Math.sin(t * s.twinkle + s.phase);
        let igniteGlow = 0;
        let popScale = 1;
        if (igT > s.delay) {
          const p = clamp((igT - s.delay) / 0.42, 0, 1);
          const ep = easeOutCubic(p);
          igniteGlow = ep * (0.68 + 0.28 * Math.sin(t * s.twinkle + s.phase));
          popScale = 1 + Math.sin(p * Math.PI) * (s.hero ? 0.55 : 0.35);
        }
        const alpha = clamp(baseGlow + igniteGlow, 0, 1);
        if (s.hero) {
          drawFourPointStar(ctx, sx, sy, s.size * popScale, s.color, alpha);
          if (igniteGlow > 0.25) {
            ctx.save();
            ctx.globalAlpha = alpha * 0.35;
            const g = ctx.createRadialGradient(sx, sy, 0, sx, sy, s.size * 3.1);
            g.addColorStop(0, s.color);
            g.addColorStop(1, 'rgba(0,0,0,0)');
            ctx.fillStyle = g;
            ctx.beginPath();
            ctx.arc(sx, sy, s.size * 3.1, 0, Math.PI * 2);
            ctx.fill();
            ctx.restore();
          }
        } else {
          ctx.save();
          ctx.globalAlpha = alpha;
          ctx.fillStyle = s.color;
          ctx.beginPath();
          ctx.arc(sx, sy, s.size * popScale, 0, Math.PI * 2);
          ctx.fill();
          ctx.restore();
        }
      }

      // 3. 凯尔特圣印（居中偏上柔和显现 + 细星轨光环）
      const crestSize = Math.min(92, Math.max(66, vw * 0.075));
      const crestY = cy - Math.min(118, vh * 0.16);
      const crestAlpha = easeOutCubic(clamp(t / Math.max(T_CREST_END, 0.25), 0, 1));
      const crestBoost = igT > 0 ? 1 + 0.05 * Math.sin(clamp(igT / 0.5, 0, 1) * Math.PI) : 1;
      if (crestImg) {
        ctx.save();
        ctx.translate(cx, crestY);
        // 细星环
        ctx.rotate(t * 0.14);
        ctx.strokeStyle = `rgba(218, 174, 255, ${(0.22 * crestAlpha).toFixed(3)})`;
        ctx.lineWidth = 1;
        ctx.setLineDash([3, 7]);
        ctx.beginPath();
        ctx.arc(0, 0, crestSize * 0.72, 0, Math.PI * 2);
        ctx.stroke();
        ctx.setLineDash([]);
        ctx.rotate(-t * 0.14);

        const s = crestSize * (0.9 + 0.1 * crestAlpha) * crestBoost;
        ctx.globalAlpha = crestAlpha * 0.96;
        ctx.shadowColor = 'rgba(232, 130, 245, 0.55)';
        ctx.shadowBlur = igT > 0 ? 28 : 14;
        ctx.drawImage(crestImg, -s / 2, -s / 2, s, s);
        ctx.restore();
      }

      // 4. 真实手写 Elysee 笔迹揭幕
      const wordW = Math.min(440, Math.max(250, vw * 0.36));
      const wordH = wordW * (443 / 680);
      const wordX = cx - wordW * 0.52;
      const wordY = cy - wordH * 0.36;

      if (wordImg) {
        const iw = Math.round(wordW * dpr);
        const ih = Math.round(wordH * dpr);
        if (offMask.width !== iw || offMask.height !== ih) {
          offMask.width = iw;
          offMask.height = ih;
        }
        mctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        mctx.clearRect(0, 0, wordW, wordH);

        const pE = easeInOutQuad(clamp((t - T_E_START) / (T_E_END - T_E_START), 0, 1));
        const pLy = easeInOutQuad(clamp((t - T_LY_START) / (T_LY_END - T_LY_START), 0, 1));
        const pShard = clamp((t - T_SHARD_START) / (T_SHARD_END - T_SHARD_START), 0, 1);

        // 在离屏遮罩上绘制已书写过的柔边粗笔迹，再用 source-in 精确揭开真实手写 PNG
        mctx.save();
        mctx.globalCompositeOperation = 'source-over';
        mctx.shadowColor = '#ffffff';
        mctx.shadowBlur = Math.max(6, wordW * 0.018);

        const brushE = wordW * 0.088;
        const brushLy = wordW * 0.095;
        if (pE > 0) strokeArcTo(mctx, ARC_E, pE, wordW, wordH, brushE);
        if (pLy > 0) strokeArcTo(mctx, ARC_LYSEE, pLy, wordW, wordH, brushLy);

        // 左侧三枚结晶菱片由上到下逐枚闪亮
        for (let i = 0; i < SHARDS.length; i++) {
          const sp = easeOutCubic(clamp((pShard - i * 0.24) / 0.48, 0, 1));
          if (sp > 0.01) {
            const sh = SHARDS[i];
            mctx.fillStyle = '#ffffff';
            mctx.beginPath();
            mctx.arc(sh.x * wordW, sh.y * wordH, sh.r * wordW * sp, 0, Math.PI * 2);
            mctx.fill();
          }
        }

        // 点亮群星后彻底补满整个手写字（防任何极细光晕边缘遗漏）
        if (igT > 0.08) {
          const fullA = clamp((igT - 0.08) / 0.28, 0, 1);
          mctx.fillStyle = `rgba(255,255,255,${fullA.toFixed(3)})`;
          mctx.fillRect(0, 0, wordW, wordH);
        }

        mctx.shadowBlur = 0;
        mctx.globalCompositeOperation = 'source-in';
        mctx.drawImage(wordImg, 0, 0, wordW, wordH);
        mctx.restore();

        // 把揭开的真实手写叠加到主画布（带点亮瞬间的微光增强）
        ctx.save();
        ctx.shadowColor = igT > 0 ? 'rgba(244, 134, 240, 0.85)' : 'rgba(216, 128, 245, 0.55)';
        ctx.shadowBlur = igT > 0 ? 22 : 10;
        ctx.drawImage(offMask, wordX, wordY, wordW, wordH);
        ctx.restore();

        // 星光笔尖位置与星尘轨迹
        let nib = null;
        if (pE > 0 && pE < 1) {
          nib = sampleArc(ARC_E, pE);
        } else if (pLy > 0 && pLy < 1) {
          nib = sampleArc(ARC_LYSEE, pLy);
        }
        if (nib) {
          const nx = wordX + nib[0] * wordW;
          const ny = wordY + nib[1] * wordH;
          spawnSpark(nx, ny, false);

          // 星光笔尖十字光芒
          ctx.save();
          const ng = ctx.createRadialGradient(nx, ny, 0, nx, ny, 22);
          ng.addColorStop(0, 'rgba(255, 255, 255, 0.98)');
          ng.addColorStop(0.35, 'rgba(247, 158, 242, 0.65)');
          ng.addColorStop(1, 'rgba(180, 120, 255, 0)');
          ctx.fillStyle = ng;
          ctx.beginPath();
          ctx.arc(nx, ny, 22, 0, Math.PI * 2);
          ctx.fill();
          drawFourPointStar(ctx, nx, ny, 10.5, '#ffffff', 0.98);
          ctx.restore();
        }

        // 末笔收锋爆发一束星尘
        if (!didBurst && igT >= 0) {
          didBurst = true;
          const tip = sampleArc(ARC_LYSEE, 1);
          const tx = wordX + tip[0] * wordW;
          const ty = wordY + tip[1] * wordH;
          for (let k = 0; k < 10; k++) spawnSpark(tx, ty, true);
        }
      }

      // 5. 更新并绘制笔尖星尘粒子
      for (let i = sparks.length - 1; i >= 0; i--) {
        const sp = sparks[i];
        sp.life += dt;
        if (sp.life >= sp.maxLife) {
          sparks.splice(i, 1);
          continue;
        }
        sp.x += sp.vx * dt;
        sp.y += sp.vy * dt;
        sp.vx *= 0.96;
        sp.vy *= 0.96;
        const a = 1 - sp.life / sp.maxLife;
        drawFourPointStar(ctx, sp.x, sp.y, sp.size * (0.6 + 0.6 * a), sp.color, a * 0.95);
      }

      // 6. 副标题淡入
      if (igT > 0.1) {
        const subA = easeOutCubic(clamp((igT - 0.1) / 0.55, 0, 1)) * 0.72;
        ctx.save();
        ctx.font = '300 12px "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif';
        ctx.fillStyle = `rgba(225, 210, 250, ${subA.toFixed(3)})`;
        ctx.textAlign = 'center';
        ctx.letterSpacing = '0.24em';
        ctx.fillText('账本为唯一真源 · 群星为你长明', cx, wordY + wordH + 22);
        ctx.restore();
      }

      if (autoDismiss && t >= T_FADE_START) {
        finish(false);
        return;
      }

      rafId = requestAnimationFrame(frame);
    }

    Promise.all([
      loadImage(baseAsset + 'elysee-wordmark.png'),
      loadImage(baseAsset + 'elysee-crest.png')
    ]).then(([wImg, cImg]) => {
      if (finished) return;
      wordImg = wImg;
      crestImg = cImg;
      rafId = requestAnimationFrame(frame);
    });

    return { stop: () => finish(true) };
  }

  window.ElyseeSplash = { play };

  // 自动在 Elysee 主页面冷启动播放一次（测试/减动效/URL带nosplash 自动跳过）
  if (typeof window !== 'undefined' && !window.__ELYS_SPLASH_MANUAL__) {
    const qs = window.location ? window.location.search : '';
    const reduce = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const disabled = (() => {
      try { return localStorage.getItem('elysee-splash') === 'off'; } catch { return false; }
    })();
    const alreadyPlayed = (() => {
      try { return sessionStorage.getItem('elysee-splash-played') === '1'; } catch { return false; }
    })();
    if (!window.__ELYS_NO_SPLASH__ && !reduce && !disabled && !alreadyPlayed && !/nosplash=1/.test(qs)) {
      try { sessionStorage.setItem('elysee-splash-played', '1'); } catch {}
      if (document.body) {
        play({ mode: 'app', assetBase: '/' });
      } else {
        document.addEventListener('DOMContentLoaded', () => play({ mode: 'app', assetBase: '/' }), { once: true });
      }
    }
  }
})();
