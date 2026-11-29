// Ricochet Tanks: the computer opponent. No DOM, like sim.js, so tests can run it headless.
//
// The bot plays by the same rules and inputs as a person: each simulation step it returns which
// keys it holds and whether it pressed fire. How it decides, every `think` seconds:
//   1. Aim: fire imaginary shells all round the circle through the real shell physics
//      (sim.moveBullet), and keep the angle that reaches the other tank soonest, counting the
//      time to turn to it, without the shell coming back to hit the bot first. That finds
//      bank shots off one or more walls as easily as straight ones.
//   2. Move: with a shot found, turn to it and hold still. Without one, drive towards the other
//      tank (or a power-up crate, if one is nearer) along the shortest route through the maze
//      cells (breadth-first search).
//   3. Dodge (Normal and Hard): play every shell in the air forward a moment; if the planned
//      move gets the bot hit, by a shell or an armed mine, try the alternatives (forward, back,
//      turning) and take the one that keeps it alive longest.
// Holding mines, it drops them as it drives instead of shooting.
// Whenever it is nearly lined up it checks its actual heading with one more imaginary shot, and
// fires if that hits. That check is put off by a little random wobble, so it sometimes fires a
// near miss, which is most of what makes Easy easy. An aim that never comes good (a window too
// narrow to turn into) is given up after a moment and left out of the next search.

import {
    CELL, BARREL, BULLET_SPEED, REVERSE, PHASE, POWER, MINE_R, MINE_ARM_S, typeOf, shellHitsTank, moveBullet, pushOutOfWalls,
} from './sim.js';

export const BOT_LEVELS = [
    { name: 'Easy', think: 0.3, angles: 24, lookAhead: 1.6, wobble: 0.09, dodge: 0, cooldown: 0.8 },
    { name: 'Normal', think: 0.18, angles: 48, lookAhead: 2.4, wobble: 0.035, dodge: 0.45, cooldown: 0.45 },
    { name: 'Hard', think: 0.1, angles: 72, lookAhead: 3.2, wobble: 0.008, dodge: 0.7, cooldown: 0.3 },
];
export const DEFAULT_LEVEL = 1;
export const isLevel = (k) => Number.isInteger(k) && k >= 0 && k < BOT_LEVELS.length;

const TRACE_DT = 1 / 40;             // time step for imaginary shells and dodging, seconds
const AIMED = 0.12;                  // radians: close enough to the chosen angle to try the real shot
const GIVE_UP_S = 0.6;               // lined up this long without a hit: try another angle
const wrap = (a) => Math.atan2(Math.sin(a), Math.cos(a));
const NO_KEYS = { up: false, down: false, left: false, right: false };

/**
 * Where a shell fired from tank `index` at `angle` ends up within `seconds`:
 * { hit: 'foe' | 'self', time } or null. The other tank is taken to stay where it is.
 */
export function traceShot(game, index, angle, seconds) {
    const me = game.tanks[index], foe = game.tanks[1 - index];
    const myType = typeOf(game, index), foeType = typeOf(game, 1 - index);
    const shell = { x: me.x, y: me.y, vx: Math.cos(angle) * BULLET_SPEED, vy: Math.sin(angle) * BULLET_SPEED };
    moveBullet(game.walls, shell, BARREL / BULLET_SPEED);        // from the centre out to the muzzle, as sim does
    let armed = false;
    for (let time = 0; time <= seconds; time += TRACE_DT) {
        if (foe.alive && shellHitsTank(foe, foeType, shell.x, shell.y)) return { hit: 'foe', time };
        const onMe = shellHitsTank(me, myType, shell.x, shell.y);
        if (armed && onMe) return { hit: 'self', time };
        if (!onMe || time > 0.25) armed = true;
        moveBullet(game.walls, shell, TRACE_DT);
    }
    return null;
}

// The maze cell a point is in.
const cellOf = (maze, x, y) => [
    Math.min(maze.cols - 1, Math.max(0, Math.floor(x / CELL))),
    Math.min(maze.rows - 1, Math.max(0, Math.floor(y / CELL))),
];

// The next cell on the shortest route from one cell to another, or null if already there.
export function nextCell(maze, from, to) {
    const { cols, rows, h, v } = maze;
    const key = ([c, r]) => r * cols + c;
    const cameFrom = new Map([[key(from), null]]);
    const queue = [from];
    while (queue.length) {
        const cell = queue.shift();
        const [c, r] = cell;
        if (c === to[0] && r === to[1]) {
            // Walk back to the step after `from`.
            let step = cell;
            while (cameFrom.get(key(step)) && key(cameFrom.get(key(step))) !== key(from)) step = cameFrom.get(key(step));
            return key(step) === key(from) ? null : step;
        }
        const open = [
            [c + 1, r, c + 1 < cols && !v[r][c + 1]], [c - 1, r, c > 0 && !v[r][c]],
            [c, r + 1, r + 1 < rows && !h[r + 1][c]], [c, r - 1, r > 0 && !h[r][c]],
        ];
        for (const [nc, nr, ok] of open) {
            if (ok && !cameFrom.has(key([nc, nr]))) { cameFrom.set(key([nc, nr]), cell); queue.push([nc, nr]); }
        }
    }
    return null;
}

// Where every shell now in the air will be at each TRACE_DT over the next `seconds`.
function shellPaths(game, index, seconds) {
    return game.bullets
        .filter(b => b.owner !== index || b.armed)          // its own fresh shells are harmless to it
        .map((b) => {
            const shell = { x: b.x, y: b.y, vx: b.vx, vy: b.vy };
            const path = [];
            for (let time = 0; time <= seconds; time += TRACE_DT) {
                path.push([shell.x, shell.y]);
                moveBullet(game.walls, shell, TRACE_DT);
            }
            return path;
        });
}

// How long the bot survives holding `keys` for `seconds`, against the shells' paths and the
// mines that are (or will by then be) armed (Infinity: unhurt).
function survival(game, index, keys, paths, seconds) {
    const type = typeOf(game, index);
    const me = { ...game.tanks[index] };
    const turn = (keys.right ? 1 : 0) - (keys.left ? 1 : 0);
    const drive = (keys.up ? 1 : 0) - (keys.down ? REVERSE : 0);
    const mines = (game.mines ?? []).filter(m => m.owner !== index || m.clear);
    for (let n = 0; n * TRACE_DT <= seconds; n++) {
        if (paths.some(p => p[n] && shellHitsTank(me, type, p[n][0], p[n][1]))) return n * TRACE_DT;
        if (mines.some(m => m.age + n * TRACE_DT >= MINE_ARM_S && shellHitsTank(me, type, m.x, m.y, MINE_R))) return n * TRACE_DT;
        me.a += turn * type.turn * TRACE_DT;
        me.x += Math.cos(me.a) * drive * type.speed * TRACE_DT;
        me.y += Math.sin(me.a) * drive * type.speed * TRACE_DT;
        pushOutOfWalls(game.walls, me);
    }
    return Infinity;
}

const DODGES = [
    { up: true }, { down: true }, { up: true, left: true }, { up: true, right: true },
    { down: true, left: true }, { down: true, right: true }, {},
].map(keys => ({ ...NO_KEYS, ...keys }));

export function createBot(level = BOT_LEVELS[DEFAULT_LEVEL], random = Math.random) {
    let thinkIn = 0;                 // seconds until the next think
    let cooldown = 0;                // seconds until it may fire again
    let aim = null;                  // the angle of the shot it is turning to, or null
    let waypoint = null;             // [x, y] it is driving to when it has no shot
    let dodge = null;                // keys it holds to get out of the way, until the next think
    let linedUp = 0;                 // seconds spent lined up with `aim` without firing
    let badAim = null;               // an angle that didn't come good, left out of the next search

    function think(game, index) {
        const me = game.tanks[index], foe = game.tanks[1 - index];
        const type = typeOf(game, index);
        // 1. Aim: the soonest hit, counting the time to turn to it.
        const previous = aim;
        aim = null;
        let best = Infinity;
        const holdingMines = game.powers?.[index]?.kind === POWER.mine;   // it can't shoot, so keep moving
        for (let n = 0; n < (holdingMines ? 0 : level.angles); n++) {
            const angle = wrap((n / level.angles) * Math.PI * 2);
            if (badAim !== null && Math.abs(wrap(angle - badAim)) < 0.1) continue;
            const shot = traceShot(game, index, angle, level.lookAhead);
            if (shot?.hit !== 'foe') continue;
            const cost = shot.time + Math.abs(wrap(angle - me.a)) / type.turn;
            if (cost < best) { best = cost; aim = angle; }
        }
        if (aim !== previous) linedUp = 0;
        // 2. Move: no shot, so head for the other tank's cell, or a crate's if one is nearer.
        waypoint = null;
        if (aim === null) {
            const here = cellOf(game.maze, me.x, me.y);
            const cellsAway = ([c, r]) => Math.abs(c - here[0]) + Math.abs(r - here[1]);
            let goal = [foe.x, foe.y];
            let goalCell = cellOf(game.maze, foe.x, foe.y);
            for (const crate of game.crates ?? []) {
                const cell = cellOf(game.maze, crate.x, crate.y);
                if (cellsAway(cell) <= Math.min(3, cellsAway(goalCell))) { goal = [crate.x, crate.y]; goalCell = cell; }
            }
            const step = nextCell(game.maze, here, goalCell);
            waypoint = step ? [(step[0] + 0.5) * CELL, (step[1] + 0.5) * CELL] : goal;
        }
        // 3. Dodge: if the plan gets it hit soon, take the move that lasts longest.
        dodge = null;
        if (level.dodge > 0 && (game.bullets.length || game.mines?.length)) {
            const paths = shellPaths(game, index, level.dodge);
            const planned = steer(me, type);
            if (survival(game, index, planned, paths, level.dodge) < Infinity) {
                let longest = -1;
                for (const keys of DODGES) {
                    const lasts = survival(game, index, keys, paths, level.dodge);
                    if (lasts > longest) { longest = lasts; dodge = keys; }
                }
            }
        }
    }

    // Keys that turn towards the aim (holding still) or drive towards the waypoint.
    function steer(me, type) {
        const keys = { ...NO_KEYS };
        const target = aim ?? (waypoint ? Math.atan2(waypoint[1] - me.y, waypoint[0] - me.x) : me.a);
        const off = wrap(target - me.a);
        const slack = type.turn / 120;                     // about one step of turning, so it doesn't wobble
        if (off > slack) keys.right = true;
        else if (off < -slack) keys.left = true;
        if (aim === null && waypoint && Math.abs(off) < 0.6) keys.up = true;
        return keys;
    }

    return {
        level,
        /** One simulation step of `dt` seconds for tank `index`: returns { keys, fire }. */
        update(game, index, dt) {
            const me = game.tanks[index];
            // A won match is frozen, and a fire press there would be a rematch.
            if (!game.maze || !me?.alive || game.phase === PHASE.OVER) return { keys: NO_KEYS, fire: false };
            cooldown = Math.max(0, cooldown - dt);
            thinkIn -= dt;
            if (thinkIn <= 0) { think(game, index); thinkIn = level.think; }
            const keys = dodge ?? steer(me, typeOf(game, index));
            // Fire when nearly lined up (or by luck while driving) and the real shot lands. Only
            // while the round is on: after a hit it just keeps out of the way of stray shells.
            let fire = false;
            if (game.powers?.[index]?.kind === POWER.mine) {
                // Holding mines: fire drops one, so lay them along the way rather than shooting.
                if (game.phase === PHASE.PLAY && cooldown === 0 && keys.up) { cooldown = 1; return { keys, fire: true }; }
                return { keys, fire: false };
            }
            const lined = aim !== null && Math.abs(wrap(aim - me.a)) < AIMED;
            if (game.phase === PHASE.PLAY && cooldown === 0 && (aim === null || lined)) {
                const wobble = (random() * 2 - 1) * level.wobble;
                const shot = traceShot(game, index, me.a + wobble, level.lookAhead);
                // The wobble can fool it into a miss, but never into a shot it can see coming back.
                const safe = shot?.hit === 'foe' && (!wobble || traceShot(game, index, me.a, level.lookAhead)?.hit !== 'self');
                if (safe) { fire = true; cooldown = level.cooldown; linedUp = 0; badAim = null; }
            }
            if (lined && !fire && game.phase === PHASE.PLAY) {
                linedUp += dt;
                if (linedUp > GIVE_UP_S) { badAim = aim; aim = null; linedUp = 0; thinkIn = 0; }
            }
            return { keys, fire };
        },
    };
}
