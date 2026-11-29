// Ricochet Tanks: the two-laptop message format. The host runs the game; the guest sends its
// keys and draws what the host sends back. Pairing and the link itself come from
// web/lib/qr-pair.js (see web/lib/qr-pair.md).
//
//   host → guest, reliable:  { t: 'round', r, maze, scores, last, tt, to, pu }  each new round, when
//                            the match is won (same r, final scores), and on every open
//   host → guest, reliable:  { t: 'maze', r, maze }               sudden death: the maze after a wall crumbles
//   host → guest, reliable:  { t: 'garage', k, rd, to, pu }       picking tanks: both picks, ready flags,
//                                                                 points to win, power-ups on (1) or off (0)
//   host → guest, fast:      { t: 's', n, r, at, ph, pt, pz, tk, b, c, m, pw }  full snapshot, ~60 Hz
//                            tk: [x, y, angle, alive] per tank   b: [id, owner, x, y] per shell
//                            c: [id, kind, x, y] per crate       m: [id, owner, x, y, armed] per mine
//                            pw: [kind, left] per tank, kind -1 for no power
//   guest → host, reliable:  { t: 'pick', k, rd }                 the guest's tank pick and ready flag
//   guest → host, fast:      { t: 'in', n, k, f }                    keys bitmask + fire-press count
//
// Between matches both laptops show the tank picker (the "garage"). The host owns it: it opens
// it, echoes both picks with 'garage', and starts the match once both are ready, which the
// guest learns from the next 'round' (carrying the tank types, tt, and points to win, to).
// A won match is phase 3 in the snapshots; the guest's fire presses then ask for a rematch.
//
// Fast messages are numbered (n) so late or duplicate ones are dropped, and always carry full
// state so a lost one is healed by the next. Everything incoming is validated here before use.

import { CELL, MAX_SHELLS, MAX_CRATES, MAX_MINES, MINE_ARM_S, isTankType, isTarget, isPower } from './sim.js';

export const APP = 'ricochet-tanks@6';    // bump @n whenever these messages change

const isInt = (v, lo, hi) => Number.isInteger(v) && v >= lo && v <= hi;
const round2 = (v) => Math.round(v * 100) / 100;
const MAX_INT = Number.MAX_SAFE_INTEGER;

// ————— Keys —————
export const KEY_BITS = { up: 1, down: 2, left: 4, right: 8 };
export const maskToInput = (k) => ({ up: !!(k & 1), down: !!(k & 2), left: !!(k & 4), right: !!(k & 8) });

export const inputMessage = (n, k, f) => ({ t: 'in', n, k, f });

export function parseInput(msg) {
    if (msg.t !== 'in' || !Number.isInteger(msg.n) || !isInt(msg.k, 0, 15) || !isInt(msg.f, 0, MAX_INT)) return null;
    return { n: msg.n, k: msg.k, f: msg.f };
}

// ————— Rounds —————
export const roundMessage = (game) => ({
    t: 'round', r: game.round, maze: game.maze, scores: game.scores, last: game.lastResult, tt: game.tankTypes, to: game.target,
    pu: game.powerUps ? 1 : 0,
});

const isBitGrid = (g, rows, cols) => Array.isArray(g) && g.length === rows
    && g.every(row => Array.isArray(row) && row.length === cols && row.every(x => x === 0 || x === 1));
const isMaze = (m) => m && typeof m === 'object' && isInt(m.cols, 3, 16) && isInt(m.rows, 3, 12)
    && isBitGrid(m.h, m.rows + 1, m.cols) && isBitGrid(m.v, m.rows, m.cols + 1);

export function parseRound(msg) {
    if (msg.t !== 'round' || !isInt(msg.r, 1, MAX_INT) || !isMaze(msg.maze)) return null;
    if (!Array.isArray(msg.scores) || msg.scores.length !== 2 || !msg.scores.every(s => isInt(s, 0, 1e6))) return null;
    if (!(msg.last === null || isInt(msg.last, -1, 1)) || !isTankPair(msg.tt) || !isTarget(msg.to) || !isInt(msg.pu, 0, 1)) return null;
    const { cols, rows, h, v } = msg.maze;
    return {
        round: msg.r, maze: { cols, rows, h, v }, scores: msg.scores.slice(), lastResult: msg.last,
        tankTypes: msg.tt.slice(), target: msg.to, powerUps: msg.pu === 1,
    };
}

// Sudden death: the same maze with a wall gone. Only for the round it was sent in.
export const mazeMessage = (game) => ({ t: 'maze', r: game.round, maze: game.maze });

export function parseMaze(msg) {
    if (msg.t !== 'maze' || !isInt(msg.r, 1, MAX_INT) || !isMaze(msg.maze)) return null;
    const { cols, rows, h, v } = msg.maze;
    return { round: msg.r, maze: { cols, rows, h, v } };
}

// ————— Picking tanks —————
const isTankPair = (k) => Array.isArray(k) && k.length === 2 && k.every(isTankType);
const isFlagPair = (rd) => Array.isArray(rd) && rd.length === 2 && rd.every(x => x === 0 || x === 1);

export const garageMessage = (picks, ready, target, powerUps) => ({
    t: 'garage', k: picks.slice(), rd: ready.map(r => (r ? 1 : 0)), to: target, pu: powerUps ? 1 : 0,
});

export function parseGarage(msg) {
    if (msg.t !== 'garage' || !isTankPair(msg.k) || !isFlagPair(msg.rd) || !isTarget(msg.to) || !isInt(msg.pu, 0, 1)) return null;
    return { picks: msg.k.slice(), ready: msg.rd.map(r => r === 1), target: msg.to, powerUps: msg.pu === 1 };
}

export const pickMessage = (k, ready) => ({ t: 'pick', k, rd: ready ? 1 : 0 });

export function parsePick(msg) {
    if (msg.t !== 'pick' || !isTankType(msg.k) || !(msg.rd === 0 || msg.rd === 1)) return null;
    return { k: msg.k, ready: msg.rd === 1 };
}

// ————— Snapshots —————
export function snapshotMessage(game, n, at, paused) {
    return {
        t: 's', n, r: game.round, at,
        ph: game.phase, pt: round2(game.phaseTime), pz: paused ? 1 : 0,
        tk: game.tanks.map(t => [round2(t.x), round2(t.y), Math.round(t.a * 1000) / 1000, t.alive ? 1 : 0]),
        b: game.bullets.map(b => [b.id, b.owner, round2(b.x), round2(b.y)]),
        c: game.crates.map(k => [k.id, k.kind, round2(k.x), round2(k.y)]),
        m: game.mines.map(m => [m.id, m.owner, round2(m.x), round2(m.y), m.age >= MINE_ARM_S ? 1 : 0]),
        pw: game.powers.map(p => (p ? [p.kind, round2(p.left)] : [-1, 0])),
    };
}

// Returns the snapshot if it is well-formed and inside this maze, else null.
export function parseSnapshot(msg, maze) {
    if (msg.t !== 's' || !maze || !Number.isInteger(msg.n) || !Number.isInteger(msg.r)) return null;
    if (!Number.isFinite(msg.at) || !isInt(msg.ph, 0, 3) || !Number.isFinite(msg.pt) || !isInt(msg.pz, 0, 1)) return null;
    const inWorld = (x, y) => Number.isFinite(x) && Number.isFinite(y)
        && x > -CELL && y > -CELL && x < (maze.cols + 1) * CELL && y < (maze.rows + 1) * CELL;
    const isTank = (t) => Array.isArray(t) && t.length === 4 && inWorld(t[0], t[1]) && Number.isFinite(t[2]) && (t[3] === 0 || t[3] === 1);
    const isBullet = (b) => Array.isArray(b) && b.length === 4 && isInt(b[0], 1, MAX_INT) && isInt(b[1], 0, 1) && inWorld(b[2], b[3]);
    if (!Array.isArray(msg.tk) || msg.tk.length !== 2 || !msg.tk.every(isTank)) return null;
    // A spread shot can put two shells over the limit.
    if (!Array.isArray(msg.b) || msg.b.length > 2 * (MAX_SHELLS + 2) || !msg.b.every(isBullet)) return null;
    const isCrate = (k) => Array.isArray(k) && k.length === 4 && isInt(k[0], 1, MAX_INT) && isPower(k[1]) && inWorld(k[2], k[3]);
    const isMine = (m) => Array.isArray(m) && m.length === 5 && isInt(m[0], 1, MAX_INT) && isInt(m[1], 0, 1) && inWorld(m[2], m[3]) && isInt(m[4], 0, 1);
    const isPowerState = (p) => Array.isArray(p) && p.length === 2 && (p[0] === -1 || isPower(p[0])) && Number.isFinite(p[1]);
    if (!Array.isArray(msg.c) || msg.c.length > MAX_CRATES || !msg.c.every(isCrate)) return null;
    if (!Array.isArray(msg.m) || msg.m.length > MAX_MINES || !msg.m.every(isMine)) return null;
    if (!Array.isArray(msg.pw) || msg.pw.length !== 2 || !msg.pw.every(isPowerState)) return null;
    return { n: msg.n, r: msg.r, at: msg.at, ph: msg.ph, pt: msg.pt, pz: msg.pz, tk: msg.tk, b: msg.b, c: msg.c, m: msg.m, pw: msg.pw };
}

// Guest: blend the two buffered snapshots either side of renderAt (on the shared clock).
// Shells are matched by id; a shell new in the later snapshot appears where it is.
export function interpolate(snapshots, renderAt) {
    if (!snapshots.length) return null;
    let a = snapshots[0], b = snapshots[1] ?? null;
    for (let i = snapshots.length - 1; i >= 0; i--) {
        if (snapshots[i].at <= renderAt) { a = snapshots[i]; b = snapshots[i + 1] ?? null; break; }
    }
    const f = b ? Math.min(1, Math.max(0, (renderAt - a.at) / Math.max(1e-6, b.at - a.at))) : 0;
    const to = b ?? a;
    const lerp = (p, q) => p + (q - p) * f;
    const lerpAngle = (p, q) => { const d = q - p; return p + Math.atan2(Math.sin(d), Math.cos(d)) * f; };
    const older = new Map(a.b.map(row => [row[0], row]));
    return {
        phase: to.ph, phaseTime: to.pt, paused: !!to.pz,
        tanks: to.tk.map((t, i) => ({ x: lerp(a.tk[i][0], t[0]), y: lerp(a.tk[i][1], t[1]), a: lerpAngle(a.tk[i][2], t[2]), alive: t[3] === 1 })),
        bullets: to.b.map(([id, owner, x, y]) => {
            const old = older.get(id);
            return old ? { id, owner, x: lerp(old[2], x), y: lerp(old[3], y) } : { id, owner, x, y };
        }),
        crates: to.c.map(([id, kind, x, y]) => ({ id, kind, x, y })),
        mines: to.m.map(([id, owner, x, y, armed]) => ({ id, owner, x, y, armed: armed === 1 })),
        powers: to.pw.map(([kind, left]) => (kind < 0 ? null : { kind, left })),
    };
}
