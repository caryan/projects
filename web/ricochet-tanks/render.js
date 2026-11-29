// Ricochet Tanks: drawing the arena on a canvas, plus the effects: explosion debris, a screen
// shake, shell trails, muzzle flashes, wrecks, and the power-ups (crates, mines, shields and
// the aim laser). Colours come from the page's CSS tokens, so
// it follows light and dark mode. Effects are worked out from what is drawn, so the guest gets
// them without any extra messages.

import {
    CELL, TANK_R, TANK_TYPES, BARREL, BULLET_R, BULLET_SPEED, CRATE_R, MINE_R, MINE_ARM_S, POWER, moveBullet,
} from './sim.js';

// How each tank type looks, by TANK_TYPES index: standard, scout (narrow, thin barrel, chevron),
// heavy (broad, thick barrel with a muzzle brake, square turret). The hull size comes from
// TANK_TYPES, since that is also what shells hit.
const TRAIL_S = 0.2;                 // how long a shell's trail lasts, seconds
const FLASH_S = 0.09;                // muzzle flash
const SHAKE_S = 0.35, SHAKE_PX = 7;  // screen shake when a tank is hit
const LASER_S = 1.6;                 // how far ahead the aim laser traces, in shell-seconds
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');

// A power's icon, centred on (x, y), about 2s across, stroked in the current strokeStyle.
//   laser: a bouncing path   spread: three rays fanning forward   shield: a shield   fast: a double chevron   mine: a spiked ball
function drawGlyph(c, kind, x, y, s) {
    c.save();
    c.translate(x, y);
    c.lineWidth = Math.max(1, s / 3.2);
    c.lineCap = 'round';
    c.lineJoin = 'round';
    c.beginPath();
    if (kind === POWER.laser) {
        c.moveTo(-s, s * 0.5); c.lineTo(-s * 0.2, -s * 0.6); c.lineTo(s * 0.5, s * 0.6); c.lineTo(s, -s * 0.2);
    } else if (kind === POWER.spread) {
        for (const a of [-0.5, 0, 0.5]) { c.moveTo(-s * 0.8, 0); c.lineTo(-s * 0.8 + Math.cos(a) * s * 1.8, Math.sin(a) * s * 1.8); }
    } else if (kind === POWER.shield) {
        c.moveTo(-s * 0.75, -s * 0.75); c.lineTo(s * 0.75, -s * 0.75); c.lineTo(s * 0.75, 0);
        c.quadraticCurveTo(s * 0.7, s * 0.65, 0, s); c.quadraticCurveTo(-s * 0.7, s * 0.65, -s * 0.75, 0); c.closePath();
    } else if (kind === POWER.fast) {
        c.moveTo(-s * 0.9, -s * 0.7); c.lineTo(-s * 0.15, 0); c.lineTo(-s * 0.9, s * 0.7);
        c.moveTo(0, -s * 0.7); c.lineTo(s * 0.75, 0); c.lineTo(0, s * 0.7);
    } else if (kind === POWER.mine) {
        c.arc(0, 0, s * 0.45, 0, Math.PI * 2);
        for (let k = 0; k < 4; k++) { const a = k * Math.PI / 2 + Math.PI / 4; c.moveTo(Math.cos(a) * s * 0.45, Math.sin(a) * s * 0.45); c.lineTo(Math.cos(a) * s, Math.sin(a) * s); }
    }
    c.stroke();
    c.restore();
}

const TANK_LOOKS = [
    { tread: 5, barrel: 4, turret: 6 },
    { tread: 4, barrel: 2.6, turret: 4.6, chevron: true },
    { tread: 6, barrel: 5.5, turret: 6.2, brake: true, squareTurret: true },
].map((look, k) => ({ ...look, len: TANK_TYPES[k].len, wid: TANK_TYPES[k].wid }));

export function createRenderer(canvas) {
    const ctx = canvas.getContext('2d');
    let palette = {};
    let debris = [];                 // { x, y, vx, vy, life, max, size, colour } or { ring, x, y, life, max }
    let trails = new Map();          // shell id → [{ x, y, t }], newest last
    let flashes = [0, 0];            // muzzle flash time left, per tank
    let shake = 0;                   // screen shake time left
    let clock = 0;                   // seconds of drawing, for trail ages and pulsing
    let walls = [];                  // this frame's walls, for the aim laser
    let pops = [];                   // { index, life }: shields bursting

    const readPalette = () => {
        const css = getComputedStyle(document.documentElement);
        const get = (name) => css.getPropertyValue(name).trim();
        palette = {
            ink: get('--ink'), inkSoft: get('--ink-soft'), surface: get('--surface'), faint: get('--line-faint'),
            flash: get('--warn'),
            tanks: [get('--copper'), get('--guest')],
        };
    };
    readPalette();
    const paletteListeners = [];
    matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
        readPalette();
        paletteListeners.forEach(callback => callback());
    });

    // Draws a tank of the given type at (t.x, t.y) facing t.a. Every type has the same collision
    // circle; the look just tells them apart at a glance.
    function drawTank(c, t, colour, type = 0) {
        const look = TANK_LOOKS[type] ?? TANK_LOOKS[0];
        const len = look.len, wid = look.wid, tread = look.tread;
        const rounded = (x, y, w, h, r) => { c.beginPath(); c.roundRect(x, y, w, h, r); c.fill(); };
        c.save();
        c.translate(t.x, t.y);
        c.rotate(t.a);
        c.fillStyle = palette.ink;                       // treads
        rounded(-len / 2, -wid / 2, len, tread, 2);
        rounded(-len / 2, wid / 2 - tread, len, tread, 2);
        c.fillStyle = colour;                            // hull
        rounded(-len / 2 + 2, -wid / 2 + tread - 2, len - 4, wid - 2 * tread + 4, 3);
        if (look.chevron) {                              // scout: a speed chevron on the back deck
            c.strokeStyle = palette.surface;
            c.lineWidth = 1.6;
            c.beginPath();
            c.moveTo(-len / 2 + 4, -3); c.lineTo(-len / 2 + 7.5, 0); c.lineTo(-len / 2 + 4, 3);
            c.stroke();
        }
        c.fillStyle = palette.ink;                       // barrel
        c.fillRect(0, -look.barrel / 2, BARREL + 1, look.barrel);
        if (look.brake) c.fillRect(BARREL - 3, -look.barrel / 2 - 1.5, 4, look.barrel + 3);   // heavy: muzzle brake
        c.beginPath();                                   // turret
        if (look.squareTurret) c.roundRect(-look.turret, -look.turret, 2 * look.turret, 2 * look.turret, 2.5);
        else c.arc(0, 0, look.turret, 0, Math.PI * 2);
        c.fillStyle = colour;
        c.fill();
        c.lineWidth = 1.5;
        c.strokeStyle = palette.ink;
        c.stroke();
        c.restore();
    }

    // A burnt-out hull where a tank was hit: a scorch mark and the tank in grey, turret askew.
    function drawWreck(t, type) {
        ctx.save();
        const scorch = ctx.createRadialGradient(t.x, t.y, 2, t.x, t.y, 26);
        scorch.addColorStop(0, palette.ink);
        scorch.addColorStop(1, 'transparent');
        ctx.globalAlpha = 0.22;
        ctx.fillStyle = scorch;
        ctx.beginPath();
        ctx.arc(t.x, t.y, 26, 0, Math.PI * 2);
        ctx.fill();
        ctx.globalAlpha = 0.6;
        drawTank(ctx, { x: t.x, y: t.y, a: t.a + 0.25 }, palette.inkSoft, type);
        ctx.restore();
    }

    // A fading line behind each shell, recorded from where it has been drawn.
    function drawTrails(bullets) {
        const live = new Set();
        for (const b of bullets) {
            if (b.id === undefined) continue;
            live.add(b.id);
            const points = trails.get(b.id) ?? [];
            points.push({ x: b.x, y: b.y, t: clock });
            while (points.length && clock - points[0].t > TRAIL_S) points.shift();
            trails.set(b.id, points);
        }
        for (const id of trails.keys()) if (!live.has(id)) trails.delete(id);
        ctx.strokeStyle = palette.ink;
        ctx.lineCap = 'butt';
        for (const points of trails.values()) {
            for (let i = 1; i < points.length; i++) {
                const fade = 1 - (clock - points[i].t) / TRAIL_S;
                ctx.globalAlpha = 0.35 * fade;
                ctx.lineWidth = BULLET_R * (0.4 + 0.9 * fade);
                ctx.beginPath();
                ctx.moveTo(points[i - 1].x, points[i - 1].y);
                ctx.lineTo(points[i].x, points[i].y);
                ctx.stroke();
            }
        }
        ctx.globalAlpha = 1;
    }

    // A crate on the floor: a box with its power's icon, gently pulsing.
    function drawCrate(crate) {
        const size = CRATE_R * (1.05 + 0.08 * Math.sin(clock * 4 + crate.id));
        ctx.fillStyle = palette.faint;
        ctx.fillRect(crate.x - size + 1.5, crate.y - size + 1.5, size * 2, size * 2);
        ctx.fillStyle = palette.surface;
        ctx.strokeStyle = palette.flash;
        ctx.lineWidth = 1.6;
        ctx.beginPath();
        ctx.roundRect(crate.x - size, crate.y - size, size * 2, size * 2, 2.5);
        ctx.fill();
        ctx.stroke();
        ctx.strokeStyle = palette.ink;
        drawGlyph(ctx, crate.kind, crate.x, crate.y, size * 0.55);
    }

    // A mine in its owner's colour: faint while it arms, then solid with a blinking light.
    function drawMine(mine, armed) {
        ctx.save();
        ctx.globalAlpha = armed ? 1 : 0.45;
        ctx.fillStyle = palette.tanks[mine.owner];
        ctx.strokeStyle = palette.ink;
        ctx.lineWidth = 1.2;
        ctx.beginPath();
        for (let k = 0; k < 8; k++) {                 // spikes
            const a = k * Math.PI / 4;
            ctx.moveTo(mine.x + Math.cos(a) * (MINE_R - 2), mine.y + Math.sin(a) * (MINE_R - 2));
            ctx.lineTo(mine.x + Math.cos(a) * (MINE_R + 1), mine.y + Math.sin(a) * (MINE_R + 1));
        }
        ctx.stroke();
        ctx.beginPath();
        ctx.arc(mine.x, mine.y, MINE_R - 2, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
        if (armed && Math.sin(clock * 8 + mine.id) > 0) {
            ctx.fillStyle = palette.flash;
            ctx.beginPath();
            ctx.arc(mine.x, mine.y, 1.6, 0, Math.PI * 2);
            ctx.fill();
        }
        ctx.restore();
    }

    // The aim laser: where a shell fired now would go, bounces and all.
    function drawLaser(t, index) {
        const shell = { x: t.x, y: t.y, vx: Math.cos(t.a) * BULLET_SPEED, vy: Math.sin(t.a) * BULLET_SPEED };
        moveBullet(walls, shell, BARREL / BULLET_SPEED);
        ctx.save();
        ctx.strokeStyle = palette.tanks[index];
        ctx.globalAlpha = 0.6;
        ctx.lineWidth = 1.3;
        ctx.setLineDash([4, 4]);
        ctx.lineDashOffset = -clock * 30;
        ctx.beginPath();
        ctx.moveTo(shell.x, shell.y);
        for (let n = 0; n < LASER_S * 60; n++) {
            moveBullet(walls, shell, 1 / 60);
            ctx.lineTo(shell.x, shell.y);
        }
        ctx.stroke();
        ctx.restore();
    }

    // A ring round a shielded tank.
    function drawShield(t, index) {
        ctx.save();
        ctx.strokeStyle = palette.tanks[index];
        ctx.globalAlpha = 0.55 + 0.2 * Math.sin(clock * 5);
        ctx.lineWidth = 1.8;
        ctx.beginPath();
        ctx.arc(t.x, t.y, 20, 0, Math.PI * 2);
        ctx.stroke();
        ctx.restore();
    }

    // A row of dots under a tank, one per shell it may have in the air: filled for the shells it
    // can still fire, hollow for those flying. Not turned with the tank, so it always reads left to right.
    function drawShellsLeft(t, index, type, bullets, powers) {
        const total = (TANK_TYPES[type] ?? TANK_TYPES[0]).shells;
        const flying = bullets.reduce((n, b) => n + (b.owner === index ? 1 : 0), 0);
        const gap = 5.2, r = 1.8, y = t.y + 22;
        const left = t.x - (total - 1) * gap / 2;
        const power = powers?.[index];
        if (power) {                                       // the power it holds, after the dots
            ctx.strokeStyle = palette.flash;
            drawGlyph(ctx, power.kind, left + total * gap + 2, y, 3.2);
        }
        ctx.lineWidth = 0.9;
        for (let n = 0; n < total; n++) {
            ctx.beginPath();
            ctx.arc(left + n * gap, y, r, 0, Math.PI * 2);
            if (n < total - flying) {
                ctx.fillStyle = palette.tanks[index];
                ctx.fill();
            } else {
                ctx.strokeStyle = palette.inkSoft;
                ctx.stroke();
            }
        }
    }

    // A bright burst at the muzzle, following the tank while it fades.
    function drawFlash(t, timeLeft) {
        const fade = timeLeft / FLASH_S;
        ctx.save();
        ctx.translate(t.x, t.y);
        ctx.rotate(t.a);
        ctx.translate(BARREL + 3, 0);
        ctx.globalAlpha = fade;
        ctx.fillStyle = palette.flash;
        ctx.beginPath();
        for (let i = 0; i < 10; i++) {              // a small spiky star
            const angle = (i / 10) * Math.PI * 2, r = i % 2 ? 2.2 : 4 + 3 * fade;
            ctx.lineTo(Math.cos(angle) * r * 1.3, Math.sin(angle) * r);
        }
        ctx.closePath();
        ctx.fill();
        ctx.restore();
    }

    // A small label centred along the top edge of the arena, pulsing.
    function drawNotice(text, w) {
        const scale = Math.max(0.7, Math.min(1.3, w / 900));
        ctx.save();
        ctx.font = `500 ${Math.round(12 * scale)}px "IBM Plex Mono", monospace`;
        const boxW = ctx.measureText(text).width + 20 * scale, boxH = 19 * scale;
        const x = (w - boxW) / 2, y = 1;
        ctx.globalAlpha = 0.8 + 0.2 * Math.sin(clock * 6);
        ctx.fillStyle = palette.surface;
        ctx.fillRect(x, y, boxW, boxH);
        ctx.strokeStyle = palette.flash;
        ctx.lineWidth = 1.5;
        ctx.strokeRect(x, y, boxW, boxH);
        ctx.fillStyle = palette.flash;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(text, w / 2, y + boxH / 2 + 1);
        ctx.restore();
    }

    function drawBanner({ title, subtitle }, w, h) {
        const scale = Math.max(0.7, Math.min(1.4, w / 900));
        const titleFont = `500 ${Math.round(30 * scale)}px "IBM Plex Mono", monospace`;
        const subFont = `${Math.round(15 * scale)}px "IBM Plex Mono", monospace`;
        ctx.save();
        ctx.font = titleFont;
        const titleWidth = ctx.measureText(title).width;
        ctx.font = subFont;
        const subWidth = subtitle ? ctx.measureText(subtitle).width : 0;
        const boxW = Math.max(titleWidth, subWidth) + 48 * scale, boxH = (subtitle ? 92 : 64) * scale;
        const x = (w - boxW) / 2, y = (h - boxH) / 2;
        ctx.fillStyle = palette.faint;                   // the site's offset shadow
        ctx.fillRect(x + 4, y + 4, boxW, boxH);
        ctx.fillStyle = palette.surface;
        ctx.fillRect(x, y, boxW, boxH);
        ctx.strokeStyle = palette.ink;
        ctx.lineWidth = 1.5;
        ctx.strokeRect(x, y, boxW, boxH);
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillStyle = palette.ink;
        ctx.font = titleFont;
        ctx.fillText(title, w / 2, y + (subtitle ? 34 : 32) * scale);
        if (subtitle) {
            ctx.fillStyle = palette.inkSoft;
            ctx.font = subFont;
            ctx.fillText(subtitle, w / 2, y + 66 * scale);
        }
        ctx.restore();
    }

    return {
        explode(index, x, y) {
            for (let i = 0; i < 28; i++) {
                const angle = Math.random() * Math.PI * 2, speed = 40 + Math.random() * 140, life = 0.5 + Math.random() * 0.8;
                debris.push({
                    x, y, vx: Math.cos(angle) * speed, vy: Math.sin(angle) * speed, life, max: life,
                    size: 2 + Math.random() * 4, colour: i % 3 ? palette.tanks[index] : palette.ink,
                });
            }
            debris.push({ ring: true, x, y, life: 0.45, max: 0.45 });
            if (!reducedMotion.matches) shake = SHAKE_S;
        },

        // A mine going off: dark shrapnel and a ring.
        blast(x, y) {
            for (let i = 0; i < 16; i++) {
                const angle = Math.random() * Math.PI * 2, speed = 40 + Math.random() * 110, life = 0.3 + Math.random() * 0.5;
                debris.push({
                    x, y, vx: Math.cos(angle) * speed, vy: Math.sin(angle) * speed, life, max: life,
                    size: 1.5 + Math.random() * 3, colour: i % 2 ? palette.flash : palette.ink,
                });
            }
            debris.push({ ring: true, x, y, life: 0.35, max: 0.35 });
            if (!reducedMotion.matches) shake = Math.max(shake, SHAKE_S * 0.6);
        },

        // Sudden death: a wall segment falling to rubble.
        crumble(rect) {
            const long = Math.max(rect.w, rect.h);
            for (let i = 0; i < Math.round(long / 2.5); i++) {
                const along = Math.random(), angle = Math.random() * Math.PI * 2, speed = 10 + Math.random() * 45, life = 0.4 + Math.random() * 0.6;
                debris.push({
                    x: rect.x + (rect.w > rect.h ? along * rect.w : rect.w / 2), y: rect.y + (rect.h > rect.w ? along * rect.h : rect.h / 2),
                    vx: Math.cos(angle) * speed, vy: Math.sin(angle) * speed, life, max: life, size: 1.5 + Math.random() * 3, colour: palette.ink,
                });
            }
        },

        // A shield soaking up a hit: a ring that bursts outwards from the tank.
        shieldPop(index) { pops.push({ index, life: 0.4 }); },

        muzzleFlash(index) { flashes[index] = FLASH_S; },

        clearEffects() { debris = []; trails = new Map(); flashes = [0, 0]; shake = 0; pops = []; },

        // A tank on its own small canvas, for the tank picker. Re-call after a palette change.
        drawPreview(preview, type, index) {
            const dpr = window.devicePixelRatio || 1;
            const w = preview.clientWidth || 64, h = preview.clientHeight || 44;
            preview.width = Math.round(w * dpr);
            preview.height = Math.round(h * dpr);
            const c = preview.getContext('2d');
            const s = Math.min(w, h) / 30;
            c.setTransform(dpr * s, 0, 0, dpr * s, 0, 0);
            c.clearRect(0, 0, w / s, h / s);
            drawTank(c, { x: w / s / 2 - 4, y: h / s / 2, a: 0 }, palette.tanks[index], type);
        },

        onPaletteChange(callback) { paletteListeners.push(callback); },

        // maze/walls: the round's maze; view: { tanks, bullets, types, … } or null;
        // banner: { title, subtitle } or null; notice: a line of text over the top of the arena, or null
        draw(maze, mazeWalls, view, banner, dt, notice = null) {
            walls = mazeWalls;
            clock += dt;
            pops = pops.filter(p => (p.life -= dt) > 0);
            flashes = flashes.map(f => Math.max(0, f - dt));
            shake = Math.max(0, shake - dt);
            for (const p of debris) {
                p.life -= dt;
                if (p.ring) continue;
                p.x += p.vx * dt; p.y += p.vy * dt;
                p.vx *= 1 - 3 * dt; p.vy *= 1 - 3 * dt;
            }
            debris = debris.filter(p => p.life > 0);

            // Keep the backing store matched to the on-screen size.
            const dpr = window.devicePixelRatio || 1;
            const w = canvas.clientWidth, h = canvas.clientHeight;
            if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
                canvas.width = Math.round(w * dpr);
                canvas.height = Math.round(h * dpr);
            }
            ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
            ctx.clearRect(0, 0, w, h);
            if (maze) {
                const worldW = maze.cols * CELL, worldH = maze.rows * CELL, margin = 16;
                const s = Math.min(w / (worldW + 2 * margin), h / (worldH + 2 * margin));
                ctx.save();
                const jolt = SHAKE_PX * (shake / SHAKE_S) ** 2;
                ctx.translate((w - worldW * s) / 2 + (Math.random() * 2 - 1) * jolt, (h - worldH * s) / 2 + (Math.random() * 2 - 1) * jolt);
                ctx.scale(s, s);
                // Floor: a faint cell grid, like the paper behind it
                ctx.strokeStyle = palette.faint;
                ctx.lineWidth = 1 / s;
                ctx.beginPath();
                for (let c = 1; c < maze.cols; c++) { ctx.moveTo(c * CELL, 0); ctx.lineTo(c * CELL, worldH); }
                for (let r = 1; r < maze.rows; r++) { ctx.moveTo(0, r * CELL); ctx.lineTo(worldW, r * CELL); }
                ctx.stroke();
                // Walls, with the offset shadow
                ctx.fillStyle = palette.faint;
                for (const r of mazeWalls) ctx.fillRect(r.x + 2, r.y + 2, r.w, r.h);
                ctx.fillStyle = palette.ink;
                for (const r of mazeWalls) ctx.fillRect(r.x, r.y, r.w, r.h);
                if (view) {
                    view.tanks.forEach((t, i) => { if (!t.alive) drawWreck(t, view.types?.[i]); });
                    view.crates?.forEach(drawCrate);
                    view.mines?.forEach(m => drawMine(m, m.armed ?? m.age >= MINE_ARM_S));   // guest view: armed; host: age
                    drawTrails(view.bullets);
                    view.tanks.forEach((t, i) => {
                        if (!t.alive) return;
                        if (view.powers?.[i]?.kind === POWER.laser) drawLaser(t, i);
                        drawTank(ctx, t, palette.tanks[i], view.types?.[i]);
                        drawShellsLeft(t, i, view.types?.[i], view.bullets, view.powers);
                        if (view.powers?.[i]?.kind === POWER.shield) drawShield(t, i);
                        if (flashes[i] > 0) drawFlash(t, flashes[i]);
                    });
                    for (const pop of pops) {                    // shields bursting
                        const t = view.tanks[pop.index], fade = pop.life / 0.4;
                        ctx.save();
                        ctx.globalAlpha = fade;
                        ctx.strokeStyle = palette.tanks[pop.index];
                        ctx.lineWidth = 2.5;
                        ctx.beginPath();
                        ctx.arc(t.x, t.y, 20 + (1 - fade) * 18, 0, Math.PI * 2);
                        ctx.stroke();
                        ctx.restore();
                    }
                    ctx.fillStyle = palette.ink;
                    for (const b of view.bullets) {
                        ctx.beginPath();
                        ctx.arc(b.x, b.y, BULLET_R + 0.4, 0, Math.PI * 2);
                        ctx.fill();
                    }
                }
                for (const p of debris) {
                    const fade = p.life / p.max;
                    ctx.globalAlpha = fade;
                    if (p.ring) {
                        ctx.strokeStyle = palette.ink;
                        ctx.lineWidth = 2;
                        ctx.beginPath();
                        ctx.arc(p.x, p.y, TANK_R + (1 - fade) * 34, 0, Math.PI * 2);
                        ctx.stroke();
                    } else {
                        ctx.fillStyle = p.colour;
                        ctx.fillRect(p.x - p.size / 2, p.y - p.size / 2, p.size, p.size);
                    }
                }
                ctx.globalAlpha = 1;
                ctx.restore();
            }
            if (notice && maze) drawNotice(notice, w);
            if (banner) drawBanner(banner, w, h);
        },
    };
}
