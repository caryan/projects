// Ricochet Tanks: the page. Screens, keyboard, sound, the two-laptop link and the main loop.
//   sim.js     rules, maze and physics (no DOM)
//   net.js     the two-laptop message format and validation
//   render.js  canvas drawing and effects
//   garage.js  the tank picker before each match
//   bot.js     the computer opponent
// Pairing comes from the shared library: see web/lib/qr-pair.md.

import { mountPairing } from '../lib/qr-pair.js';
import * as sim from './sim.js';
import {
    createGame, newMatch, step, queueFire, makeMaze, buildWalls, matchWinner, segmentRect,
    PHASE, STEP, TANK_TYPES, MAX_PENDING_FIRE, POWERS, POWER, SUDDEN_DEATH_S,
} from './sim.js';
import {
    APP, maskToInput, inputMessage, parseInput, roundMessage, parseRound, snapshotMessage, parseSnapshot, interpolate,
    garageMessage, pickMessage, mazeMessage, parseMaze,
} from './net.js';
import { createRenderer } from './render.js';
import { createGarage } from './garage.js';
import * as botLib from './bot.js';

const $ = (id) => document.getElementById(id);

const SNAPSHOT_MS = 15;          // host → guest positions, ~60 Hz
const INPUT_REPEAT_MS = 100;     // guest → host keys: on change, plus this heartbeat
const INTERP_MS = 35;            // the guest draws this far behind the host
const SILENT_MS = 1500;          // the other side counts as away after this long

// On the host and in one-keyboard mode this is the truth. A guest only uses maze, walls,
// round, scores and lastResult, all set by the host's 'round' message.
const game = createGame();
const renderer = createRenderer($('arena'));

let mode = null;                 // null | 'local' | 'bot' | 'host' | 'guest'
let pairing = null;              // the mountPairing component, while in two-laptop mode
let link = null;                 // the open PeerLink
let bot = null;                  // the computer opponent, driving blue, against the computer

// ————— Sound: tiny synthesised effects —————
const sound = {
    ctx: null,
    muted: false,
    unlock() {
        try {
            this.ctx ??= new AudioContext();
            if (this.ctx.state === 'suspended') this.ctx.resume();
        } catch { /* no audio: play silently */ }
    },
    ready() { return this.ctx && !this.muted && this.ctx.state === 'running'; },
    fire() {
        if (!this.ready()) return;
        const ctx = this.ctx, t = ctx.currentTime;
        const osc = ctx.createOscillator(), gain = ctx.createGain();
        osc.type = 'square';
        osc.frequency.setValueAtTime(640, t);
        osc.frequency.exponentialRampToValueAtTime(180, t + 0.09);
        gain.gain.setValueAtTime(0.05, t);
        gain.gain.exponentialRampToValueAtTime(0.001, t + 0.1);
        osc.connect(gain).connect(ctx.destination);
        osc.start(t);
        osc.stop(t + 0.11);
    },
    boom() {
        if (!this.ready()) return;
        const ctx = this.ctx, t = ctx.currentTime, length = Math.floor(ctx.sampleRate * 0.6);
        const buffer = ctx.createBuffer(1, length, ctx.sampleRate);
        const data = buffer.getChannelData(0);
        for (let i = 0; i < length; i++) data[i] = (Math.random() * 2 - 1) * (1 - i / length) ** 2;
        const noise = ctx.createBufferSource(), filter = ctx.createBiquadFilter(), gain = ctx.createGain();
        noise.buffer = buffer;
        filter.type = 'lowpass';
        filter.frequency.setValueAtTime(1800, t);
        filter.frequency.exponentialRampToValueAtTime(120, t + 0.55);
        gain.gain.setValueAtTime(0.35, t);
        noise.connect(filter).connect(gain).connect(ctx.destination);
        noise.start(t);
    },
    // A short tone sliding from one pitch to another.
    tone(type, from, to, length, volume, delay = 0) {
        if (!this.ready()) return;
        const ctx = this.ctx, t = ctx.currentTime + delay;
        const osc = ctx.createOscillator(), gain = ctx.createGain();
        osc.type = type;
        osc.frequency.setValueAtTime(from, t);
        osc.frequency.exponentialRampToValueAtTime(to, t + length);
        gain.gain.setValueAtTime(volume, t);
        gain.gain.exponentialRampToValueAtTime(0.001, t + length);
        osc.connect(gain).connect(ctx.destination);
        osc.start(t);
        osc.stop(t + length + 0.02);
    },
    pickup() { this.tone('sine', 660, 990, 0.08, 0.1); this.tone('sine', 880, 1320, 0.1, 0.1, 0.08); },
    ping() { this.tone('triangle', 1500, 1100, 0.35, 0.12); },
    drop() { this.tone('sine', 150, 80, 0.15, 0.15); },
    // Rubble: a short burst of low, filtered noise.
    crumble() {
        if (!this.ready()) return;
        const ctx = this.ctx, t = ctx.currentTime, length = Math.floor(ctx.sampleRate * 0.3);
        const buffer = ctx.createBuffer(1, length, ctx.sampleRate);
        const data = buffer.getChannelData(0);
        for (let i = 0; i < length; i++) data[i] = (Math.random() * 2 - 1) * (1 - i / length) ** 3;
        const noise = ctx.createBufferSource(), filter = ctx.createBiquadFilter(), gain = ctx.createGain();
        noise.buffer = buffer;
        filter.type = 'lowpass';
        filter.frequency.setValueAtTime(700, t);
        gain.gain.setValueAtTime(0.25, t);
        noise.connect(filter).connect(gain).connect(ctx.destination);
        noise.start(t);
    },
    // A rising three-note arpeggio for winning a match.
    fanfare() {
        if (!this.ready()) return;
        const ctx = this.ctx, t = ctx.currentTime;
        [523.25, 659.25, 783.99].forEach((frequency, n) => {
            const osc = ctx.createOscillator(), gain = ctx.createGain(), at = t + n * 0.13, length = n === 2 ? 0.5 : 0.14;
            osc.type = 'triangle';
            osc.frequency.setValueAtTime(frequency, at);
            gain.gain.setValueAtTime(0.0001, t);
            gain.gain.setValueAtTime(0.12, at);
            gain.gain.exponentialRampToValueAtTime(0.001, at + length);
            osc.connect(gain).connect(ctx.destination);
            osc.start(at);
            osc.stop(at + length + 0.02);
        });
    },
};

const explode = (index, x, y) => { renderer.explode(index, x, y); sound.boom(); };
const shieldPop = (index) => { renderer.shieldPop(index); sound.ping(); };
const mineBlast = (x, y) => { renderer.blast(x, y); sound.boom(); };
const crumble = (rect) => { renderer.crumble(rect); sound.crumble(); };

// What the simulation tells the page about.
const simEvents = {
    fired: (index) => { sound.fire(); renderer.muzzleFlash(index); },
    destroyed: explode,
    roundStarted: () => afterNewRound(),
    matchOver: () => { sound.fanfare(); afterScoreChange(); },
    pickedUp: () => sound.pickup(),
    shielded: (index) => shieldPop(index),
    mineDropped: () => sound.drop(),
    mineBlast,
    wallCrumbled: (rect) => {
        crumble(rect);
        if (mode === 'host' && link?.isOpen) link.send(mazeMessage(game));
    },
};

function afterNewRound() {
    renderer.clearEffects();
    afterScoreChange();
}

// The host's 'round' carries the scores, so it goes out for a new round and a won match.
function afterScoreChange() {
    updateScoreboard();
    if (mode === 'host' && link?.isOpen) link.send(roundMessage(game));
}

// ————— Garage: picking tanks before a match (garage.js) —————
const garage = createGarage({
    renderer,
    getMode: () => mode,
    getLink: () => link,
    onStart: ({ picks, target, level, powerUps }) => {
        newMatch(game, picks, target, powerUps);
        bot = mode === 'bot' ? botLib.createBot(botLib.BOT_LEVELS[level]) : null;
        afterNewRound();                 // the host's 'round' tells the guest
    },
    onViewChange: () => updateScoreboard(),
});
const myIndex = () => (mode === 'guest' ? 1 : 0);

// Keys in the garage: up/down (or left/right) to choose, fire to say ready.
function garageKey(code) {
    if (mode === 'local') {
        LOCAL_KEYS.forEach((map, i) => {
            if (code === map.up || code === map.left) garage.cycle(i, -1);
            else if (code === map.down || code === map.right) garage.cycle(i, 1);
            else if (code === map.fire) garage.toggleReady(i);
        });
        return;
    }
    const direction = { KeyW: -1, KeyA: -1, ArrowUp: -1, ArrowLeft: -1, KeyS: 1, KeyD: 1, ArrowDown: 1, ArrowRight: 1 }[code];
    if (direction) garage.cycle(myIndex(), direction);
    else if (NET_FIRE_KEYS.has(code)) garage.toggleReady(myIndex());
}

// ————— Keyboard —————
const LOCAL_KEYS = [
    { up: 'KeyW', down: 'KeyS', left: 'KeyA', right: 'KeyD', fire: 'KeyQ' },
    { up: 'ArrowUp', down: 'ArrowDown', left: 'ArrowLeft', right: 'ArrowRight', fire: 'KeyM' },
];
const NET_FIRE_KEYS = new Set(['Space', 'KeyQ', 'KeyM', 'Enter']);
const GAME_KEYS = new Set(['KeyW', 'KeyA', 'KeyS', 'KeyD', 'KeyQ', 'KeyM', 'Space', 'Enter', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight']);
const keys = new Set();

// In two-laptop mode and against the computer either key set drives your own tank.
const myMask = () => {
    const any = (a, b) => keys.has(a) || keys.has(b);
    return (any('KeyW', 'ArrowUp') ? 1 : 0) | (any('KeyS', 'ArrowDown') ? 2 : 0)
        | (any('KeyA', 'ArrowLeft') ? 4 : 0) | (any('KeyD', 'ArrowRight') ? 8 : 0);
};
const localInput = (map) => ({ up: keys.has(map.up), down: keys.has(map.down), left: keys.has(map.left), right: keys.has(map.right) });
const currentInputs = () => (mode === 'local'
    ? LOCAL_KEYS.map(localInput)
    : [maskToInput(myMask()), maskToInput(mode === 'host' ? host.guestMask : 0)]);

const gameActive = () => mode && !$('game').hidden;
window.addEventListener('keydown', (event) => {
    if (!gameActive() || event.metaKey || event.ctrlKey || event.altKey) return;
    if (GAME_KEYS.has(event.code)) event.preventDefault();
    sound.unlock();
    if (event.repeat) return;
    if (garage.state.open) { garageKey(event.code); return; }
    keys.add(event.code);
    if (mode === 'local') {
        LOCAL_KEYS.forEach((map, i) => { if (event.code === map.fire) queueFire(game, i); });
    } else if (NET_FIRE_KEYS.has(event.code)) {
        if (mode === 'host' || mode === 'bot') queueFire(game, 0);
        else guest.fireCount++;
    }
});
window.addEventListener('keyup', (event) => {
    keys.delete(event.code);
    if (gameActive() && GAME_KEYS.has(event.code)) event.preventDefault();
});
window.addEventListener('blur', () => keys.clear());

// ————— Two-laptop link —————
const host = { lastInputSeq: 0, lastFire: 0, guestMask: 0, lastInputAt: 0, snapSeq: 0, lastSnapAt: 0 };
const guest = { inputSeq: 0, fireCount: 0, lastInputSent: 0, lastInputKey: '', snapshots: [], lastSnapSeq: 0, lastSnapAt: 0, newestBulletId: 0 };

function resetLinkState() {
    Object.assign(host, { lastInputSeq: 0, lastFire: 0, guestMask: 0, lastInputAt: performance.now(), snapSeq: 0, lastSnapAt: 0 });
    Object.assign(guest, { inputSeq: 0, fireCount: 0, lastInputSent: 0, lastInputKey: '', snapshots: [], lastSnapSeq: 0, lastSnapAt: performance.now(), newestBulletId: 0 });
}

// Host: the guest's keys. The fire count only ever grows; the host fires the difference, but
// never more than the queue holds, so a bogus count can't stall the loop.
function onHostMessage(msg) {
    if (msg.t === 'pick') { garage.onPick(msg); return; }
    const input = parseInput(msg);
    if (!input || input.n <= host.lastInputSeq) return;      // junk, stale or duplicate
    host.lastInputSeq = input.n;
    host.guestMask = input.k;
    host.lastInputAt = performance.now();
    const presses = Math.min(MAX_PENDING_FIRE, Math.max(0, input.f - host.lastFire));
    for (let n = 0; n < presses; n++) queueFire(game, 1);
    host.lastFire = Math.max(host.lastFire, input.f);
}

function onGuestMessage(msg) {
    if (msg.t === 'garage') {
        garage.onGarage(msg);
    } else if (msg.t === 'round') {
        const round = parseRound(msg);
        if (!round) return;
        if (round.round === game.round && matchWinner(round) >= 0 && game.maze) sound.fanfare();   // the match was just won
        Object.assign(game, round);
        game.walls = buildWalls(game.maze);
        guest.snapshots = [];
        guest.newestBulletId = 0;
        renderer.clearEffects();
        garage.close();
    } else if (msg.t === 'maze') {
        // Sudden death: a wall crumbled. Find which by comparing, for the rubble.
        const update = parseMaze(msg);
        if (!update || update.round !== game.round || !game.maze) return;
        const old = game.maze, { maze } = update;
        if (maze.cols !== old.cols || maze.rows !== old.rows) return;
        old.h.forEach((row, r) => row.forEach((wall, c) => { if (wall && !maze.h[r][c]) crumble(segmentRect('h', r, c)); }));
        old.v.forEach((row, r) => row.forEach((wall, c) => { if (wall && !maze.v[r][c]) crumble(segmentRect('v', r, c)); }));
        game.maze = maze;
        game.walls = buildWalls(maze);
    } else if (msg.t === 's') {
        const snap = parseSnapshot(msg, game.maze);
        // Snapshots from another round can overtake the reliable 'round' message: skip them.
        if (!snap || snap.n <= guest.lastSnapSeq || snap.r !== game.round) return;
        guest.lastSnapSeq = snap.n;
        guest.lastSnapAt = performance.now();
        // Effects the guest works out for itself: a tank that just died, a shell just fired.
        const previous = guest.snapshots[guest.snapshots.length - 1];
        snap.tk.forEach((t, i) => { if (previous?.tk[i][3] === 1 && t[3] === 0) explode(i, t[0], t[1]); });
        if (previous) {
            snap.pw.forEach(([kind, left], i) => {
                const [oldKind, oldLeft] = previous.pw[i];
                if (kind >= 0 && (kind !== oldKind || left > oldLeft + 0.5)) sound.pickup();
                if (oldKind === POWER.shield && kind !== POWER.shield && snap.tk[i][3] === 1) shieldPop(i);
            });
            const mines = new Set(snap.m.map(([id]) => id)), oldMines = new Set(previous.m.map(([id]) => id));
            previous.m.forEach(([id, , x, y]) => { if (!mines.has(id)) mineBlast(x, y); });
            if (snap.m.some(([id]) => !oldMines.has(id))) sound.drop();
        }
        const fresh = snap.b.filter(([id]) => id > guest.newestBulletId);
        if (fresh.length) {
            if (previous) {
                sound.fire();
                new Set(fresh.map(([, owner]) => owner)).forEach(owner => renderer.muzzleFlash(owner));
            }
            guest.newestBulletId = Math.max(...fresh.map(([id]) => id));
        }
        guest.snapshots.push(snap);
        if (guest.snapshots.length > 30) guest.snapshots.shift();
    }
}

function sendSnapshot(now, paused) {
    if (!link?.isOpen || now - host.lastSnapAt < SNAPSHOT_MS) return;
    host.lastSnapAt = now;
    link.sendFast(snapshotMessage(game, ++host.snapSeq, link.sharedNow(), paused));
}

function sendInput(now) {
    if (!link?.isOpen) return;
    const k = myMask();
    const key = `${k}:${guest.fireCount}`;
    if (key === guest.lastInputKey && now - guest.lastInputSent < INPUT_REPEAT_MS) return;
    link.sendFast(inputMessage(++guest.inputSeq, k, guest.fireCount));
    guest.lastInputKey = key;
    guest.lastInputSent = now;
}

function onConnected(newLink, { reconnected }) {
    // The link is ours now. Set every handler before returning so nothing is missed.
    link = newLink;
    mode = pairing.role === 'host' ? 'host' : 'guest';
    resetLinkState();
    link.onmessage = mode === 'host' ? onHostMessage : onGuestMessage;
    link.onstatechange = showConnectionState;
    if (mode === 'host') {
        // The same laptop as before: carry on where we were. Someone new: pick tanks afresh.
        const g = garage.state;
        g.ready[1] = false;
        if (!reconnected || (!game.maze && !g.open)) garage.open();
        else link.send(g.open ? garageMessage(g.picks, g.ready, g.target, g.powerUps) : roundMessage(game));
    } else {
        // Wait for the host to say whether we're picking tanks or mid-match.
        game.maze = null;
        game.walls = [];
        garage.state.open = false;
        garage.state.ready = [false, false];
        link.send(pickMessage(garage.state.picks[1], false));
    }
    showGame();
    showConnectionState('connected');
}

function showConnectionState(state, reason) {
    const closedLabels = { left: 'They disconnected', lost: 'Connection lost', mismatch: 'Different game version' };
    const labels = { connected: 'Connected', unstable: 'Lost contact, waiting…', closed: closedLabels[reason] ?? 'Disconnected' };
    $('conn-text').textContent = labels[state] ?? state;
    $('conn-status').className = `conn ${state}`;
    $('play-bar').className = `play-bar ${state}`;
    $('leave-btn').textContent = state === 'closed' ? 'Pair again' : 'Disconnect';
    if (state === 'closed') {
        keys.clear();
        if (mode === 'host') garage.state.ready[1] = false;
    }
    garage.render();
}

// ————— Screens —————
function showGame() {
    $('mode-pick').hidden = true;
    $('pairing-wrap').hidden = true;
    $('about').hidden = true;
    $('game').hidden = false;
    const network = mode === 'host' || mode === 'guest';
    $('conn-status').hidden = !network;
    $('leave-btn').hidden = !network;
    $('new-match-btn').hidden = mode === 'guest';
    const you = myIndex();
    for (const i of [0, 1]) {
        const colour = i === 0 ? 'Copper' : 'Blue';
        $(`name-${i}`).textContent = network ? `${colour} (${i === you ? 'you' : 'them'})`
            : mode === 'bot' ? (i === 0 ? 'Copper (you)' : 'Computer') : colour;
    }
    const singleKeys = '<kbd>W</kbd> <kbd>A</kbd> <kbd>S</kbd> <kbd>D</kbd> or arrow keys to drive, <kbd>Space</kbd> to fire.';
    $('controls-hint').innerHTML = mode === 'local'
        ? 'Copper: <kbd>W</kbd> <kbd>A</kbd> <kbd>S</kbd> <kbd>D</kbd> drive, <kbd>Q</kbd> fire. &nbsp; Blue: arrow keys drive, <kbd>M</kbd> fire.'
        : `You drive the <strong>${you === 0 ? 'copper' : 'blue'}</strong> tank: ${singleKeys}`;
    $('garage-hint').innerHTML = {
        local: 'Copper: <kbd>W</kbd> / <kbd>S</kbd> to choose, <kbd>Q</kbd> when ready. &nbsp; Blue: <kbd>↑</kbd> / <kbd>↓</kbd> to choose, <kbd>M</kbd> when ready. The match starts when you both are.',
        bot: 'Pick your tank with <kbd>W</kbd> / <kbd>S</kbd> or <kbd>↑</kbd> / <kbd>↓</kbd> (or click one), and click the computer\'s tank and how good it is. Press <kbd>Space</kbd> to start.',
    }[mode] ?? 'Pick your tank with <kbd>W</kbd> / <kbd>S</kbd> or <kbd>↑</kbd> / <kbd>↓</kbd> (or click one), then press <kbd>Space</kbd> when you\'re ready. The match starts when you both are.';
    garage.updateView();
}

function showMenu() {
    if (link?.isOpen) link.close();
    link = null;
    pairing?.destroy();
    pairing = null;
    mode = null;
    bot = null;
    keys.clear();
    game.maze = null;
    garage.state.open = false;
    garage.state.ready = [false, false];
    renderer.clearEffects();
    $('game').hidden = true;
    $('pairing-wrap').hidden = true;
    $('mode-pick').hidden = false;
    $('about').hidden = false;
}

// The power each tank holds, beside its score: "Spread ×2", "Laser 7s".
function updatePowerReadout(view) {
    for (const i of [0, 1]) {
        const power = view?.tanks[i]?.alive ? view.powers?.[i] : null;
        const info = power && POWERS[power.kind];
        const text = !info ? '' : info.seconds ? `${info.short} ${Math.ceil(power.left)}s` : info.uses > 1 ? `${info.short} ×${power.left}` : info.short;
        const node = $(`power-${i}`);
        if (node.textContent !== text) node.textContent = text;
    }
}

function updateScoreboard() {
    for (const i of [0, 1]) {
        $(`score-${i}`).textContent = game.scores[i];
        // The tank each player is driving, once a match is on.
        $(`type-${i}`).textContent = garage.state.open || !game.maze ? '' : `· ${TANK_TYPES[game.tankTypes[i]]?.name ?? ''}`;
    }
    if (mode === 'bot') {
        const level = bot && !garage.state.open ? ` (${bot.level.name})` : '';
        $('name-1').textContent = `Computer${level}`;
    }
    $('target').textContent = garage.state.open || !game.maze ? '' : game.target ? `first to ${game.target}` : 'endless match';
}

$('mode-local').addEventListener('click', () => {
    mode = 'local';
    sound.unlock();
    garage.open();
    showGame();
});
$('mode-bot').addEventListener('click', () => {
    mode = 'bot';
    sound.unlock();
    garage.open();
    showGame();
});
$('mode-net').addEventListener('click', () => {
    sound.unlock();
    $('mode-pick').hidden = true;
    $('about').hidden = true;
    $('pairing-wrap').hidden = false;
    pairing = mountPairing($('pairing-root'), { app: APP, onConnected });
});
$('pairing-back').addEventListener('click', showMenu);
$('menu-btn').addEventListener('click', showMenu);
// Buttons give up focus after a click, so Space (fire) can't press them again.
// A new match starts in the garage, with last match's picks ready to confirm.
$('new-match-btn').addEventListener('click', (event) => { event.currentTarget.blur(); garage.open(); });
$('leave-btn').addEventListener('click', (event) => {
    event.currentTarget.blur();
    if (link?.isOpen) { link.close(); return; }
    // "Pair again": same role, no reload, and the host's match carries on.
    $('game').hidden = true;
    $('pairing-wrap').hidden = false;
    pairing.start();
});
$('sound-btn').addEventListener('click', (event) => {
    event.currentTarget.blur();
    sound.muted = !sound.muted;
    event.currentTarget.textContent = `Sound: ${sound.muted ? 'off' : 'on'}`;
});

// ————— Main loop —————
function resultText() {
    const r = game.lastResult;
    if (r === null) return mode === 'local' ? 'Copper: WASD + Q   ·   Blue: arrows + M' : 'Drive with WASD or arrows, fire with Space';
    if (r === -1) return 'Last round: a draw';
    if (mode === 'local') return `${r === 0 ? 'Copper' : 'Blue'} took the last round`;
    if (r === myIndex()) return 'You took the last round';
    return mode === 'bot' ? 'The computer took the last round' : 'They took the last round';
}

// Above the arena as a round drags on: a countdown, then "Sudden death".
function suddenDeathLabel(view) {
    if (view?.phase !== PHASE.PLAY || view.paused) return null;
    const left = SUDDEN_DEATH_S - view.phaseTime;
    if (left > 5) return null;
    return left > 0 ? `Walls crumble in ${Math.ceil(left)}…` : 'Sudden death: the walls are coming down';
}

function chooseBanner(view, now) {
    const disconnected = { title: 'Disconnected', subtitle: 'Press Pair again to carry on' };
    if (mode === 'guest') {
        if (!link?.isOpen) return disconnected;
        if (!game.maze) return { title: 'Waiting for the maze…', subtitle: '' };
        if (now - guest.lastSnapAt > SILENT_MS) return { title: 'Waiting for the host…', subtitle: 'Their game pauses while their tab is hidden' };
    }
    if (view?.paused) return link?.isOpen ? { title: 'Paused', subtitle: 'Waiting for the other laptop' } : disconnected;
    if (view?.phase === PHASE.READY) return { title: `Round ${game.round}`, subtitle: resultText() };
    if (view?.phase === PHASE.OVER) {
        const winner = matchWinner(game);
        const names = ['Copper', 'Blue'];
        const title = winner < 0 ? 'Match over'
            : mode === 'local' ? `${names[winner]} wins the match!`
            : winner === myIndex() ? 'You win the match!'
            : mode === 'bot' ? 'The computer wins the match' : 'They win the match';
        const fireKey = mode === 'local' ? 'Q or M' : 'Space';
        return { title, subtitle: `${game.scores[0]} – ${game.scores[1]}  ·  ${fireKey} for a rematch` };
    }
    return null;
}

let lastFrame = performance.now(), accumulator = 0, lastView = null;
function frame(now) {
    requestAnimationFrame(frame);
    const dt = Math.min(0.1, (now - lastFrame) / 1000);
    lastFrame = now;
    if (!gameActive()) return;
    if (garage.state.open) {
        // Picking tanks: nothing to simulate or draw. The guest keeps up its input heartbeat
        // so the host doesn't count it as away when the match starts.
        if (mode === 'guest') sendInput(now);
        accumulator = 0;
        lastView = null;
        return;
    }
    let view = null;
    if (mode === 'local' || mode === 'host' || mode === 'bot') {
        // The host pauses while the guest is silent (its tab hidden, or the link wobbling).
        const paused = mode === 'host' && (!link?.isOpen || link.state !== 'connected' || now - host.lastInputAt > SILENT_MS);
        if (!paused && game.maze) {
            accumulator += dt;
            const inputs = currentInputs();
            while (accumulator >= STEP) {
                if (bot) {
                    // The computer decides every step, like a player with very fast fingers.
                    const decision = bot.update(game, 1, STEP);
                    inputs[1] = decision.keys;
                    if (decision.fire) queueFire(game, 1);
                }
                step(game, STEP, inputs, simEvents);
                accumulator -= STEP;
            }
        } else {
            accumulator = 0;
        }
        if (mode === 'host') sendSnapshot(now, paused);
        if (game.maze) {
            view = {
                tanks: game.tanks, bullets: game.bullets, crates: game.crates, mines: game.mines, powers: game.powers,
                phase: game.phase, phaseTime: game.phaseTime, paused, types: game.tankTypes,
            };
        }
    } else {
        sendInput(now);
        view = interpolate(guest.snapshots, link?.clockReady ? link.sharedNow() - INTERP_MS : Infinity);
        if (view) view.types = game.tankTypes;
    }
    renderer.draw(game.maze, game.walls, view, chooseBanner(view, now), dt, suddenDeathLabel(view));
    updatePowerReadout(view);
    lastView = view;
}
requestAnimationFrame(frame);

// Read-only hooks for tests/ricochet_tanks_test.py (module variables aren't global).
window.ricochetTanks = {
    game,
    get mode() { return mode; },
    get link() { return link; },
    get view() { return lastView; },
    get snapshots() { return guest.snapshots; },
    garage: garage.state,
    get bot() { return bot; },
    makeMaze,
    sim,
    botLib,
};
