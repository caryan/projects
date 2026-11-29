// Ricochet Tanks: the rules, maze and physics. No DOM, no networking, so it runs the same
// on the host, in one-keyboard mode, and in tests. The guest never runs step(): it only
// draws what the host sends.

export const CELL = 60;              // world units per maze cell
export const WALL = 4;               // wall thickness
export const TANK_R = 13;            // tank radius for bumping into walls and each other
export const BARREL = 17;            // tank centre to muzzle
export const REVERSE = 0.7;          // reversing is slower
export const BULLET_R = 2.6;
export const BULLET_SPEED = 165;
export const BULLET_LIFE = 9;        // seconds
export const MAX_PENDING_FIRE = 3;   // queued shots per tank
export const READY_S = 1.0;          // frozen "Round N" banner at the start of a round
export const END_S = 2.6;            // time between the first hit and the next round
export const OVER_LOCK_S = 1.5;      // after a match is won, fire presses wait this long before a rematch
export const STEP = 1 / 120;         // fixed simulation step, seconds
export const SUDDEN_DEATH_S = 40;    // this long into a round, inner walls start to crumble
export const CRUMBLE_EVERY_S = 1.2;  // one more every this often
export const MAZE_SIZES = [[7, 5], [8, 5], [8, 6], [9, 6], [10, 6], [10, 7]];
export const PHASE = { READY: 0, PLAY: 1, END: 2, OVER: 3 };
export const MATCH_TARGETS = [3, 5, 10, 0];   // points to win a match; 0 is endless
export const DEFAULT_TARGET = 5;
export const isTarget = (n) => MATCH_TARGETS.includes(n);

// The tanks a player can pick, by index (the index is what goes over the link). They trade
// speed for firepower, with the same shells; the hull is what a shell has to touch to hit,
// so the narrow Scout is a smaller target and the broad Heavy a bigger one.
//   speed: units per second   turn: radians per second   shells: how many it can have in the air at once
//   len, wid: the hull, front to back and side to side
export const TANK_TYPES = [
    { name: 'Standard', blurb: 'The all-rounder', speed: 100, turn: 3.4, shells: 5, len: 26, wid: 20 },
    { name: 'Scout', blurb: 'Fast and narrow, but only three shells', speed: 130, turn: 4.0, shells: 3, len: 26, wid: 16 },
    { name: 'Heavy', blurb: 'Slow and broad, but seven shells', speed: 75, turn: 2.9, shells: 7, len: 27, wid: 23 },
];
export const MAX_SHELLS = Math.max(...TANK_TYPES.map(t => t.shells));
export const isTankType = (k) => Number.isInteger(k) && k >= 0 && k < TANK_TYPES.length;
export const typeOf = (game, index) => TANK_TYPES[game.tankTypes[index]] ?? TANK_TYPES[0];

// Power-ups, by index (the index is what goes over the link). Crates turn up during a round;
// driving over one gives that tank its power, replacing any it had, until it runs out or the
// round ends. Timed powers last `seconds`; counted ones have `uses`.
export const POWERS = [
    { key: 'laser', name: 'Aim laser', short: 'Laser', seconds: 10 },
    { key: 'spread', name: 'Spread shot', short: 'Spread', uses: 3 },
    { key: 'shield', name: 'Shield', short: 'Shield', uses: 1 },
    { key: 'fast', name: 'Fast shells', short: 'Fast', seconds: 10 },
    { key: 'mine', name: 'Mines', short: 'Mines', uses: 3 },
];
export const POWER = Object.fromEntries(POWERS.map((p, k) => [p.key, k]));
export const isPower = (k) => Number.isInteger(k) && k >= 0 && k < POWERS.length;
export const CRATE_R = 8;                  // crate pickup radius
export const CRATE_FIRST_S = 3;            // first crate this long into a round
export const CRATE_EVERY_S = 6;            // then another this often
export const MAX_CRATES = 2;               // on the floor at once
export const SPREAD_ANGLE = 0.2;           // radians between the spread shot's shells
export const FAST_SHELLS = 1.6;            // fast shells' speed, times the normal
export const MINE_R = 6;                   // a mine goes off when a hull comes this close
export const MINE_ARM_S = 1.0;             // a dropped mine is harmless this long
export const MAX_MINES = 30;

const rand = (n) => Math.floor(Math.random() * n);
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

export function createGame() {
    return {
        round: 0,
        maze: null,                  // { cols, rows, h, v }: h[r][c] wall above cell, v[r][c] wall left of cell
        walls: [],                   // axis-aligned rectangles built from the maze
        tanks: [],                   // { x, y, a, alive }; index 0 copper (host), 1 blue (guest)
        tankTypes: [0, 0],           // index into TANK_TYPES per tank, fixed for a match
        bullets: [],                 // { id, owner, x, y, vx, vy, age, armed }
        nextBulletId: 1,
        pendingFire: [0, 0],         // shots waiting for the next step, per tank
        scores: [0, 0],
        target: DEFAULT_TARGET,      // points to win the match (0: endless)
        lastResult: null,            // null (no round yet), -1 draw, or the winning tank index
        phase: PHASE.READY,
        phaseTime: 0,
        powerUps: true,              // whether crates turn up, fixed for a match
        crates: [],                  // { id, kind, x, y }
        mines: [],                   // { id, owner, x, y, age, clear }; clear once its owner has driven off it
        powers: [null, null],        // per tank: null or { kind, left } (seconds or uses)
        nextCrateIn: CRATE_FIRST_S,
        nextCrumbleIn: 0,            // sudden death: seconds until the next wall crumbles
    };
}

// ————— Maze —————
// Depth-first "recursive backtracker" walk, which joins every cell with exactly one route,
// then a quarter of the remaining inner walls knocked out to make loops.
export function makeMaze(cols, rows) {
    const h = Array.from({ length: rows + 1 }, () => Array(cols).fill(1));
    const v = Array.from({ length: rows }, () => Array(cols + 1).fill(1));
    const seen = Array.from({ length: rows }, () => Array(cols).fill(false));
    const start = [rand(cols), rand(rows)];
    seen[start[1]][start[0]] = true;
    const stack = [start];
    while (stack.length) {
        const [c, r] = stack[stack.length - 1];
        const options = [];
        if (r > 0 && !seen[r - 1][c]) options.push([c, r - 1, () => { h[r][c] = 0; }]);
        if (r < rows - 1 && !seen[r + 1][c]) options.push([c, r + 1, () => { h[r + 1][c] = 0; }]);
        if (c > 0 && !seen[r][c - 1]) options.push([c - 1, r, () => { v[r][c] = 0; }]);
        if (c < cols - 1 && !seen[r][c + 1]) options.push([c + 1, r, () => { v[r][c + 1] = 0; }]);
        if (!options.length) { stack.pop(); continue; }
        const [nc, nr, knockDown] = options[rand(options.length)];
        knockDown();
        seen[nr][nc] = true;
        stack.push([nc, nr]);
    }
    // Inner walls still standing (the border is never touched).
    const inner = [];
    for (let r = 1; r < rows; r++) for (let c = 0; c < cols; c++) if (h[r][c]) inner.push(() => { h[r][c] = 0; });
    for (let r = 0; r < rows; r++) for (let c = 1; c < cols; c++) if (v[r][c]) inner.push(() => { v[r][c] = 0; });
    for (let n = Math.round(inner.length * 0.25); n > 0; n--) inner.splice(rand(inner.length), 1)[0]();
    return { cols, rows, h, v };
}

// Sudden death: knock out one random inner wall segment (never the border), so a stand-off
// can't last for ever. Returns the segment's rectangle, or null when none are left.
export function crumbleWall(game) {
    const { cols, rows, h, v } = game.maze;
    const standing = [];
    for (let r = 1; r < rows; r++) for (let c = 0; c < cols; c++) if (h[r][c]) standing.push(['h', r, c]);
    for (let r = 0; r < rows; r++) for (let c = 1; c < cols; c++) if (v[r][c]) standing.push(['v', r, c]);
    if (!standing.length) return null;
    const [kind, r, c] = standing[rand(standing.length)];
    (kind === 'h' ? h : v)[r][c] = 0;
    game.walls = buildWalls(game.maze);
    return segmentRect(kind, r, c);
}

// The rectangle of one wall segment: h[r][c] runs along the top of cell (c, r), v[r][c] down its left.
export const segmentRect = (kind, r, c) => (kind === 'h'
    ? { x: c * CELL, y: r * CELL - WALL / 2, w: CELL, h: WALL }
    : { x: c * CELL - WALL / 2, y: r * CELL, w: WALL, h: CELL });

// Runs of wall segments along one grid line become one rectangle each. Rectangles overhang
// the cell edge by half a wall, so corners are closed and neighbours overlap.
export function buildWalls({ cols, rows, h, v }) {
    const rects = [];
    const half = WALL / 2;
    for (let r = 0; r <= rows; r++) {
        for (let c = 0; c < cols;) {
            if (!h[r][c]) { c++; continue; }
            const from = c;
            while (c < cols && h[r][c]) c++;
            rects.push({ x: from * CELL - half, y: r * CELL - half, w: (c - from) * CELL + WALL, h: WALL });
        }
    }
    for (let c = 0; c <= cols; c++) {
        for (let r = 0; r < rows;) {
            if (!v[r][c]) { r++; continue; }
            const from = r;
            while (r < rows && v[r][c]) r++;
            rects.push({ x: c * CELL - half, y: from * CELL - half, w: WALL, h: (r - from) * CELL + WALL });
        }
    }
    return rects;
}

// Two cells well apart, each tank facing an open side of its cell.
export function spawnTanks({ cols, rows, h, v }) {
    const minDistance = Math.max(3, Math.floor((cols + rows) / 2));
    let a, b, tries = 0;
    do {
        a = [rand(cols), rand(rows)];
        b = [rand(cols), rand(rows)];
    } while (Math.abs(a[0] - b[0]) + Math.abs(a[1] - b[1]) < minDistance && ++tries < 500);
    return [a, b].map(([c, r]) => {
        const open = [];
        if (!v[r][c + 1]) open.push(0);
        if (!h[r + 1][c]) open.push(Math.PI / 2);
        if (!v[r][c]) open.push(Math.PI);
        if (!h[r][c]) open.push(-Math.PI / 2);
        return { x: (c + 0.5) * CELL, y: (r + 0.5) * CELL, a: open[rand(open.length)] ?? 0, alive: true };
    });
}

export function newRound(game) {
    const [cols, rows] = MAZE_SIZES[rand(MAZE_SIZES.length)];
    game.maze = makeMaze(cols, rows);
    game.walls = buildWalls(game.maze);
    game.tanks = spawnTanks(game.maze);
    game.bullets = [];
    game.pendingFire = [0, 0];
    game.crates = [];
    game.mines = [];
    game.powers = [null, null];
    game.nextCrateIn = CRATE_FIRST_S;
    game.nextCrumbleIn = 0;
    game.round++;
    game.phase = PHASE.READY;
    game.phaseTime = 0;
}

// tankTypes: each player's pick from TANK_TYPES; target: points to win; powerUps: whether
// crates turn up. All default to the last match's, which is what a rematch uses.
export function newMatch(game, tankTypes = game.tankTypes, target = game.target, powerUps = game.powerUps) {
    game.tankTypes = tankTypes.map(k => (isTankType(k) ? k : 0));
    game.target = isTarget(target) ? target : DEFAULT_TARGET;
    game.powerUps = !!powerUps;
    game.scores = [0, 0];
    game.lastResult = null;
    game.round = 0;
    newRound(game);
}

// The tank that has won the match, or -1 while it's still on (or endless).
export const matchWinner = (game) => (game.target ? game.scores.findIndex(s => s >= game.target) : -1);

export function queueFire(game, index) {
    game.pendingFire[index] = Math.min(MAX_PENDING_FIRE, game.pendingFire[index] + 1);
}

// ————— Physics —————
// Push a circle out of every wall it overlaps (a few passes settle corners).
export function pushOutOfWalls(walls, t) {
    for (let pass = 0; pass < 3; pass++) {
        for (const w of walls) {
            const cx = clamp(t.x, w.x, w.x + w.w), cy = clamp(t.y, w.y, w.y + w.h);
            const dx = t.x - cx, dy = t.y - cy;
            const d2 = dx * dx + dy * dy;
            if (d2 >= TANK_R * TANK_R) continue;
            if (d2 > 1e-9) {
                const d = Math.sqrt(d2);
                t.x += dx / d * (TANK_R - d);
                t.y += dy / d * (TANK_R - d);
            } else {
                // Centre inside the wall: leave by the shortest way out.
                const exits = [[t.x - w.x + TANK_R, -1, 0], [w.x + w.w - t.x + TANK_R, 1, 0], [t.y - w.y + TANK_R, 0, -1], [w.y + w.h - t.y + TANK_R, 0, 1]];
                const [dist, ex, ey] = exits.sort((p, q) => p[0] - q[0])[0];
                t.x += ex * dist;
                t.y += ey * dist;
            }
        }
    }
}

// Earliest wall a moving point (the shell's centre) would hit within displacement (dx, dy),
// against walls grown by the shell's radius. A slab test per rectangle; returns the fraction
// of the move travelled and the face normal, or null.
function sweep(walls, px, py, dx, dy) {
    let best = null;
    for (const w of walls) {
        const minX = w.x - BULLET_R, maxX = w.x + w.w + BULLET_R;
        const minY = w.y - BULLET_R, maxY = w.y + w.h + BULLET_R;
        if (px > minX && px < maxX && py > minY && py < maxY) continue; // already inside: let it out
        let enterX, exitX, enterY, exitY;
        if (dx === 0) {
            if (px <= minX || px >= maxX) continue;
            enterX = -Infinity; exitX = Infinity;
        } else {
            const t1 = (minX - px) / dx, t2 = (maxX - px) / dx;
            enterX = Math.min(t1, t2); exitX = Math.max(t1, t2);
        }
        if (dy === 0) {
            if (py <= minY || py >= maxY) continue;
            enterY = -Infinity; exitY = Infinity;
        } else {
            const t1 = (minY - py) / dy, t2 = (maxY - py) / dy;
            enterY = Math.min(t1, t2); exitY = Math.max(t1, t2);
        }
        const enter = Math.max(enterX, enterY), exit = Math.min(exitX, exitY);
        if (enter > exit || enter < 0 || enter > 1) continue;
        if (!best || enter < best.t) {
            best = enterX > enterY ? { t: enter, nx: -Math.sign(dx), ny: 0 } : { t: enter, nx: 0, ny: -Math.sign(dy) };
        }
    }
    return best;
}

// Move a shell for dt seconds, reflecting off each wall it meets along the way, so a fast
// shell can never tunnel through a wall or a corner.
export function moveBullet(walls, b, dt) {
    let dx = b.vx * dt, dy = b.vy * dt;
    for (let bounce = 0; bounce < 6; bounce++) {
        const hit = sweep(walls, b.x, b.y, dx, dy);
        if (!hit) { b.x += dx; b.y += dy; return; }
        const rest = 1 - hit.t;
        b.x += dx * hit.t + hit.nx * 1e-3;
        b.y += dy * hit.t + hit.ny * 1e-3;
        if (hit.nx) { b.vx = -b.vx; dx = -dx * rest; dy *= rest; }
        else { b.vy = -b.vy; dy = -dy * rest; dx *= rest; }
    }
}

// Does a shell centred at (x, y) touch tank t's hull? The hull is the rectangle the tank is
// drawn as, turned to its heading, so a shell hits exactly when it looks like it does. Mines
// use it too, with their own radius r.
export function shellHitsTank(t, type, x, y, r = BULLET_R) {
    const dx = x - t.x, dy = y - t.y;
    const cos = Math.cos(t.a), sin = Math.sin(t.a);
    const along = dx * cos + dy * sin, across = dy * cos - dx * sin;   // in the tank's own frame
    const outX = Math.max(0, Math.abs(along) - type.len / 2), outY = Math.max(0, Math.abs(across) - type.wid / 2);
    return outX * outX + outY * outY < r * r;
}

// Spend one use of a counted power.
function usePower(game, index) {
    const power = game.powers[index];
    if (power && --power.left <= 0) game.powers[index] = null;
}

function fire(game, index, events) {
    const t = game.tanks[index];
    if (!t.alive) return;
    const power = game.powers[index];
    if (power?.kind === POWER.mine) {
        // Mines aren't shells, so the shell limit doesn't apply.
        if (game.mines.length >= MAX_MINES) return;
        game.mines.push({ id: game.nextBulletId++, owner: index, x: t.x, y: t.y, age: 0, clear: false });
        usePower(game, index);
        events.mineDropped?.(index);
        return;
    }
    // The spread shot needs one free slot; all three shells then count against the limit.
    if (game.bullets.filter(b => b.owner === index).length >= typeOf(game, index).shells) return;
    const speed = BULLET_SPEED * (power?.kind === POWER.fast ? FAST_SHELLS : 1);
    const angles = power?.kind === POWER.spread ? [t.a - SPREAD_ANGLE, t.a, t.a + SPREAD_ANGLE] : [t.a];
    for (const a of angles) {
        const b = {
            id: game.nextBulletId++, owner: index, x: t.x, y: t.y,
            vx: Math.cos(a) * speed, vy: Math.sin(a) * speed, age: 0, armed: false,
        };
        // Trace from the tank's centre to the muzzle, so a barrel through a wall bounces instead.
        moveBullet(game.walls, b, BARREL / speed);
        game.bullets.push(b);
    }
    if (power?.kind === POWER.spread) usePower(game, index);
    events.fired?.(index);
}

// A crate in a random cell at least two cells from both tanks, and not on another crate.
function spawnCrate(game) {
    const { cols, rows } = game.maze;
    const cellOf = (x, y) => [Math.floor(x / CELL), Math.floor(y / CELL)];
    const tankCells = game.tanks.map(t => cellOf(t.x, t.y));
    const free = [];
    for (let r = 0; r < rows; r++) {
        for (let c = 0; c < cols; c++) {
            if (tankCells.some(([tc, tr]) => Math.abs(tc - c) + Math.abs(tr - r) < 2)) continue;
            if (game.crates.some(k => cellOf(k.x, k.y)[0] === c && cellOf(k.x, k.y)[1] === r)) continue;
            free.push([c, r]);
        }
    }
    if (!free.length) return;
    const [c, r] = free[rand(free.length)];
    game.crates.push({ id: game.nextBulletId++, kind: rand(POWERS.length), x: (c + 0.5) * CELL, y: (r + 0.5) * CELL });
}

// A tank hit by a shell or a mine: a shield takes it instead, else the tank is destroyed.
function hitTank(game, i, events) {
    const t = game.tanks[i];
    if (game.powers[i]?.kind === POWER.shield) {
        game.powers[i] = null;
        events.shielded?.(i, t.x, t.y);
        return;
    }
    t.alive = false;
    events.destroyed?.(i, t.x, t.y);
}

// Crates, timed powers and mines, for one step.
function stepPowers(game, dt, events) {
    if (game.phase === PHASE.PLAY && game.powerUps) {
        game.nextCrateIn -= dt;
        if (game.nextCrateIn <= 0) {
            if (game.crates.length < MAX_CRATES) spawnCrate(game);
            game.nextCrateIn = CRATE_EVERY_S;
        }
    }
    game.powers.forEach((power, i) => {
        if (power && POWERS[power.kind].seconds && (power.left -= dt) <= 0) game.powers[i] = null;
    });
    game.tanks.forEach((t, i) => {
        if (!t.alive) return;
        const crate = game.crates.find(k => Math.hypot(k.x - t.x, k.y - t.y) < TANK_R + CRATE_R);
        if (!crate) return;
        game.crates = game.crates.filter(k => k !== crate);
        const { seconds, uses } = POWERS[crate.kind];
        game.powers[i] = { kind: crate.kind, left: seconds ?? uses };
        events.pickedUp?.(i, crate.kind);
    });
    for (const mine of game.mines) {
        mine.age += dt;
        const owner = game.tanks[mine.owner];
        if (!mine.clear && !shellHitsTank(owner, typeOf(game, mine.owner), mine.x, mine.y, MINE_R)) mine.clear = true;
        if (mine.age < MINE_ARM_S) continue;
        // Its owner is safe until it has driven off it, like a shell leaving the barrel.
        const victim = game.tanks.findIndex((t, i) => t.alive && (i !== mine.owner || mine.clear)
            && shellHitsTank(t, typeOf(game, i), mine.x, mine.y, MINE_R));
        // A shell that runs into an armed mine sets it off (and is used up).
        const shell = game.bullets.find(b => b.age <= BULLET_LIFE && Math.hypot(b.x - mine.x, b.y - mine.y) < MINE_R + BULLET_R);
        if (victim < 0 && !shell) continue;
        mine.age = -Infinity;            // gone
        if (shell) shell.age = Infinity;
        events.mineBlast?.(mine.x, mine.y);
        if (victim >= 0) hitTank(game, victim, events);
    }
    game.mines = game.mines.filter(m => m.age !== -Infinity);
}

/**
 * One fixed step of the rules.
 *   inputs: [{ up, down, left, right }, …] per tank
 *   events: optional callbacks fired(index), destroyed(index, x, y), roundStarted(), matchOver(winner),
 *           pickedUp(index, kind), shielded(index, x, y), mineDropped(index), mineBlast(x, y), wallCrumbled(rect)
 */
export function step(game, dt, inputs, events = {}) {
    game.phaseTime += dt;
    if (game.phase === PHASE.OVER) {
        // The match is won and the arena is frozen. After a moment, anyone's fire is a rematch.
        if (game.phaseTime < OVER_LOCK_S) game.pendingFire = [0, 0];
        else if (game.pendingFire.some(n => n > 0)) { newMatch(game); events.roundStarted?.(); }
        return;
    }
    if (game.phase === PHASE.READY && game.phaseTime >= READY_S) { game.phase = PHASE.PLAY; game.phaseTime = 0; }
    const canDrive = game.phase !== PHASE.READY;
    game.tanks.forEach((t, i) => {
        if (!canDrive) { game.pendingFire[i] = 0; return; }
        if (!t.alive) return;
        const input = inputs[i];
        const type = typeOf(game, i);
        const turn = (input.right ? 1 : 0) - (input.left ? 1 : 0);
        const drive = (input.up ? 1 : 0) - (input.down ? REVERSE : 0);
        const a = t.a + turn * type.turn * dt;
        t.a = Math.atan2(Math.sin(a), Math.cos(a));
        t.x += Math.cos(t.a) * drive * type.speed * dt;
        t.y += Math.sin(t.a) * drive * type.speed * dt;
        pushOutOfWalls(game.walls, t);
        if (game.pendingFire[i] > 0) { game.pendingFire[i]--; fire(game, i, events); }
    });
    if (canDrive) stepPowers(game, dt, events);
    if (game.phase === PHASE.PLAY && game.phaseTime >= SUDDEN_DEATH_S && (game.nextCrumbleIn -= dt) <= 0) {
        game.nextCrumbleIn = CRUMBLE_EVERY_S;
        const rect = crumbleWall(game);
        if (rect) events.wallCrumbled?.(rect);
    }
    // Tanks shove each other apart.
    const [p, q] = game.tanks;
    if (p.alive && q.alive) {
        const dx = q.x - p.x, dy = q.y - p.y, d = Math.hypot(dx, dy);
        if (d < 2 * TANK_R && d > 1e-6) {
            const push = (2 * TANK_R - d) / 2;
            p.x -= dx / d * push; p.y -= dy / d * push;
            q.x += dx / d * push; q.y += dy / d * push;
            pushOutOfWalls(game.walls, p);
            pushOutOfWalls(game.walls, q);
        }
    }
    // Shells keep flying through the end of a round.
    for (const b of game.bullets) {
        moveBullet(game.walls, b, dt);
        b.age += dt;
        // A shell can't hit its own tank until it has cleared it (or bounced around a while).
        if (!b.armed && (b.age > 0.25 || !shellHitsTank(game.tanks[b.owner], typeOf(game, b.owner), b.x, b.y))) b.armed = true;
        game.tanks.forEach((t, i) => {
            if (!t.alive || b.age > BULLET_LIFE || (i === b.owner && !b.armed)) return;
            if (shellHitsTank(t, typeOf(game, i), b.x, b.y)) {
                b.age = Infinity;          // used up
                hitTank(game, i, events);
            }
        });
    }
    game.bullets = game.bullets.filter(b => b.age <= BULLET_LIFE);
    if (game.phase === PHASE.PLAY && game.tanks.some(t => !t.alive)) { game.phase = PHASE.END; game.phaseTime = 0; }
    if (game.phase === PHASE.END && game.phaseTime >= END_S) {
        // A point for the tank still standing; if both were hit, a draw.
        const standing = game.tanks.map((t, i) => (t.alive ? i : -1)).filter(i => i >= 0);
        if (standing.length === 1) game.scores[standing[0]]++;
        game.lastResult = standing.length === 1 ? standing[0] : -1;
        const winner = matchWinner(game);
        if (winner >= 0) {
            game.phase = PHASE.OVER;
            game.phaseTime = 0;
            game.pendingFire = [0, 0];
            events.matchOver?.(winner);
        } else {
            newRound(game);
            events.roundStarted?.();
        }
    }
}
